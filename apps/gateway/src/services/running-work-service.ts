import type {
  ChatTurnTraceRecord,
  CronRunRecord,
  DurableRunRecord,
  RunningWorkItem,
  RunningWorkSnapshot,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";

export type RunningWorkStorage = Pick<
  Storage,
  "chatSessionMeta" | "chatTurnTraces" | "cronJobs" | "cronRuns" | "durableRuns"
>;

export const MAX_RUNNING_WORK_ITEMS = 20;
const PAGE_SIZE = 500;

/** Bookkeeping that only waits for an approval; the approval itself survives a restart. */
const NOT_WORK = new Set(["approval.wait"]);

const BACKGROUND_TITLES: Record<string, string> = {
  "chat.turn.execute": "Finishing a reply",
  "chat.post_commit.effect": "Finishing a reply",
  "connector.delivery": "Sending a message",
  "hook.delivery": "Running a hook",
  "learning.review": "Learning from a chat",
  "media.video.generate": "Making a video",
  "memory.maintenance": "Tidying memory",
  "orchestration.plan.execute": "Working through a plan",
};

/**
 * Reads what stopping the runtime would interrupt, from saved state rather than from
 * in-memory counters, so an update can wait for it. A chat whose saved run is waiting or
 * paused (for an approval, an answer or a delegated helper) is left out, because it
 * continues after a restart; startup marks any other unfinished turn as interrupted. A failed
 * or incomplete read throws; the caller must not treat it as "nothing runs".
 */
export class RunningWorkService {
  public constructor(private readonly storage: RunningWorkStorage) {}

  public async read(): Promise<RunningWorkSnapshot> {
    const [traces, runningRuns, cronRuns] = await Promise.all([
      this.listActiveTurns(),
      this.listRunningRuns(),
      this.storage.cronRuns.listPendingSettlement(PAGE_SIZE),
    ]);
    // Waiting runs could fill the page and hide a running one, so a full page is not a complete answer.
    if (cronRuns.length >= PAGE_SIZE) throw new Error("There are too many unsettled schedule runs to check.");
    const turns = await this.dropParked(traces);
    const items = [
      ...(await this.describeTurns(turns, cronRuns)),
      ...(await this.describeSchedules(cronRuns)),
      ...describeBackground(runningRuns, traces),
    ].sort((left, right) => (left.startedAt ?? "").localeCompare(right.startedAt ?? ""));
    return { items: items.slice(0, MAX_RUNNING_WORK_ITEMS), total: items.length };
  }

  private async listActiveTurns(): Promise<ChatTurnTraceRecord[]> {
    const traces: ChatTurnTraceRecord[] = [];
    let last: ChatTurnTraceRecord | undefined;
    while (true) {
      const page = await this.storage.chatTurnTraces.listActivePage({
        afterStartedAt: last?.startedAt,
        afterTurnId: last?.turnId,
        limit: PAGE_SIZE,
      });
      traces.push(...page);
      last = page.at(-1);
      if (!last || page.length < PAGE_SIZE) return traces;
    }
  }

  private async listRunningRuns(): Promise<DurableRunRecord[]> {
    const runIds = await this.storage.durableRuns.listRunIdsByStatus("running", PAGE_SIZE);
    return [...(await this.storage.durableRuns.getRunsByIds(runIds)).values()];
  }

  private async dropParked(traces: ChatTurnTraceRecord[]): Promise<ChatTurnTraceRecord[]> {
    const owners = await this.storage.durableRuns.getRunsByIds(traces.map((trace) => trace.durable?.runId));
    return traces.filter((trace) => {
      const owner = trace.durable?.runId ? owners.get(trace.durable.runId) : undefined;
      return owner?.status !== "waiting" && owner?.status !== "paused";
    });
  }

  private async describeTurns(turns: ChatTurnTraceRecord[], cronRuns: CronRunRecord[]): Promise<RunningWorkItem[]> {
    const scheduleByTurn = new Map(cronRuns.flatMap((run) => (run.childTurnId ? [[run.childTurnId, run]] : [])));
    // One line per conversation: its oldest unfinished turn.
    const bySession = new Map<string, ChatTurnTraceRecord>();
    for (const turn of turns) if (!bySession.has(turn.sessionId)) bySession.set(turn.sessionId, turn);
    const meta = await this.storage.chatSessionMeta.listBySessionIds([...bySession.keys()]);
    return await Promise.all(
      [...bySession.values()].map(async (turn): Promise<RunningWorkItem> => {
        const schedule = scheduleByTurn.get(turn.turnId);
        return {
          kind: schedule ? "schedule" : "chat",
          title: schedule
            ? await this.scheduleName(schedule)
            : meta.get(turn.sessionId)?.title?.trim() || "Untitled chat",
          startedAt: turn.startedAt,
          ...(waitsForOperator(turn) ? { waitingOnYou: true } : {}),
        };
      }),
    );
  }

  /** Schedules that run on their own. One that started a chat is described by that chat's turn. */
  private async describeSchedules(cronRuns: CronRunRecord[]): Promise<RunningWorkItem[]> {
    return await Promise.all(
      cronRuns
        .filter((run) => !run.childTurnId && run.status !== "waiting")
        .map(async (run) => ({
          kind: "schedule" as const,
          title: await this.scheduleName(run),
          startedAt: run.startedAt ?? run.createdAt,
        })),
    );
  }

  private async scheduleName(run: CronRunRecord): Promise<string> {
    return (await this.storage.cronJobs.get(run.jobId))?.name?.trim() || run.jobId;
  }
}

function waitsForOperator(trace: ChatTurnTraceRecord): boolean {
  return trace.status === "waiting_for_approval" || trace.status === "waiting_for_user_input";
}

function describeBackground(runs: DurableRunRecord[], traces: ChatTurnTraceRecord[]): RunningWorkItem[] {
  const ownedByTurn = new Set(traces.map((trace) => trace.durable?.runId));
  return runs
    .filter((run) => !ownedByTurn.has(run.runId) && !NOT_WORK.has(run.workflowKey))
    .map((run) => ({
      kind: "background",
      title: BACKGROUND_TITLES[run.workflowKey] ?? "Background work",
      startedAt: run.startedAt ?? run.createdAt,
    }));
}
