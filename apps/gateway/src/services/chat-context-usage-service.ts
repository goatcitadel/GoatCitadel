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
} from "./chat-compaction-breaker-action-service.js";
import { buildCompactionRequest, listCompactionRequests } from "./chat-compaction-request.js";
import type { LocalChatCompaction } from "./chat-compaction-thresholds.js";
import { buildSelectedPathTurnIds } from "./chat-thread-utils.js";
import { buildAgenticStateCapsule, type ChatTurnSessionState } from "./chat-turn-prep-service.js";

export interface ChatContextUsageDependencies {
  storage: Pick<Storage, "chatConversationSummaries" | "chatSessionMeta"> &
    Parameters<typeof buildAgenticStateCapsule>[0];
  getModelContextWindow: (providerId: string, model: string) => number | undefined;
  getLocalChatCompaction: (providerId: string, model: string) => LocalChatCompaction | undefined;
  loadSessionState: (sessionId: string) => Promise<ChatTurnSessionState>;
}

/** The chat-session routes the meter owns; kept here so route composition only spreads them. */
export function composeContextUsageRoutes(
  owner: { readonly contextUsage: ChatContextUsageService },
  recovery: Pick<ChatCompactionBreakerActionService, "findRecovery">,
) {
  return {
    getChatContextUsage: async (
      sessionId: string,
      operator?: ChatCompactionRecoveryOperator,
    ): Promise<ChatContextUsageResponse> => {
      const { pause, ...usage } = await owner.contextUsage.get(sessionId);
      if (!pause) return usage;
      if (!operator) return { ...usage, pause };
      const { retryUntil, approvalId } = await recovery.findRecovery({ ...operator, sessionId, pause });
      if (retryUntil) return { ...usage, compaction: "requested", retryUntil };
      return { ...usage, pause: approvalId ? { ...pause, approvalId } : pause };
    },
    compactChatContext: async (sessionId: string) => await owner.contextUsage.requestCompaction(sessionId),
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
    await this.deps.storage.chatConversationSummaries.upsertCompactionState(request);
    return { ...response, compaction: "requested" };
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
    const { contextWindowTokens, local } = this.resolveModelLimits(measured, measuredTrace?.routing);
    const { protectedTurnIds } = await buildAgenticStateCapsule(storage, sessionId, state);
    const request = buildCompactionRequest(
      state,
      sessionId,
      path,
      protectedTurnIds,
      measured?.effectiveInputTokens,
      local,
    );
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
          ? await this.resolveAvailability(request, state, path, measured?.compactionDimensionHash, local)
          : { compaction: "nothing_to_compact" }),
      },
      ...(request ? { request } : {}),
    };
  }

  /** Providers may answer under a dated name of the model that was asked for; its limit is the asked model's. */
  private resolveModelLimits(
    measured: Pick<ChatTurnFirstProviderRequestUsageRecord, "providerId" | "model"> | undefined,
    routing: ChatTurnTraceRecord["routing"] | undefined,
  ): { contextWindowTokens: number | undefined; local: boolean } {
    if (!measured?.providerId || !measured.model) return { contextWindowTokens: undefined, local: false };
    const { getModelContextWindow, getLocalChatCompaction } = this.deps;
    const { providerId } = measured;
    const reported = getModelContextWindow(providerId, measured.model);
    const model =
      !reported && !routing?.fallbackUsed && routing?.primaryProviderId === providerId && routing.primaryModel
        ? routing.primaryModel
        : measured.model;
    return {
      contextWindowTokens: model === measured.model ? reported : getModelContextWindow(providerId, model),
      local: Boolean(getLocalChatCompaction(providerId, model)),
    };
  }

  private async resolveAvailability(
    request: CompactionRequest,
    state: ChatTurnSessionState,
    path: string[],
    dimensionHash: string | undefined,
    local: boolean,
  ): Promise<Pick<ChatContextUsageResponse, "compaction" | "pause">> {
    const summaries = this.deps.storage.chatConversationSummaries;
    const { turnRecordsById } = buildBranchTurnRecords(state, request.sessionId, path);
    const asked = selectCompatibleCompactionState(
      await listCompactionRequests((hash) => summaries.listCompactionStates(request.sessionId, hash), local),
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
