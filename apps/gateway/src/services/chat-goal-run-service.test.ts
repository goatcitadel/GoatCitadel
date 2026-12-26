import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError } from "@goatcitadel/contracts";
import type { StoredChatGoalRun } from "@goatcitadel/storage";
import {
  ChatGoalRunService,
  type ChatGoalRunDeps,
  type GoalCheckOutcome,
  type GoalStep,
} from "./chat-goal-run-service.js";

const CHAT = "chat-1";

/** The storage rules that matter here: one goal per chat, and a change must name the newest copy. */
function memoryRepo() {
  const rows = new Map<string, StoredChatGoalRun>();
  return {
    rows,
    get: async (sessionId: string) => rows.get(sessionId),
    listRunning: async () => [...rows.values()].filter((run) => run.status === "running"),
    start: async (input: Parameters<ChatGoalRunDeps["repo"]["start"]>[0]) => {
      const run = {
        ...input,
        status: "running",
        budgetPerRunUsd: input.budgetUsd,
        stepsUsed: 0,
        costUsd: 0,
        costLimitUsd: input.budgetUsd,
        sameFailureCount: 0,
        noProgressCount: 0,
        revision: 1,
        createdAt: input.at,
        updatedAt: input.at,
      } as unknown as StoredChatGoalRun;
      rows.set(input.sessionId, run);
      return run;
    },
    update: async (from: StoredChatGoalRun, patch: Partial<StoredChatGoalRun>, at: string) => {
      const current = rows.get(from.sessionId);
      if (current?.goalId !== from.goalId || current.revision !== from.revision)
        throw new ConflictError({ message: "changed" });
      const next = { ...from, ...patch, revision: from.revision + 1, updatedAt: at };
      rows.set(from.sessionId, next);
      return next;
    },
  };
}

function setup(overrides: Partial<ChatGoalRunDeps> = {}) {
  const repo = memoryRepo();
  const steps = new Map<string, GoalStep>();
  const sent: { turnId: string; content: string }[] = [];
  const state = { now: Date.parse("2026-12-24T10:00:00.000Z"), busy: false, eligible: true, shell: true };
  const costs = new Map<string, number>();
  const progress: boolean[] = [];
  const checks: GoalCheckOutcome[] = [];
  const runCheck = vi.fn(async (): Promise<GoalCheckOutcome> => checks.shift() ?? failed("1 failed"));
  const service = new ChatGoalRunService({
    repo: repo as unknown as ChatGoalRunDeps["repo"],
    now: () => new Date(state.now),
    readChat: async () => ({ workspaceId: "default", eligible: state.eligible }),
    readiness: async () => ({ savedTurns: true, checks: state.shell, paused: false }),
    resolveCheckFolder: async () => "/work/project",
    inspectCheck: async () => undefined,
    runCheck,
    isChatBusy: async () => state.busy,
    readReplyUseUsd: async (_session, turnId) => costs.get(turnId) ?? 0,
    broughtSomethingNew: async () => progress.shift() ?? true,
    readStep: async (_session, turnId) => steps.get(turnId),
    sendStep: async (_run, turnId, content) => {
      sent.push({ turnId, content });
      steps.set(turnId, { status: "running" });
    },
    ...overrides,
  });
  const tick = async (ms = 5_000) => {
    state.now += ms;
    await service.sweep();
    await service.settled();
  };
  const answer = (step: Partial<GoalStep> = {}, costUsd = 0.1) => {
    const last = sent.at(-1);
    if (!last) throw new Error("no step was sent");
    costs.set(last.turnId, costUsd);
    steps.set(last.turnId, { status: "completed", answer: "Worked on it.", ...step });
  };
  const start = (input: Partial<Parameters<ChatGoalRunService["start"]>[0]["input"]> = {}) =>
    service.start({
      sessionId: CHAT,
      actorId: "operator",
      input: { goal: "Make the tests pass", checkCommand: "pnpm test", ...input },
    });
  const current = () => repo.rows.get(CHAT)!;
  return { service, repo, steps, costs, progress, sent, state, checks, runCheck, tick, answer, start, current };
}

const failed = (output: string): GoalCheckOutcome => ({ kind: "ran", exitCode: 1, output });
const passed: GoalCheckOutcome = { kind: "ran", exitCode: 0, output: "ok" };

describe("ChatGoalRunService", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it("works step by step until the check passes", async () => {
    await t.start();
    await t.tick();
    expect(t.sent).toHaveLength(1);
    expect(t.runCheck).not.toHaveBeenCalled();
    t.answer({}, 0.4);
    await t.tick();
    expect(t.current()).toMatchObject({ status: "running", stepsUsed: 1, sameFailureCount: 1 });
    expect(t.current().costUsd).toBeCloseTo(0.4);
    await t.tick();
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]?.content).toContain("failed with exit code 1");
    t.answer();
    t.checks.push(passed);
    await t.tick();
    expect(t.current()).toMatchObject({ status: "done", reason: "check_passed", stepsUsed: 2 });
    await t.tick();
    expect(t.sent).toHaveLength(2);
  });

  it("lets the operator's message go first", async () => {
    await t.start();
    t.state.busy = true;
    await t.tick();
    expect(t.sent).toHaveLength(0);
    t.state.busy = false;
    await t.tick();
    t.answer();
    await t.tick();
    // A message queued in the box is sent as soon as the step ends, so the goal leaves a gap for it.
    await t.tick(1_000);
    expect(t.sent).toHaveLength(1);
    await t.tick(3_000);
    expect(t.sent).toHaveLength(2);
  });

  it.each(["running", "waiting_for_approval", "waiting_for_user_input"] as const)(
    "waits while a step is %s",
    async (status) => {
      await t.start();
      await t.tick();
      t.steps.set(t.sent[0]!.turnId, { status });
      await t.tick();
      expect(t.runCheck).not.toHaveBeenCalled();
      expect(t.sent).toHaveLength(1);
      expect(t.current().status).toBe("running");
    },
  );

  it("pauses when the check fails the same way three times", async () => {
    await t.start();
    for (const output of ["1 failed in 2s", "1 failed in 3s", "1 failed in 4s"]) {
      await t.tick();
      t.answer();
      t.checks.push(failed(output));
      await t.tick();
    }
    expect(t.current()).toMatchObject({ status: "paused", reason: "same_failure", stepsUsed: 3 });
    const resumed = await t.service.act({ sessionId: CHAT, action: "keep_going", goalId: t.current().goalId });
    expect(resumed.goalRun).toMatchObject({ status: "running", sameFailureCount: 0 });
    expect(resumed.goalRun?.reason).toBeUndefined();
  });

  it("starts the count again when the failure changes", async () => {
    await t.start();
    for (const output of ["3 failed", "3 failed", "2 failed", "2 failed"]) {
      await t.tick();
      t.answer();
      t.checks.push(failed(output));
      await t.tick();
    }
    expect(t.current()).toMatchObject({ status: "running", sameFailureCount: 2 });
  });

  it("has no limit unless the operator sets one", async () => {
    await t.start({ checkCommand: undefined });
    for (let reply = 0; reply < 60; reply += 1) {
      await t.tick();
      t.answer({}, 5);
      await t.tick();
    }
    expect(t.sent).toHaveLength(60);
    expect(t.current()).toMatchObject({ status: "running" });
    expect(t.current().costUsd).toBeCloseTo(300);
  });

  it("pauses at the operator's limit and allows the same amount again after it", async () => {
    await t.start({ checkCommand: undefined, budgetUsd: 3 });
    await t.tick();
    t.answer({}, 3.1);
    await t.tick();
    expect(t.current()).toMatchObject({ status: "paused", reason: "budget_used" });
    await t.service.act({ sessionId: CHAT, action: "keep_going", goalId: t.current().goalId });
    expect(t.current()).toMatchObject({ status: "running" });
    expect(t.current().costLimitUsd).toBeCloseTo(6.1);
  });

  it("leaves the limit alone when a goal that is under it keeps going", async () => {
    await t.start({ checkCommand: undefined, budgetUsd: 3 });
    await t.tick();
    t.answer({ answer: "Goal blocked: which database?" }, 1);
    await t.tick();
    await t.service.act({ sessionId: CHAT, action: "keep_going", goalId: t.current().goalId });
    expect(t.current()).toMatchObject({ status: "running", costLimitUsd: 3 });
  });

  it("shows what a running reply has used so far, and counts it once, also after a restart", async () => {
    await t.start({ checkCommand: undefined });
    await t.tick();
    t.costs.set(t.sent[0]!.turnId, 0.7);
    const stored = t.current();
    expect((await t.service.status(CHAT)).goalRun?.costUsd).toBeCloseTo(0.7);
    expect(t.current()).toEqual(stored);
    const steps: Partial<ChatGoalRunDeps> = {
      repo: t.repo as unknown as ChatGoalRunDeps["repo"],
      readReplyUseUsd: async () => 0.7,
      readStep: async () => ({ status: "completed", answer: "Worked on it." }),
    };
    const restarted = setup(steps);
    await restarted.tick();
    expect(t.current().costUsd).toBeCloseTo(0.7);
    expect((await restarted.service.status(CHAT)).goalRun?.costUsd).toBeCloseTo(0.7);
  });

  /** Sends as many replies as there are entries, each bringing something new or not. */
  async function replies(progress: boolean[], outputs: string[] = []) {
    for (const [index, isNew] of progress.entries()) {
      await t.tick();
      t.answer({}, 0);
      t.progress.push(isNew);
      if (outputs[index]) t.checks.push(failed(outputs[index]));
      await t.tick();
    }
  }

  it("pauses after three replies in a row that brought nothing new, whatever they cost", async () => {
    await t.start({ checkCommand: undefined });
    await replies([false, false, false]);
    expect(t.current()).toMatchObject({ status: "paused", reason: "no_progress", noProgressCount: 3 });
    expect(t.sent).toHaveLength(3);
    await t.service.act({ sessionId: CHAT, action: "keep_going", goalId: t.current().goalId });
    expect(t.current()).toMatchObject({ status: "running", noProgressCount: 0 });
    await replies([false, false]);
    expect(t.current().status).toBe("running");
    await replies([false]);
    expect(t.current()).toMatchObject({ status: "paused", reason: "no_progress" });
    expect(t.sent).toHaveLength(6);
  });

  it("starts the stuck count again after a reply that brought something", async () => {
    await t.start({ checkCommand: undefined });
    await replies([false, false, true, false, false]);
    expect(t.current()).toMatchObject({ status: "running", noProgressCount: 2 });
  });

  it("is stuck too when the check fails in a new way each time, and says so when it fails the same way", async () => {
    await t.start();
    await replies([false, false, false], ["1 failed", "2 failed", "3 failed"]);
    expect(t.current()).toMatchObject({ status: "paused", reason: "no_progress" });
    t = setup();
    await t.start();
    await replies([false, false, false], ["1 failed", "1 failed", "1 failed"]);
    expect(t.current()).toMatchObject({ status: "paused", reason: "same_failure" });
  });

  it.each([
    ["it is done", undefined, "Goal met.", { status: "done", reason: "not_checked" }],
    ["its check passed", "pnpm test", "Done.", { status: "done", reason: "check_passed" }],
    ["it needs the operator", undefined, "Goal blocked: a password", { status: "paused", reason: "needs_you" }],
  ])("does not call a goal stuck when %s", async (_name, checkCommand, words, expected) => {
    await t.start({ checkCommand });
    await replies([false, false], ["1 failed", "2 failed"]);
    await t.tick();
    t.answer({ answer: words });
    t.progress.push(false);
    t.checks.push(passed);
    await t.tick();
    expect(t.current()).toMatchObject(expected);
  });

  it("counts a reply once when its check could not run at first", async () => {
    await t.start();
    await replies([false], ["1 failed"]);
    await t.tick();
    t.answer({}, 0);
    t.progress.push(false, false);
    t.checks.push({ kind: "later" }, failed("2 failed"));
    await t.tick();
    expect(t.current().noProgressCount).toBe(1);
    await t.tick();
    expect(t.current().noProgressCount).toBe(2);
  });

  it("without a command, finishes on the model's word and says it was not checked", async () => {
    await t.start({ checkCommand: undefined });
    await t.tick();
    t.answer({ answer: "Written.\nGoal met." });
    await t.tick();
    expect(t.current()).toMatchObject({ status: "done", reason: "not_checked" });
    expect(t.runCheck).not.toHaveBeenCalled();
  });

  it("never takes the model's word over the command", async () => {
    await t.start();
    await t.tick();
    t.answer({ answer: "Goal met." });
    await t.tick();
    expect(t.current()).toMatchObject({ status: "running", stepsUsed: 1 });
  });

  it("pauses when the model needs the operator", async () => {
    await t.start();
    await t.tick();
    t.answer({ answer: "Hm.\nGoal blocked: the staging password" });
    t.checks.push(failed("x"));
    await t.tick();
    expect(t.current()).toMatchObject({ status: "paused", reason: "needs_you", detail: "the staging password" });
  });

  it.each([
    ["cancelled", "step_stopped"],
    ["failed", "step_failed"],
  ] as const)("pauses when a step is %s", async (status, reason) => {
    await t.start();
    await t.tick();
    t.answer({ status });
    await t.tick();
    expect(t.current()).toMatchObject({ status: "paused", reason });
    expect(t.runCheck).not.toHaveBeenCalled();
  });

  it("pauses when the command may no longer run", async () => {
    await t.start();
    await t.tick();
    t.answer();
    t.checks.push({ kind: "blocked", detail: "Shell commands in Chat is off." });
    await t.tick();
    expect(t.current()).toMatchObject({ status: "paused", reason: "check_blocked" });
    expect(t.current().detail).toContain("Shell commands");
    // The finished step was never checked, so "Keep going" checks it instead of paying for another one.
    t.checks.push(passed);
    await t.service.act({ sessionId: CHAT, action: "keep_going", goalId: t.current().goalId });
    await t.tick();
    expect(t.current()).toMatchObject({ status: "done", reason: "check_passed", stepsUsed: 1 });
    expect(t.current().costUsd).toBeCloseTo(0.1);
    expect(t.sent).toHaveLength(1);
  });

  it("allows no more use while the last reply is still to be checked", async () => {
    await t.start({ budgetUsd: 1 });
    await t.tick();
    t.answer({}, 1.2);
    t.checks.push({ kind: "blocked", detail: "off" }, failed("1 failed"));
    await t.tick();
    await t.service.act({ sessionId: CHAT, action: "keep_going", goalId: t.current().goalId });
    expect(t.current()).toMatchObject({ status: "running", costLimitUsd: 1 });
    await t.tick();
    expect(t.current()).toMatchObject({ status: "paused", reason: "budget_used" });
  });

  it("does not send a step again in a chat that no longer qualifies", async () => {
    const send = vi.fn(async () => {
      throw new ConflictError({ message: "busy" });
    });
    const s = setup({ sendStep: send });
    await s.start();
    await s.tick();
    s.state.eligible = false;
    await s.tick();
    expect(send).toHaveBeenCalledOnce();
    expect(s.current()).toMatchObject({ status: "paused", reason: "step_failed", stepsUsed: 0 });
    expect(s.current().stepTurnId).toBeUndefined();
  });

  it("checks the same step again when background work is held", async () => {
    await t.start();
    await t.tick();
    t.answer();
    t.checks.push({ kind: "later" }, passed);
    await t.tick();
    expect(t.current()).toMatchObject({ status: "running", stepTurnId: t.sent[0]?.turnId });
    await t.tick();
    expect(t.current()).toMatchObject({ status: "done", reason: "check_passed" });
    expect(t.sent).toHaveLength(1);
  });

  it("does not undo a pause pressed while the check was running", async () => {
    await t.start();
    await t.tick();
    t.answer();
    t.runCheck.mockImplementationOnce(async () => {
      await t.service.act({ sessionId: CHAT, action: "pause", goalId: t.current().goalId });
      return passed;
    });
    await t.tick();
    expect(t.current()).toMatchObject({ status: "paused", reason: "paused_by_you" });
  });

  it("stops a running check when the goal is ended", async () => {
    let signal: AbortSignal | undefined;
    const late = setup({
      runCheck: async (_run, given) => {
        signal = given;
        await late.service.act({ sessionId: CHAT, action: "end", goalId: late.current().goalId });
        return failed("x");
      },
    });
    await late.start();
    await late.tick();
    late.answer();
    await late.tick();
    expect(signal?.aborted).toBe(true);
    expect(late.current()).toMatchObject({ status: "ended" });
  });

  it("sends a step again after a restart, with the same turn and words", async () => {
    let fail = true;
    const sent: string[][] = [];
    const s = setup({
      sendStep: async (_run, turnId, content) => {
        sent.push([turnId, content]);
        if (fail) throw new ConflictError({ message: "busy" });
      },
    });
    await s.start();
    await s.tick();
    fail = false;
    await s.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(s.current()).toMatchObject({ status: "running", stepsUsed: 1 });
  });

  it("pauses when a step can't be sent", async () => {
    const s = setup({
      sendStep: async () => {
        throw new Error("No model is set up.");
      },
    });
    await s.start();
    await s.tick();
    expect(s.current()).toMatchObject({ status: "paused", reason: "step_failed", detail: "No model is set up." });
  });

  it("refuses chats that aren't the operator's own, and a command while shell commands are off", async () => {
    t.state.eligible = false;
    await expect(t.start()).rejects.toThrow(/chat you started/u);
    t.state.eligible = true;
    t.state.shell = false;
    await expect(t.start()).rejects.toThrow(/Shell commands in Chat/u);
    await expect(t.start({ checkCommand: undefined })).resolves.toMatchObject({ checksAvailable: false });
  });

  it("refuses a command policy would block or ask about", async () => {
    const s = setup({ inspectCheck: async () => "A Ward blocks this command." });
    await expect(s.start()).rejects.toThrow("A Ward blocks this command.");
    expect(s.repo.rows.size).toBe(0);
  });

  it("refuses an action meant for another goal", async () => {
    await t.start();
    await expect(t.service.act({ sessionId: CHAT, action: "end", goalId: "old" })).rejects.toThrow(ConflictError);
  });

  it("does nothing while unattended work is switched off", async () => {
    const s = setup({ readiness: async () => ({ savedTurns: true, checks: true, paused: true }) });
    await expect(s.start()).rejects.toThrow("Turn it on in Settings › Safety.");
  });

  it("pauses instead of sending when saved chat turns are switched off", async () => {
    const ready = { savedTurns: true, checks: true, paused: false };
    const s = setup({ readiness: async () => ({ ...ready }) });
    await s.start();
    ready.savedTurns = false;
    await s.tick();
    expect(s.sent).toHaveLength(0);
    expect(s.current()).toMatchObject({ status: "paused", reason: "step_failed", stepsUsed: 0 });
    expect(s.current().detail).toMatch(/saved chat turns/u);
  });

  it("keeps a step that was already sent when saved chat turns are switched off", async () => {
    const ready = { savedTurns: true, checks: true, paused: false };
    const s = setup({ readiness: async () => ({ ...ready }) });
    const { goalRun } = await s.start();
    await s.tick();
    ready.savedTurns = false;
    await s.tick();
    expect(s.current()).toMatchObject({ status: "paused", stepsUsed: 1, stepTurnId: s.sent[0]!.turnId });
    const goOn = () => s.service.act({ sessionId: CHAT, action: "continue", goalId: goalRun!.goalId });
    await expect(goOn()).rejects.toThrow(/saved chat turns/u);
    ready.savedTurns = true;
    await goOn();
    s.answer();
    s.checks.push(passed);
    await s.tick();
    expect(s.sent).toHaveLength(1);
    expect(s.current()).toMatchObject({ status: "done", reason: "check_passed" });
  });

  it("never tells callers who started it, how failures are matched or how many replies there were", async () => {
    const { goalRun } = await t.start();
    expect(goalRun).not.toHaveProperty("actorId");
    expect(goalRun).not.toHaveProperty("failureKey");
    for (const internal of ["stepTurnId", "stepsUsed", "stepsPerRun", "stepLimit"])
      expect(goalRun).not.toHaveProperty(internal);
  });
});
