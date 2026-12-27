import {
  CHAT_MODE_PRESETS,
  ValidationError,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatSessionPrefsRecord,
  type SkillTestModelChoice,
} from "@goatcitadel/contracts";
import { isAuthoritativeModelUsageAccountingError, logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  absorbCompletionStreamChunk,
  buildCompletionFromAggregate,
  createCompletionStreamAggregate,
  extractMessageContent,
} from "../chat-agent-completion-adapters.js";
import { resolveChatReasoningEffort } from "../chat-reasoning-controls.js";
import {
  MODEL_CHAT_WARD_DENY_MESSAGE,
  readCitadelWardDispatchReason,
  ROUTE_LOCAL_UNAVAILABLE_MESSAGE,
  routeWardActionsFor,
} from "../chat-route-local-ward.js";
import { resolveChatRouteDescriptor, type ChatRouteResolutionDependencies } from "../chat-route-resolution.js";
import { readDailySpendingRefusal } from "../daily-spending-limit.js";
import { classifyProviderFailure, type ProviderFailureClass } from "../llm-completion-helpers.js";
import type { LlmService } from "../llm-service.js";
import { createUtilityModelUsageAttribution } from "../utility-model-usage-attribution.js";

const log = logger.child("skill-tests");

/** A model may take as long as it needs, and a person can stop it. Timers can't hold much more than this. */
const NO_TIME_LIMIT_MS = 2_000_000_000;
/** What a new chat starts with. It names no model, so it gets the one that every new chat gets. */
const NEW_CHAT: ChatSessionPrefsRecord = {
  ...CHAT_MODE_PRESETS.chat.defaultPrefs,
  mode: "chat",
  memoryMode: "auto",
  sessionId: "",
  revision: 0,
  createdAt: "",
  updatedAt: "",
};

const NO_MODEL = "No model is set up yet. Connect one in Settings › Models.";
const COST_NOT_RECORDED = "GoatCitadel couldn't record what this call cost, so it stopped. Try again.";
const FAILED = "The call to this model failed. Try again, or pick another model.";
export const STOPPED_EARLY = "The model stopped before its answer was complete. Try again, or pick another model.";
/** How providers say that they broke an answer off themselves. */
const BROKEN_OFF = ["abort", "cancelled", "content_filter", "error", "insufficient_system_resource"];
const FAILURES: Partial<Record<ProviderFailureClass, string>> = {
  auth_denial: "The model provider needs you to sign in again. Check it in Settings › Models.",
  business_denial:
    "The model provider turned the request down for account reasons, such as no credit left or a model the plan does not include.",
  context_overflow: "This is more than the model can read at once. Pick a model that reads more.",
  rate_limited: "The model provider is limiting how often it takes requests. Try again later, or pick another model.",
  transient: "The model provider didn't answer. Try again.",
};

type SkillTestLlm = ChatRouteResolutionDependencies["llmService"] &
  Pick<
    LlmService,
    | "chatCompletionsStream"
    | "admitsDispatchWard"
    | "getModelContextWindow"
    | "getModelOutputTokenLimit"
    | "getDispatchReasoningEfforts"
  >;

type SkillTestModelStorage = Pick<AsyncStorage, "workspaces" | "citadels"> & {
  modelUsageEvents: Pick<AsyncStorage["modelUsageEvents"], "findByEventId">;
};

export interface ChosenModel {
  providerId: string;
  model: string;
  contextWindow?: number;
  /** Why this isn't the model that was asked for. */
  note?: string;
  /** The Citadel rules that this choice went by. The call is held to them again each time a request leaves. */
  wardActions?: readonly string[];
}

export interface ModelQuestion {
  workspaceId: string;
  operationId: string;
  utilityKind: "skill_test" | "skill_test_suggestions";
  messages: ChatCompletionRequest["messages"];
  signal: AbortSignal;
}

export type ModelAnswer = { durationMs: number } & (
  | { text: string; cutOff: boolean; costUsd?: number; failure?: undefined }
  | {
      failure: string;
      /** No other call may follow. */
      endsHere?: true;
    }
);

/** Asks the models Chat could ask, under the rules and limits that hold for a message in Chat. */
export class SkillTestModel {
  public constructor(
    private readonly llm: SkillTestLlm,
    private readonly storage: SkillTestModelStorage,
    /** Why the spending limit for chats stops a call to this model now, if it does. */
    private readonly readSpendingStop: (providerId: string, model: string) => Promise<string | undefined>,
  ) {}

  /** The model that Chat would use now. Refuses in Chat's words what Chat would refuse. Belongs right before a call. */
  public async choose(workspaceId: string, choice: SkillTestModelChoice): Promise<ChosenModel> {
    const { llm } = this;
    const { workspaces, citadels } = this.storage;
    const route = await resolveChatRouteDescriptor(
      {
        storage: { workspaces, citadels, chatSessionPrefs: { ensure: async () => NEW_CHAT } },
        resolveSessionWorkspaceId: async () => workspaceId,
        llmService: llm,
        resolveFallbackTargets: () => [],
      },
      NEW_CHAT.sessionId,
      { action: "send", providerId: choice.providerId, model: choice.model },
    );
    const { effectiveProviderId: providerId, effectiveModel: model, blockedReason } = route;
    if (blockedReason || !providerId || !model) throw refusal(blockedReason ?? NO_MODEL);
    // The route judges a provider's own address. This also sees a proxy between it and this computer.
    const wardActions = routeWardActionsFor(route);
    if (!(await llm.admitsDispatchWard({ callKind: "chat_initial", workspaceId, wardActions }, providerId))) {
      const staysLocal = route.wardReasonCode === "citadel_ward_route_local";
      throw refusal(staysLocal ? ROUTE_LOCAL_UNAVAILABLE_MESSAGE : MODEL_CHAT_WARD_DENY_MESSAGE);
    }
    const stop = await this.readSpendingStop(providerId, model);
    if (stop) throw refusal(stop);
    return {
      providerId,
      model,
      contextWindow: llm.getModelContextWindow(providerId, model),
      ...(route.normalizationReason ? { note: route.normalizationReason } : {}),
      wardActions,
    };
  }

  /** One call without tools. Rejects only when it is stopped: any other failure comes back in plain words. */
  public async ask({ providerId, model, wardActions }: ChosenModel, question: ModelQuestion): Promise<ModelAnswer> {
    const { workspaceId, operationId, utilityKind, messages, signal } = question;
    const startedAt = performance.now();
    const took = () => Math.round(performance.now() - startedAt);
    try {
      const answer = createCompletionStreamAggregate();
      const pieces = this.llm.chatCompletionsStream(
        {
          providerId,
          model,
          messages,
          stream: true,
          memory: { enabled: false, mode: "off" },
          ...this.roomFor(providerId, model),
          timeoutMs: NO_TIME_LIMIT_MS,
          signal,
        },
        createUtilityModelUsageAttribution({
          operationId,
          utilityKind,
          requestedProviderId: providerId,
          requestedModelId: model,
          lineage: { workspaceId, wardActions },
        }),
      );
      for await (const piece of pieces) absorbCompletionStreamChunk(answer, piece);
      signal.throwIfAborted();
      const durationMs = took();
      const { finishReason } = answer;
      if (!finishReason || BROKEN_OFF.includes(finishReason)) {
        log.warn("a skill test's answer broke off", { providerId, model, utilityKind, finishReason });
        return { failure: STOPPED_EARLY, durationMs };
      }
      const response = buildCompletionFromAggregate(answer);
      const costUsd = await this.costOf(response);
      return {
        text: extractMessageContent(response.choices?.[0]?.message ?? {}),
        cutOff: finishReason === "length",
        durationMs,
        ...(costUsd ? { costUsd } : {}),
      };
    } catch (error) {
      signal.throwIfAborted();
      log.warn("a skill test's model call failed", { providerId, model, utilityKind, error });
      const durationMs = took();
      return isAuthoritativeModelUsageAccountingError(error)
        ? { failure: COST_NOT_RECORDED, endsHere: true, durationMs }
        : { failure: describeFailure(error), durationMs };
    }
  }

  /** As much thinking as a new chat asks for, and as long an answer as the model can give. */
  private roomFor(providerId: string, model: string): Pick<ChatCompletionRequest, "reasoning" | "max_tokens"> {
    const { llm } = this;
    const { defaultThinkingLevel } = llm.getRuntimeConfig({ view: "model_defaults" });
    const effort = resolveChatReasoningEffort(defaultThinkingLevel ?? NEW_CHAT.thinkingLevel);
    const longest = llm.getModelOutputTokenLimit(providerId, model);
    const window = llm.getModelContextWindow(providerId, model);
    // Some models list all they can hold as their output, which would leave no room for the question.
    const known = longest !== undefined && (window === undefined || longest < window);
    return {
      ...(llm.getDispatchReasoningEfforts(providerId, model)?.includes(effort) ? { reasoning: { effort } } : {}),
      ...(known ? { max_tokens: longest } : {}),
    };
  }

  /** Undefined, or 0, when no price is known. A failed lookup must not cost the person the answer. */
  private async costOf({ modelUsageEventIds = [] }: ChatCompletionResponse): Promise<number | undefined> {
    try {
      const calls = await Promise.all(
        modelUsageEventIds.map((eventId) => this.storage.modelUsageEvents.findByEventId(eventId)),
      );
      return calls.reduce((sum, call) => sum + (call?.costUsd ?? 0), 0);
    } catch (error) {
      log.warn("a skill test's cost couldn't be read", { modelUsageEventIds, error });
      return undefined;
    }
  }
}

function refusal(message: string): ValidationError {
  return new ValidationError({ message });
}

/** Plain words for the person. A provider's own message can hold anything, so it only goes to the log. */
function describeFailure(cause: unknown): string {
  const overLimit = readDailySpendingRefusal(cause);
  if (overLimit) return overLimit.message;
  const ward = readCitadelWardDispatchReason(cause);
  if (ward) return ward === "citadel_ward_deny" ? MODEL_CHAT_WARD_DENY_MESSAGE : ROUTE_LOCAL_UNAVAILABLE_MESSAGE;
  const error = cause instanceof Error ? cause : new Error(String(cause));
  return FAILURES[classifyProviderFailure(error)] ?? FAILED;
}
