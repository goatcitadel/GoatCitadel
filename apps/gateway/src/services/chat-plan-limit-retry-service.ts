import { chatMemorySetting } from "./agent-access-runtime.js";
import { turnMaySaveMemory } from "@goatcitadel/contracts";
import {
  ConflictError,
  NotFoundError,
  type ChatPlanLimitRetryRecord,
  type ChatSendMessageRequest,
  type ChatTurnTraceRecord,
  type RealtimeEvent,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import { z } from "zod";
import { logger } from "@goatcitadel/gateway-core";
import { trackBackgroundTask } from "./background-scheduler.js";
import { refuseResendInChannelConversation } from "./chat-resend-guard.js";

const log = logger.child("chat-plan-limit-retry");

const SETTING_KEY = "chat_plan_limit_retries_v1";
const MAX_ENTRIES = 200;
const MAX_FAILED_ENTRIES = 50;
/** How many of the conversation's newest turns are checked for a message the operator sent meanwhile. */
const LATER_TURN_LOOKBACK = 200;
const WRITE_ATTEMPTS = 5;
const SWEEP_INTERVAL_MS = 5_000;
/** Providers reset on their own clock, so the retry leaves a little room instead of arriving a second early. */
const RESET_SLACK_MS = 10_000;
/** A busy conversation is tried again shortly, a few times. */
const BUSY_RETRY_MS = 30_000;
const MAX_BUSY_ATTEMPTS = 10;
/** After this long the operator has moved on; answering on its own would surprise them. */
const MAX_LATE_MS = 24 * 60 * 60_000;

const authSourceSchema = z.enum(["none", "token", "basic", "loopback"]);
const entrySchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  retryAt: z.string().datetime(),
  createdAt: z.string().datetime(),
  status: z.enum(["waiting", "failed"]),
  /** When the next attempt may start, while the conversation is busy. */
  notBefore: z.string().datetime().optional(),
  attempts: z.number().int().nonnegative(),
  actorId: z.string().min(1),
  authActorSource: authSourceSchema.optional(),
});
type Entry = z.infer<typeof entrySchema>;

export interface PlanLimitRetryActor {
  actorId: string;
  authActorSource?: string;
}

export interface ChatPlanLimitRetryServiceDependencies {
  storage: Pick<
    Storage,
    | "chatMessages"
    | "chatSessionBindings"
    | "chatSessionBranchState"
    | "chatSessionMeta"
    | "chatTurnTraces"
    | "sessions"
    | "systemSettings"
  >;
  /** The operator's own Retry. It keeps every policy, Ward and approval check that a click would meet. */
  retryTurn(
    sessionId: string,
    turnId: string,
    input: Partial<ChatSendMessageRequest>,
    options: { assertStillWanted: () => Promise<void> },
  ): Promise<unknown>;
  /** Runs work the host waits for on shutdown, or resolves without running it once shutdown began. */
  runWork(work: () => Promise<void>): Promise<unknown>;
  publishRealtime(
    eventType: string,
    source: string,
    payload: Record<string, unknown>,
    options?: Pick<RealtimeEvent, "links">,
  ): Promise<unknown>;
  now?: () => number;
}

/**
 * Holds one waiting retry per conversation until the plan limit that stopped its last answer resets. The retry
 * belongs to that answer: once the conversation moves on (a new message, an edit, another retry), it no longer runs.
 */
export class ChatPlanLimitRetryService {
  private lastSweepAt = 0;
  private readonly inFlight = new Set<string>();

  public constructor(private readonly deps: ChatPlanLimitRetryServiceDependencies) {}

  public async get(sessionId: string): Promise<ChatPlanLimitRetryRecord | null> {
    const entry = (await this.read()).find((item) => item.sessionId === sessionId);
    return entry && (await this.findStoppedTurn(entry)) ? toRecord(entry) : null;
  }

  public async schedule(
    sessionId: string,
    turnId: string,
    actor: PlanLimitRetryActor,
  ): Promise<ChatPlanLimitRetryRecord> {
    await refuseResendInChannelConversation(this.deps.storage, sessionId);
    const trace = await this.findStoppedTurn({ sessionId, turnId });
    if (!trace) throw new NotFoundError({ entity: "Answer stopped by a plan limit", id: turnId });
    const retryAt = trace.failure?.planLimit?.resetsAt;
    if (!retryAt) throw new ConflictError({ message: "The provider didn't say when this limit resets." });
    if (Date.parse(retryAt) <= this.now()) {
      throw new ConflictError({ message: "This limit has already reset. Retry the answer now." });
    }
    const authActorSource = authSourceSchema.safeParse(actor.authActorSource);
    const entry: Entry = {
      sessionId,
      turnId,
      retryAt,
      createdAt: new Date(this.now()).toISOString(),
      status: "waiting",
      attempts: 0,
      actorId: actor.actorId,
      ...(authActorSource.success ? { authActorSource: authActorSource.data } : {}),
    };
    await this.makeRoom(sessionId);
    await this.change((entries) => {
      const others = entries.filter((item) => item.sessionId !== sessionId);
      const stillWaiting = others.filter((item) => item.status === "waiting");
      if (stillWaiting.length >= MAX_ENTRIES) {
        throw new ConflictError({ message: "Too many conversations are already waiting for a limit to reset." });
      }
      // A failed retry only explains itself on its card, so old ones make room instead of blocking new ones.
      const failed = others.filter((item) => item.status === "failed").slice(-MAX_FAILED_ENTRIES);
      return [...failed, ...stillWaiting, entry];
    });
    await this.publish(sessionId);
    return toRecord(entry);
  }

  /** When every waiting place is taken, gives up the ones whose conversation has moved on since. */
  private async makeRoom(sessionId: string): Promise<void> {
    const waiting = (await this.read()).filter((item) => item.status === "waiting" && item.sessionId !== sessionId);
    if (waiting.length < MAX_ENTRIES) return;
    const gone: Entry[] = [];
    for (const entry of waiting) {
      if (!(await this.findStoppedTurn(entry))) gone.push(entry);
    }
    await this.change((entries) => entries.filter((item) => !gone.some((entry) => isSameEntry(item, entry))));
  }

  public async cancel(sessionId: string): Promise<void> {
    if (await this.change((entries) => entries.filter((item) => item.sessionId !== sessionId))) {
      await this.publish(sessionId);
    } else if (this.inFlight.has(sessionId)) {
      throw new ConflictError({ message: "This retry has already started. Stop the answer instead." });
    }
  }

  /** Starts every retry whose time has come. Returns before the answers finish, so the shared tick is never held up. */
  public async runDue(): Promise<void> {
    const now = this.now();
    if (now - this.lastSweepAt < SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = now;
    try {
      await this.startDue(now);
    } catch (error) {
      // Chat reminders share this tick, so a failed read here must not hold them up.
      log.error("plan limit retry sweep failed", error);
    }
  }

  private async startDue(now: number): Promise<void> {
    const due = (await this.read()).filter(
      (entry) => entry.status === "waiting" && !this.inFlight.has(entry.sessionId) && dueAt(entry) <= now,
    );
    for (const entry of due) {
      this.inFlight.add(entry.sessionId);
      void this.deps
        .runWork(() => this.run(entry))
        .catch((error: unknown) => log.error("plan limit retry failed", error))
        .finally(() => this.inFlight.delete(entry.sessionId));
    }
  }

  private async run(entry: Entry): Promise<void> {
    const trace = await this.findStoppedTurn(entry);
    if (!trace) {
      await this.replace(entry, undefined);
      return;
    }
    if (this.now() - Date.parse(entry.retryAt) > MAX_LATE_MS) {
      await this.replace(entry, { ...entry, status: "failed" });
      return;
    }
    // Claimed before it starts: a crash can lose this retry, but can never run it twice.
    if (!(await this.replace(entry, undefined))) return;
    try {
      await this.deps.retryTurn(entry.sessionId, entry.turnId, retryInput(trace, entry), {
        assertStillWanted: async () => {
          if (!(await this.findStoppedTurn(entry))) {
            throw new ConflictError({ message: "The conversation moved on before this retry started." });
          }
        },
      });
    } catch (error) {
      await this.recordFailedStart(entry, error);
    }
  }

  private async recordFailedStart(entry: Entry, error: unknown): Promise<void> {
    // Once a new answer exists it carries its own failure, and this retry has done its part.
    if (!(await this.findStoppedTurn(entry))) return;
    const attempts = entry.attempts + 1;
    const busy = error instanceof ConflictError && attempts < MAX_BUSY_ATTEMPTS;
    if (!busy)
      log.warn("plan limit retry could not start", { sessionId: entry.sessionId, turnId: entry.turnId, error });
    const next: Entry = busy
      ? { ...entry, attempts, notBefore: new Date(this.now() + BUSY_RETRY_MS).toISOString() }
      : { ...entry, attempts, status: "failed" };
    // A retry the operator set meanwhile wins over this one.
    await this.change((entries) =>
      entries.some((item) => item.sessionId === entry.sessionId) ? entries : [...entries, next],
    );
    await this.publish(entry.sessionId);
  }

  /** The stopped answer, only while it is still the conversation's latest one. */
  private async findStoppedTurn(
    target: Pick<Entry, "sessionId" | "turnId"> & Partial<Pick<Entry, "createdAt">>,
  ): Promise<ChatTurnTraceRecord | undefined> {
    const meta = await this.deps.storage.chatSessionMeta.get(target.sessionId);
    if (!meta || meta.lifecycleStatus === "archived") return undefined;
    const leaf = await this.deps.storage.chatSessionBranchState.get(target.sessionId);
    if (leaf?.activeLeafTurnId !== target.turnId) return undefined;
    const trace = await this.readTrace(target.turnId);
    const stopped = trace?.status === "failed" || trace?.status === "partial";
    if (trace?.sessionId !== target.sessionId || !stopped || !trace.failure?.planLimit) return undefined;
    return target.createdAt && (await this.operatorMovedOn(target.sessionId, target.turnId, target.createdAt))
      ? undefined
      : trace;
  }

  /**
   * True once the operator sent, edited or retried anything after setting the retry, even if they have since gone back
   * to the stopped answer. Turns the Gateway starts by itself, such as heartbeats, don't count.
   */
  private async operatorMovedOn(sessionId: string, turnId: string, since: string): Promise<boolean> {
    const turns = await this.deps.storage.chatTurnTraces.listBySession(sessionId, LATER_TURN_LOOKBACK);
    for (const turn of turns.filter((item) => item.turnId !== turnId && item.startedAt > since)) {
      const message = await this.deps.storage.chatMessages.get(turn.userMessageId);
      if (message?.sourceAuthority === "operator") return true;
    }
    return false;
  }

  private async readTrace(turnId: string): Promise<ChatTurnTraceRecord | undefined> {
    try {
      return await this.deps.storage.chatTurnTraces.get(turnId);
    } catch (error) {
      if (error instanceof NotFoundError) return undefined;
      throw error;
    }
  }

  private async read(): Promise<Entry[]> {
    return parseEntries((await this.deps.storage.systemSettings.get<unknown>(SETTING_KEY))?.value);
  }

  /** Swaps exactly this entry; false when it was cancelled or set again meanwhile. */
  private async replace(entry: Entry, next: Entry | undefined): Promise<boolean> {
    const changed = await this.change((entries) =>
      entries.flatMap((item) => (isSameEntry(item, entry) ? (next ? [next] : []) : [item])),
    );
    if (changed) await this.publish(entry.sessionId);
    return changed;
  }

  private async change(update: (entries: Entry[]) => Entry[]): Promise<boolean> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const previous = await this.deps.storage.systemSettings.get<unknown>(SETTING_KEY);
      const entries = parseEntries(previous?.value);
      const next = update(entries);
      if (JSON.stringify(next) === JSON.stringify(entries)) return false;
      const at = new Date(this.now()).toISOString();
      if (await this.deps.storage.systemSettings.compareAndSet(SETTING_KEY, previous, next, at)) return true;
    }
    throw new ConflictError({
      code: "WRITE_CONFLICT",
      message: "The waiting retry is being changed elsewhere. Try again.",
    });
  }

  /** Tells open pages. The change is already saved, so failing to tell them must not make it look undone. */
  private async publish(sessionId: string): Promise<void> {
    try {
      await this.deps.publishRealtime("chat_plan_limit_retry_changed", "chat", { sessionId }, { links: { sessionId } });
    } catch (error) {
      log.warn("plan limit retry change was saved but not announced", { sessionId, error });
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

function parseEntries(value: unknown): Entry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = entrySchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

function isSameEntry(left: Entry, right: Entry): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function dueAt(entry: Entry): number {
  return Math.max(Date.parse(entry.retryAt) + RESET_SLACK_MS, entry.notBefore ? Date.parse(entry.notBefore) : 0);
}

function toRecord(entry: Entry): ChatPlanLimitRetryRecord {
  const { sessionId, turnId, retryAt, createdAt, status } = entry;
  return { sessionId, turnId, retryAt, createdAt, status };
}

/** The stopped answer's own settings. Its web access is not among them: a retry reads that from the turn it repeats. */
function retryInput(trace: ChatTurnTraceRecord, entry: Entry): Partial<ChatSendMessageRequest> {
  return {
    providerId: trace.routing.effectiveProviderId ?? trace.routing.primaryProviderId,
    model: trace.routing.effectiveModel ?? trace.routing.primaryModel ?? trace.model,
    mode: trace.mode,
    webMode: trace.webMode,
    // A request's memory mode is saved to the chat, so an agent's own limit must not travel as one.
    ...(trace.memoryMode === "off" ? { useMemory: false } : {}),
    ...(turnMaySaveMemory(trace) ? { memoryMode: chatMemorySetting(trace.memoryMode) } : {}),
    thinkingLevel: trace.thinkingLevel,
    speedMode: trace.speedMode,
    subagentPolicy: trace.subagentPolicy,
    operatorId: entry.actorId,
    authActorId: entry.actorId,
    authActorSource: entry.authActorSource,
  };
}

export function createChatPlanLimitRetryService(
  host: Pick<ChatPlanLimitRetryServiceDependencies, "storage" | "publishRealtime"> & {
    /** What the Gateway waits for before it closes its storage. */
    readonly backgroundTasks: Set<Promise<void>>;
  },
  work: Pick<ChatPlanLimitRetryServiceDependencies, "retryTurn" | "runWork">,
): ChatPlanLimitRetryService {
  return new ChatPlanLimitRetryService({
    storage: host.storage,
    ...work,
    runWork: (run) => {
      const task = work.runWork(run);
      trackBackgroundTask(
        host.backgroundTasks,
        task.then(
          () => undefined,
          () => undefined,
        ),
      );
      return task;
    },
    publishRealtime: async (eventType, source, payload, options) =>
      await host.publishRealtime(eventType, source, payload, options),
  });
}

/** The Chat route methods for waiting retries, read from their owner at call time. */
export function composePlanLimitRetryRoutes(owner: { readonly planLimitRetries: ChatPlanLimitRetryService }) {
  return {
    getPlanLimitRetry: async (sessionId: string) => await owner.planLimitRetries.get(sessionId),
    schedulePlanLimitRetry: async (sessionId: string, turnId: string, actor: PlanLimitRetryActor) =>
      await owner.planLimitRetries.schedule(sessionId, turnId, actor),
    cancelPlanLimitRetry: async (sessionId: string) => await owner.planLimitRetries.cancel(sessionId),
  };
}
