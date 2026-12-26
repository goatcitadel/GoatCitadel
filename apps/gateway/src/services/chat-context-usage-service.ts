import {
  ConflictError,
  NotFoundError,
  type ChatContextUsageResponse,
  type ChatTurnFirstProviderRequestUsageRecord,
  type ChatTurnTraceRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import { buildBranchTurnRecords, selectCompatibleCompactionState } from "./chat-compaction-branch.js";
import type {
  ChatCompactionBreakerActionService,
  ChatCompactionRecoveryOperator,
  ChatCompactionRecoveryRoutes,
} from "./chat-compaction-breaker-action-service.js";
import { COMPACTION_REQUEST_DIMENSION_HASH, buildCompactionRequest } from "./chat-compaction-request.js";
import { buildSelectedPathTurnIds } from "./chat-thread-utils.js";
import { buildAgenticStateCapsule, type ChatTurnSessionState } from "./chat-turn-prep-service.js";

export interface ChatContextUsageDependencies {
  storage: Pick<Storage, "chatConversationSummaries" | "chatSessionMeta"> &
    Parameters<typeof buildAgenticStateCapsule>[0];
  getModelContextWindow: (providerId: string, model: string) => number | undefined;
  loadSessionState: (sessionId: string) => Promise<ChatTurnSessionState>;
}

/** The chat-session routes the meter owns; kept here so route composition only spreads them. */
export function composeContextUsageRoutes(
  owner: { readonly contextUsage: ChatContextUsageService },
  recovery: Pick<ChatCompactionBreakerActionService, "findUsableForceAction">,
) {
  return {
    getChatContextUsage: async (
      sessionId: string,
      operator?: ChatCompactionRecoveryOperator,
    ): Promise<ChatContextUsageResponse> => {
      const { pause, ...usage } = await owner.contextUsage.get(sessionId);
      if (!pause) return usage;
      const retry =
        operator && pause.actionKind === "force"
          ? await recovery.findUsableForceAction({ ...operator, sessionId, dimensionHash: pause.dimensionHash })
          : undefined;
      return retry ? { ...usage, compaction: "requested", retryUntil: retry.expiresAt } : { ...usage, pause };
    },
    compactChatContext: async (sessionId: string) => await owner.contextUsage.requestCompaction(sessionId),
  };
}

/**
 * The recovery routes. An approved retry reaches only the model, tools and skills whose attempts paused shortening, and
 * the next message may use others. Saving it as a request too shortens that message all the same.
 */
export function composeCompactionRecoveryRoutes(
  owner: { readonly contextUsage: ChatContextUsageService },
  recovery: ChatCompactionRecoveryRoutes,
): ChatCompactionRecoveryRoutes {
  return {
    requestApproval: async (input) => await recovery.requestApproval(input),
    createAction: async (input) => {
      const action = await recovery.createAction(input);
      if (action.actionKind === "force" && action.status === "pending") {
        await owner.contextUsage.saveRequest(input.sessionId);
      }
      return action;
    },
    inspectAction: async (input) => await recovery.inspectAction(input),
    repair: async (input) => await recovery.repair(input),
  };
}

type CompactionRequest = NonNullable<ReturnType<typeof buildCompactionRequest>>;

/** Backs the Chat context meter: how full the conversation is, and the operator's "Compact now". */
export class ChatContextUsageService {
  public constructor(private readonly deps: ChatContextUsageDependencies) {}

  public async get(sessionId: string): Promise<ChatContextUsageResponse> {
    return (await this.inspect(sessionId)).response;
  }

  /** Saves the request. The next message on this branch is sent with the older turns shortened. */
  public async requestCompaction(sessionId: string): Promise<ChatContextUsageResponse> {
    const { response, request } = await this.inspect(sessionId);
    if (response.compaction === "requested") return response;
    if (response.compaction === "paused") {
      throw new ConflictError({
        message: "Shortening is paused for this conversation because earlier attempts didn't help.",
      });
    }
    if (response.compaction !== "available" || !request) {
      throw new ConflictError({ message: "No older messages can be shortened right now." });
    }
    await this.save(request);
    return { ...response, compaction: "requested" };
  }

  /** Saves the request behind an approved retry, which is allowed although shortening is paused. */
  public async saveRequest(sessionId: string): Promise<void> {
    const { request } = await this.inspect(sessionId);
    if (request) await this.save(request);
  }

  private async save(request: CompactionRequest): Promise<void> {
    await this.deps.storage.chatConversationSummaries.upsertCompactionState(request);
  }

  private async inspect(
    sessionId: string,
  ): Promise<{ response: ChatContextUsageResponse; request?: CompactionRequest }> {
    const { storage } = this.deps;
    if (!(await storage.chatSessionMeta.get(sessionId))) {
      throw new NotFoundError({ entity: "Chat session", id: sessionId });
    }
    const state = await this.deps.loadSessionState(sessionId);
    const path = state.activeLeafTurnId ? buildSelectedPathTurnIds(state.turnLineageById, state.activeLeafTurnId) : [];
    const measuredTrace = path
      .map((turnId) => state.tracesById.get(turnId))
      .filter((trace) => trace?.completion?.firstProviderRequestUsage !== undefined)
      .at(-1);
    const measured = measuredTrace?.completion?.firstProviderRequestUsage;
    const contextWindowTokens = this.resolveContextWindow(measured, measuredTrace?.routing);
    const { protectedTurnIds } = await buildAgenticStateCapsule(storage, sessionId, state);
    const request = buildCompactionRequest(state, sessionId, path, protectedTurnIds, measured?.effectiveInputTokens);
    return {
      response: {
        sessionId,
        usage: measured
          ? {
              usedTokens: measured.effectiveInputTokens,
              ...(contextWindowTokens ? { contextWindowTokens } : {}),
              providerReported: measured.source === "provider_reported",
            }
          : null,
        ...(request
          ? await this.resolveAvailability(request, state, path, measured?.compactionDimensionHash)
          : { compaction: "nothing_to_compact" }),
      },
      ...(request ? { request } : {}),
    };
  }

  /** Providers may answer under a dated name of the model that was asked for; its limit is the asked model's. */
  private resolveContextWindow(
    measured: Pick<ChatTurnFirstProviderRequestUsageRecord, "providerId" | "model"> | undefined,
    routing: ChatTurnTraceRecord["routing"] | undefined,
  ): number | undefined {
    if (!measured?.providerId || !measured.model) return undefined;
    const { getModelContextWindow } = this.deps;
    const reported = getModelContextWindow(measured.providerId, measured.model);
    if (reported || routing?.fallbackUsed || routing?.primaryProviderId !== measured.providerId) return reported;
    return routing.primaryModel ? getModelContextWindow(measured.providerId, routing.primaryModel) : undefined;
  }

  private async resolveAvailability(
    request: CompactionRequest,
    state: ChatTurnSessionState,
    path: string[],
    dimensionHash: string | undefined,
  ): Promise<Pick<ChatContextUsageResponse, "compaction" | "pause">> {
    const summaries = this.deps.storage.chatConversationSummaries;
    const { turnRecordsById } = buildBranchTurnRecords(state, request.sessionId, path);
    const asked = selectCompatibleCompactionState(
      await summaries.listCompactionStates(request.sessionId, COMPACTION_REQUEST_DIMENSION_HASH),
      path,
      turnRecordsById,
    );
    const applied = dimensionHash
      ? selectCompatibleCompactionState(
          await summaries.listCompactionStates(request.sessionId, dimensionHash),
          path,
          turnRecordsById,
        )
      : undefined;
    const covered = (count: number | undefined) => (count ?? 0) >= request.boundaryTurnIds.length;
    if (covered(applied?.boundaryTurnIds.length)) return { compaction: "nothing_to_compact" };
    const breaker = dimensionHash ? await summaries.getCompactionBreaker(request.sessionId, dimensionHash) : undefined;
    if (dimensionHash && (breaker?.status === "tripped" || breaker?.status === "blocked_corrupt")) {
      return {
        compaction: "paused",
        pause: {
          actionKind: breaker.status === "tripped" ? "force" : "repair",
          lastOutcome: breaker.lastOutcome,
          dimensionHash,
          breakerRevision: breaker.revision,
        },
      };
    }
    if (!covered(asked?.boundaryTurnIds.length)) return { compaction: "available" };
    if (asked?.observedTurnCount === path.length) return { compaction: "requested" };
    // Still armed after another message: nothing could be shortened then, so the operator may ask again.
    return { compaction: asked?.armed ? "available" : "nothing_to_compact" };
  }
}
