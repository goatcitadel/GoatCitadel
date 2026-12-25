import {
  ConflictError,
  NotFoundError,
  type ChatContextCompactionAvailability,
  type ChatContextUsageResponse,
  type ChatTurnFirstProviderRequestUsageRecord,
  type ChatTurnTraceRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import { buildBranchTurnRecords, selectCompatibleCompactionState } from "./chat-compaction-branch.js";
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
export function composeContextUsageRoutes(owner: { readonly contextUsage: ChatContextUsageService }) {
  return {
    getChatContextUsage: async (sessionId: string) => await owner.contextUsage.get(sessionId),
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
    if (!(await this.deps.storage.chatSessionMeta.get(sessionId))) {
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
    const { protectedTurnIds } = await buildAgenticStateCapsule(this.deps.storage, sessionId, state);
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
        compaction: request
          ? await this.resolveAvailability(request, state, path, measured?.compactionDimensionHash)
          : "nothing_to_compact",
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
    const reported = this.deps.getModelContextWindow(measured.providerId, measured.model);
    if (reported || routing?.fallbackUsed || routing?.primaryProviderId !== measured.providerId) return reported;
    return routing.primaryModel
      ? this.deps.getModelContextWindow(measured.providerId, routing.primaryModel)
      : undefined;
  }

  private async resolveAvailability(
    request: CompactionRequest,
    state: ChatTurnSessionState,
    path: string[],
    dimensionHash: string | undefined,
  ): Promise<ChatContextCompactionAvailability> {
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
    if (covered(applied?.boundaryTurnIds.length)) return "nothing_to_compact";
    const breaker = dimensionHash ? await summaries.getCompactionBreaker(request.sessionId, dimensionHash) : undefined;
    if (breaker?.status === "tripped" || breaker?.status === "blocked_corrupt") return "paused";
    if (!covered(asked?.boundaryTurnIds.length)) return "available";
    if (asked?.observedTurnCount === path.length) return "requested";
    // Still armed after another message: nothing could be shortened then, so the operator may ask again.
    return asked?.armed ? "available" : "nothing_to_compact";
  }
}
