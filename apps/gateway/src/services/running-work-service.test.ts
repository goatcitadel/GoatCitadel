import { describe, expect, it } from "vitest";
import { MAX_RUNNING_WORK_ITEMS, RunningWorkService, type RunningWorkStorage } from "./running-work-service.js";

type Trace = { turnId: string; sessionId: string; status: string; startedAt: string; durable?: { runId?: string } };
type Run = { runId: string; workflowKey: string; status: string; startedAt?: string; createdAt: string };
type CronRun = {
  runId: string;
  jobId: string;
  status: string;
  childTurnId?: string;
  startedAt?: string;
  createdAt: string;
};

const at = (minute: number) => `2026-12-23T10:${String(minute).padStart(2, "0")}:00.000Z`;

function service(input: {
  traces?: Trace[];
  runs?: Run[];
  cronRuns?: CronRun[];
  titles?: Record<string, string>;
  jobs?: Record<string, string>;
}) {
  const runs = input.runs ?? [];
  const storage = {
    chatTurnTraces: {
      listActivePage: async (page: { afterTurnId?: string; limit?: number } = {}) => {
        const all = input.traces ?? [];
        const start = page.afterTurnId ? all.findIndex((trace) => trace.turnId === page.afterTurnId) + 1 : 0;
        return all.slice(start, start + (page.limit ?? 500));
      },
    },
    durableRuns: {
      listRunIdsByStatus: async (status: string) => runs.filter((run) => run.status === status).map((run) => run.runId),
      getRunsByIds: async (ids: string[]) =>
        new Map(runs.filter((run) => ids.includes(run.runId)).map((run) => [run.runId, run])),
    },
    cronRuns: { listPendingSettlement: async () => input.cronRuns ?? [] },
    cronJobs: {
      get: async (jobId: string) => (input.jobs?.[jobId] ? { jobId, name: input.jobs[jobId] } : undefined),
    },
    chatSessionMeta: {
      listBySessionIds: async (ids: string[]) =>
        new Map(ids.flatMap((id) => (input.titles?.[id] ? [[id, { sessionId: id, title: input.titles[id] }]] : []))),
    },
  };
  return new RunningWorkService(storage as unknown as RunningWorkStorage);
}

describe("RunningWorkService", () => {
  it("fails instead of guessing when there are more unsettled schedule runs than it reads", async () => {
    const cronRuns = Array.from({ length: 500 }, (_, index) => ({ runId: `run-${index}`, status: "waiting" }));
    await expect(service({ cronRuns: cronRuns as never }).read()).rejects.toThrow(/schedule runs/);
  });

  it("is empty when nothing runs", async () => {
    expect(await service({}).read()).toEqual({ items: [], total: 0 });
  });

  it("lists a running chat once, by its title", async () => {
    const snapshot = await service({
      traces: [
        { turnId: "t1", sessionId: "s1", status: "running", startedAt: at(1), durable: { runId: "r1" } },
        { turnId: "t2", sessionId: "s1", status: "queued", startedAt: at(2) },
        { turnId: "t3", sessionId: "s2", status: "waiting_for_tool", startedAt: at(3) },
      ],
      runs: [{ runId: "r1", workflowKey: "chat.turn.execute", status: "running", createdAt: at(1) }],
      titles: { s1: "Compare heat pump prices" },
    }).read();

    expect(snapshot).toEqual({
      items: [
        { kind: "chat", title: "Compare heat pump prices", startedAt: at(1) },
        { kind: "chat", title: "Untitled chat", startedAt: at(3) },
      ],
      total: 2,
    });
  });

  it("leaves out a chat whose saved run waits for the operator, since it survives a restart", async () => {
    const snapshot = await service({
      traces: [
        { turnId: "t1", sessionId: "s1", status: "waiting_for_approval", startedAt: at(1), durable: { runId: "r1" } },
        { turnId: "t2", sessionId: "s2", status: "waiting_for_user_input", startedAt: at(2), durable: { runId: "r2" } },
      ],
      runs: [
        { runId: "r1", workflowKey: "chat.turn.execute", status: "waiting", createdAt: at(1) },
        { runId: "r2", workflowKey: "chat.turn.execute", status: "paused", createdAt: at(2) },
      ],
    }).read();

    expect(snapshot.total).toBe(0);
  });

  it("leaves out a chat parked on a delegated helper or paused, but counts one in the middle of a tool call", async () => {
    const snapshot = await service({
      traces: [
        { turnId: "t1", sessionId: "s1", status: "waiting_for_tool", startedAt: at(1), durable: { runId: "r1" } },
        { turnId: "t2", sessionId: "s2", status: "running", startedAt: at(2), durable: { runId: "r2" } },
        { turnId: "t3", sessionId: "s3", status: "waiting_for_tool", startedAt: at(3), durable: { runId: "r3" } },
      ],
      runs: [
        { runId: "r1", workflowKey: "chat.turn.execute", status: "waiting", createdAt: at(1) },
        { runId: "r2", workflowKey: "chat.turn.execute", status: "paused", createdAt: at(2) },
        { runId: "r3", workflowKey: "chat.turn.execute", status: "running", createdAt: at(3) },
      ],
      titles: { s3: "Using a tool" },
    }).read();

    expect(snapshot.items.map((item) => item.title)).toEqual(["Using a tool"]);
  });

  it("lists a chat that waits for the operator when a restart would lose it", async () => {
    const snapshot = await service({
      traces: [
        { turnId: "t1", sessionId: "s1", status: "waiting_for_approval", startedAt: at(1) },
        { turnId: "t2", sessionId: "s2", status: "waiting_for_approval", startedAt: at(2), durable: { runId: "gone" } },
        { turnId: "t3", sessionId: "s3", status: "waiting_for_approval", startedAt: at(3), durable: { runId: "r3" } },
      ],
      runs: [{ runId: "r3", workflowKey: "chat.turn.execute", status: "running", createdAt: at(3) }],
      titles: { s1: "One", s2: "Two", s3: "Three" },
    }).read();

    expect(snapshot.items.map((item) => [item.title, item.waitingOnYou])).toEqual([
      ["One", true],
      ["Two", true],
      ["Three", true],
    ]);
  });

  it("shows a scheduled chat as its schedule, once", async () => {
    const snapshot = await service({
      traces: [{ turnId: "t1", sessionId: "s1", status: "running", startedAt: at(4) }],
      cronRuns: [
        { runId: "c1", jobId: "brief", status: "waiting", childTurnId: "t1", createdAt: at(3) },
        { runId: "c2", jobId: "report", status: "running", startedAt: at(5), createdAt: at(5) },
      ],
      jobs: { brief: "Morning brief" },
    }).read();

    expect(snapshot.items).toEqual([
      { kind: "schedule", title: "Morning brief", startedAt: at(4) },
      { kind: "schedule", title: "report", startedAt: at(5) },
    ]);
  });

  it("does not hold an update for a schedule whose chat waits safely for approval", async () => {
    const snapshot = await service({
      traces: [
        { turnId: "t1", sessionId: "s1", status: "waiting_for_approval", startedAt: at(4), durable: { runId: "r1" } },
      ],
      runs: [{ runId: "r1", workflowKey: "chat.turn.execute", status: "waiting", createdAt: at(4) }],
      cronRuns: [{ runId: "c1", jobId: "brief", status: "waiting", childTurnId: "t1", createdAt: at(3) }],
    }).read();

    expect(snapshot.total).toBe(0);
  });

  it("names other background work in plain words and skips approval bookkeeping", async () => {
    const snapshot = await service({
      runs: [
        { runId: "r1", workflowKey: "media.video.generate", status: "running", startedAt: at(2), createdAt: at(1) },
        { runId: "r2", workflowKey: "approval.wait", status: "running", createdAt: at(1) },
        { runId: "r3", workflowKey: "brand.new", status: "running", createdAt: at(3) },
        { runId: "r4", workflowKey: "media.video.generate", status: "queued", createdAt: at(3) },
      ],
    }).read();

    expect(snapshot.items).toEqual([
      { kind: "background", title: "Making a video", startedAt: at(2) },
      { kind: "background", title: "Background work", startedAt: at(3) },
    ]);
  });

  it("reads every page and bounds the list without hiding the count", async () => {
    const traces = Array.from({ length: 501 }, (_, index) => ({
      turnId: `t${index}`,
      sessionId: `s${index}`,
      status: "running",
      startedAt: at(1),
    }));

    const snapshot = await service({ traces }).read();

    expect(snapshot.total).toBe(501);
    expect(snapshot.items).toHaveLength(MAX_RUNNING_WORK_ITEMS);
  });
});
