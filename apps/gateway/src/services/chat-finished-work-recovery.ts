/** After a restart: a reply whose tools had all finished may still write its answer from their recorded results, once. */
import type { ChatToolRunRecord, ChatTurnTraceRecord, DurableRunRecord } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { isCheckedReply, type CheckedReplyDeps } from "./chat-finished-work-eligibility.js";
import { readWorkResults } from "./chat-finished-work-results.js";
import { CHAT_TURN_CONTROL_KEY, type ChatTurnControl } from "./chat-turn-control.js";
import type { DurableChatTurnExecutionPayload } from "./chat-turn-types.js";

export interface AnswerRecoveryHost {
  readonly storage: CheckedReplyDeps["storage"] & {
    readonly chatMessages: Pick<AsyncStorage["chatMessages"], "list">;
    readonly chatToolRuns: Pick<AsyncStorage["chatToolRuns"], "listByTurn">;
    readonly chatStreamEvents: Pick<AsyncStorage["chatStreamEvents"], "listByTurn">;
    readonly chatExecutionPlacements: Pick<AsyncStorage["chatExecutionPlacements"], "get">;
  };
  isFeatureEnabled(flag: "chatFinishedWorkCheckV1Enabled"): Promise<boolean>;
}

export const ANSWER_FROM_RESULTS_INSTRUCTION =
  "GoatCitadel restarted while you were working on this reply. All of its tools had finished, and their results are above. No tool can run in this reply any more. Write the complete answer now, from those results alone. If something that was asked for is not done, say so plainly instead of claiming it.";

const EVENT_PAGE = 500;
/** Everything that came in since the reply began is among these. */
const NEWEST_MESSAGES = 1_000;
/** What these start goes on after their call has ended. */
const OUTLIVES_ITS_CALL = /fanout|delegate|code[._]?mode|exec_background/iu;

/**
 * The metadata that lets an interrupted reply go on, or nothing. It is the claim on the only try, so it counts only when
 * the takeover saves it on the run exactly as it was read here, in the transaction that queues the run again.
 */
export async function claimAnswerFromResults(
  host: AnswerRecoveryHost,
  run: DurableRunRecord,
  payload: DurableChatTurnExecutionPayload,
  trace: ChatTurnTraceRecord | undefined,
): Promise<{ resumeOnceWith: Record<string, unknown> } | undefined> {
  const control = (run.metadata?.[CHAT_TURN_CONTROL_KEY] ?? {}) as ChatTurnControl;
  if (!trace || run.status !== "running" || !isOnlyAnswerLeft(trace, control)) return undefined;
  const { storage } = host;
  const toolRuns = await storage.chatToolRuns.listByTurn(payload.turnId);
  if (toolRuns.length === 0 || !toolRuns.every(isSettled) || !hasKnownOutcomes(toolRuns)) return undefined;
  if (await storage.chatMessages.get(payload.assistantMessageId)) return undefined;
  // The interrupted run held what the person sent to it meanwhile. The new one would answer without it.
  const newest = await storage.chatMessages.list(payload.sessionId, NEWEST_MESSAGES);
  if (newest.some(({ messageId }) => messageId.startsWith(`steer:${payload.turnId}:`))) return undefined;
  if ((await storage.chatExecutionPlacements.get(run.runId))?.executionKind === "remote_worker") return undefined;
  const { request } = payload;
  const checked = await isCheckedReply(
    {
      storage,
      chatFinishedWorkCheckV1Enabled: async () => await host.isFeatureEnabled("chatFinishedWorkCheckV1Enabled"),
    },
    {
      sessionId: payload.sessionId,
      turnId: payload.turnId,
      userMessageId: payload.userMessageId,
      policyRunId: run.runId,
      mode: trace.mode,
      toolAutonomy: trace.effectiveToolAutonomy ?? "safe_auto",
      executionProfile: trace.routing.executionProfile,
      normalizationProfile: request.normalizationProfile,
      parentDelegationStepId: request.parentDelegationStepId,
      permissionProfileId: request.permissionProfileId,
      authActorSource: payload.requestActor.authActorSource,
    },
  );
  if (!checked || !(await endsWithToolResults(host, payload, run.runId))) return undefined;
  return {
    resumeOnceWith: {
      ...run.metadata,
      [CHAT_TURN_CONTROL_KEY]: { ...control, answersFromResults: { claimedAt: new Date().toISOString() } },
    },
  };
}

function isOnlyAnswerLeft(trace: ChatTurnTraceRecord, control: ChatTurnControl): boolean {
  const { routing } = trace;
  return (
    trace.status === "running" &&
    !trace.pendingUserInput &&
    !trace.pendingApprovalSummary &&
    !trace.codeModeRunId &&
    !routing?.confirmedDelegation &&
    !routing?.finishedWork?.earlier &&
    routing?.executionProfile !== "sustained_local_coding" &&
    !control.toolClosure &&
    !control.delegationProposal &&
    !control.answersFromResults
  );
}

function isSettled(run: ChatToolRunRecord): boolean {
  return (
    Boolean(run.finishedAt) &&
    ["executed", "failed", "blocked"].includes(run.status) &&
    run.effectEvidence !== undefined &&
    run.effectEvidence.reason !== "legacy_or_malformed_effect_truth" &&
    !OUTLIVES_ITS_CALL.test(run.toolName)
  );
}

function hasKnownOutcomes(toolRuns: readonly ChatToolRunRecord[]): boolean {
  return readWorkResults(toolRuns).every(({ outcome }) => outcome !== "uncertain" && outcome !== "unfinished");
}

/** Text after the last tool is an answer that had begun to show. A stream without its tools can't tell. */
async function endsWithToolResults(
  { storage }: AnswerRecoveryHost,
  { sessionId, turnId }: DurableChatTurnExecutionPayload,
  runId: string,
): Promise<boolean> {
  let after = 0;
  let ends = false;
  for (;;) {
    const page = await storage.chatStreamEvents.listByTurn(turnId, after, EVENT_PAGE);
    for (const event of page) {
      if (event.sessionId !== sessionId || (event.runId !== undefined && event.runId !== runId)) continue;
      const type = typeof event.payload.type === "string" ? event.payload.type : event.chunkType;
      if (type === "tool_start" || type === "tool_result") ends = true;
      else if (type === "message_done" || (type === "delta" && event.payload.delta)) ends = false;
    }
    const last = page.at(-1)?.sequence ?? after;
    if (page.length < EVENT_PAGE || last <= after) return ends;
    after = last;
  }
}
