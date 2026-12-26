import type { DurableRunRecord } from "@goatcitadel/contracts";

export const DEFAULT_MAX_CONCURRENT_CHAT_TURNS = 4;
export const MAX_CONCURRENT_CHAT_TURNS_LIMIT = 16;

/**
 * How long a Chat turn may go without a sign of work before it counts as hung. A turn has no total time limit, so this
 * is not one either: see createChatTurnActivityCheck. One quiet step can be long (up to 12 minutes for a window of
 * sustained coding, and a browser errand's clock pauses while it waits for the operator), so this must stay above those.
 */
const CHAT_TURN_BACKSTOP_MS = 2 * 60 * 60_000;

/** Looks in a row that may fail before a Chat turn counts as quiet. A turn that cannot save anything is not working. */
const MAX_FAILED_ACTIVITY_READS = 3;

/** Work of one kind that keeps its queue order, so only one item of it runs at a time. */
type SerialDurableRunLane = "chat_follow_up" | "delivery" | "background";

export interface DurableRunLaneFacts {
  readonly lane: "chat" | SerialDurableRunLane;
  /** Chat this run reads and writes. Two runs for the same chat never overlap. */
  readonly sessionId?: string;
  /** True for a scheduled or delegated Chat turn, which no one is waiting at the composer for. */
  readonly unattended: boolean;
}

const DELIVERY_WORKFLOWS: ReadonlySet<string> = new Set([
  "approval.wait",
  "connector.delivery",
  "external_side_effect.replay",
  "hook.delivery",
]);

export function describeDurableRunLane(
  run: Pick<DurableRunRecord, "workflowKey" | "payload" | "metadata">,
): DurableRunLaneFacts {
  if (run.workflowKey === "chat.turn.execute") {
    return {
      lane: "chat",
      sessionId: readText(run.payload?.sessionId),
      unattended:
        run.metadata?.autonomous !== undefined ||
        run.metadata?.autonomousAdmission !== undefined ||
        readText(readRecord(run.payload?.request)?.parentDelegationStepId) !== undefined,
    };
  }
  if (run.workflowKey === "chat.post_commit.effect") {
    return {
      lane: "chat_follow_up",
      sessionId: readText(readRecord(run.payload?.input)?.sessionId),
      unattended: true,
    };
  }
  return {
    lane: DELIVERY_WORKFLOWS.has(run.workflowKey) ? "delivery" : "background",
    // A proactive check reads its chat and can run tools in it. A video job also names its chat, but only adds the
    // finished file, so it must not hold the chat up while it renders.
    ...(run.workflowKey === "proactive.tick" ? { sessionId: readText(run.payload?.sessionId) } : {}),
    unattended: true,
  };
}

export function canStartDurableRun(
  next: DurableRunLaneFacts,
  running: readonly DurableRunLaneFacts[],
  maxConcurrentChatTurns = DEFAULT_MAX_CONCURRENT_CHAT_TURNS,
): boolean {
  if (next.sessionId !== undefined && running.some((run) => run.sessionId === next.sessionId)) return false;
  if (next.lane !== "chat") return !running.some((run) => run.lane === next.lane);
  const chats = running.filter((run) => run.lane === "chat");
  if (chats.length >= maxConcurrentChatTurns) return false;
  // Jobs and delegated work leave one place for a chat the operator starts, unless there is only one.
  return !next.unattended || chats.filter((run) => run.unattended).length < Math.max(1, maxConcurrentChatTurns - 1);
}

export function resolveDurableWorkflowTimeoutMs(
  run: Pick<DurableRunRecord, "workflowKey">,
  defaultTimeoutMs: number,
): number {
  return run.workflowKey === "chat.turn.execute" ? Math.max(defaultTimeoutMs, CHAT_TURN_BACKSTOP_MS) : defaultTimeoutMs;
}

/**
 * Tells whether a Chat turn has done anything since the last look: every step, tool call and piece of an answer adds to
 * the turn's stored stream. A failed read says nothing about the turn, so it is left running until the next look, but
 * not for ever: a turn that hangs while the reads keep failing has to end too.
 */
export function createChatTurnActivityCheck(
  run: Pick<DurableRunRecord, "workflowKey" | "payload">,
  readLatestSequence: (turnId: string) => Promise<number>,
  onReadFailed?: (error: unknown, failedReads: number) => void,
): (() => Promise<boolean>) | undefined {
  const turnId = readText(run.payload?.turnId);
  if (run.workflowKey !== "chat.turn.execute" || !turnId) return undefined;
  let lastSeen = 0;
  let failedReads = 0;
  return async () => {
    try {
      const latest = await readLatestSequence(turnId);
      const active = latest > lastSeen;
      lastSeen = latest;
      failedReads = 0;
      return active;
    } catch (error) {
      failedReads += 1;
      onReadFailed?.(error, failedReads);
      return failedReads < MAX_FAILED_ACTIVITY_READS;
    }
  };
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
