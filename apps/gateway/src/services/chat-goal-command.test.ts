import { describe, expect, it, vi } from "vitest";
import type { ChatGoalCommandDependencies } from "./chat-goal-command.js";
import { handleGoalCommand } from "./chat-goal-command.js";
import { ChatLearnedMemoryService } from "./chat-learned-memory-service.js";

describe("handleGoalCommand", () => {
  it("reports stored goals and usage when no goal is stored", async () => {
    const deps = fakeDeps();

    await expect(handleGoalCommand(deps, "session-1", [])).resolves.toEqual({
      ok: true,
      message: expect.stringContaining("No session goals recorded."),
    });
    deps.listChatSessionLearnedMemory.mockReturnValueOnce({
      items: [
        goalMemory("item-1", "Goal: Finish coverage\nGOAL_OPTIONS: maxIterations=2; budgetUsd=1.5; surface=cowork"),
        { itemType: "note", status: "active" },
        goalMemory("item-2", "Goal: Old", "superseded"),
        goalMemory("item-3", "Goal: Dropped", "dropped"),
      ],
      conflicts: [],
    } as never);

    await expect(handleGoalCommand(deps, "session-1", ["status"])).resolves.toEqual({
      ok: true,
      message: expect.stringContaining("Goal: Finish coverage [active, 80%, item-1]"),
    });
  });

  it("pauses and clears stored goals with honest no-op messages", async () => {
    const deps = fakeDeps();
    deps.listChatSessionLearnedMemory.mockReturnValueOnce({
      items: [goalMemory("active", "Goal: active"), goalMemory("conflict", "Goal: conflict", "conflict")],
      conflicts: [],
    } as never);
    await expect(handleGoalCommand(deps, "session-1", ["pause"])).resolves.toEqual({
      ok: true,
      message: "Paused 2 session goal(s).",
    });

    deps.listChatSessionLearnedMemory.mockReturnValueOnce({
      items: [goalMemory("disabled", "Goal: disabled", "disabled")],
      conflicts: [],
    } as never);
    await expect(handleGoalCommand(deps, "session-1", ["pause"])).resolves.toEqual({
      ok: true,
      message: "No active session goals to pause.",
    });

    deps.listChatSessionLearnedMemory.mockReturnValueOnce({
      items: [goalMemory("active", "Goal: active"), goalMemory("disabled", "Goal: disabled", "disabled")],
      conflicts: [],
    } as never);
    await expect(handleGoalCommand(deps, "session-1", ["clear"])).resolves.toEqual({
      ok: true,
      message: "Cleared 1 session goal(s).",
    });
    expect(deps.updateChatSessionLearnedMemory).toHaveBeenCalledWith("session-1", "active", { status: "disabled" });
    expect(deps.updateChatSessionLearnedMemory).toHaveBeenCalledWith("session-1", "conflict", { status: "disabled" });
    expect(deps.updateChatSessionLearnedMemory).toHaveBeenCalledTimes(3);
  });

  it("resumes a paused goal without writing a new goal memory", async () => {
    const deps = fakeDeps();
    deps.listChatSessionLearnedMemory.mockReturnValueOnce({
      items: [
        goalMemory(
          "paused-1",
          "Goal: Finish release\nGOAL_OPTIONS: maxIterations=2; budgetUsd=1.5; surface=chat",
          "disabled",
        ),
      ],
      conflicts: [],
    } as never);
    deps.runChatDelegation.mockResolvedValueOnce({
      runId: "run-1",
      steps: [qaStep("GOAL_STATUS: pass\nGOAL_REASON: green")],
    } as never);

    const result = await handleGoalCommand(deps, "session-1", ["resume"]);

    expect(result.ok).toBe(true);
    expect(result.message).toContain("Goal hit: Finish release");
    expect(deps.updateChatSessionLearnedMemory).toHaveBeenCalledWith("session-1", "paused-1", { status: "active" });
    expect(deps.extractAndPersistLearnedMemory).not.toHaveBeenCalled();
    expect(deps.runChatDelegation).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ surfaceMode: "chat", roles: ["coder", "qa"], mode: "sequential" }),
      undefined,
      { abortSignal: expect.any(AbortSignal) },
    );
  });

  it.each([
    ["reaches its iteration limit", qaStep("GOAL_STATUS: fail\nGOAL_REASON: red"), "Iteration cap hit"],
    ["is blocked", { role: "qa", status: "failed", error: "tests failed", childSessionId: "child-9" }, "Blocked"],
  ])("lets /goal resume continue a goal that %s", async (_case, step, message) => {
    const { deps, items, outcome } = depsWithLearnedMemory(["Goal: Older goal"]);
    const args = "Finish the release. Keep the docs green. --max-iterations 1 --budget-usd 1.5 --surface chat".split(
      " ",
    );
    outcome.mockResolvedValue({ runId: "run-1", steps: [step] });

    for (const attempt of [args, ["resume"]]) {
      const stopped = await handleGoalCommand(deps, "session-1", attempt);
      expect(stopped.message).toContain(message);
      expect(stopped.message).toContain("/goal resume");
      expect(items.filter((item) => item.status === "disabled").map((item) => item.content)).toEqual([
        "Goal: Finish the release. Keep the docs green.\nGOAL_OPTIONS: maxIterations=1; budgetUsd=1.5; surface=chat",
      ]);
      expect(items.find((item) => item.content === "Goal: Older goal")?.status).toBe("active");
    }

    outcome.mockResolvedValue({
      runId: "run-2",
      steps: [qaStep("GOAL_STATUS: pass\nGOAL_REASON: green")],
    });
    const resumed = await handleGoalCommand(deps, "session-1", ["resume"]);
    expect(resumed.message).toContain("Goal hit: Finish the release. Keep the docs green.");
    expect(resumed.message).toContain("/ $1.50");
    expect((await handleGoalCommand(deps, "session-1", ["resume"])).message).toBe(
      "No paused session goal found to resume.",
    );
  });

  it("resumes the goal itself, not a line remembered from its instructions", async () => {
    const { deps, items, outcome } = depsWithLearnedMemory([]);
    outcome.mockResolvedValue({ runId: "run-1", steps: [qaStep("GOAL_STATUS: fail")] });
    await handleGoalCommand(deps, "session-1", ["Finish", "the", "release", "--max-iterations", "1"]);
    await handleGoalCommand(deps, "session-1", ["pause"]);
    expect(items.map((item) => item.content)).toContain("Implement the smallest safe change that advances the goal.");
    const resumed = await handleGoalCommand(deps, "session-1", ["resume"]);
    expect(resumed.message).toContain("Iteration cap hit: Finish the release");
  });

  it("does not resume a stopped goal that a later run finished", async () => {
    const { deps, outcome } = depsWithLearnedMemory([]);
    const args = ["Finish", "the", "release", "--max-iterations", "1"];
    outcome.mockResolvedValue({ runId: "run-1", steps: [qaStep("GOAL_STATUS: fail")] });
    await handleGoalCommand(deps, "session-1", args);
    outcome.mockResolvedValue({ runId: "run-2", steps: [qaStep("GOAL_STATUS: pass")] });
    expect((await handleGoalCommand(deps, "session-1", args)).message).toContain("Goal hit");
    expect((await handleGoalCommand(deps, "session-1", ["resume"])).message).toBe(
      "No paused session goal found to resume.",
    );
  });

  it("keeps the whole goal when it is paused or interrupted during a run", async () => {
    const { deps, items, outcome } = depsWithLearnedMemory([]);
    const whole =
      "Goal: Finish the release. Keep the docs green.\nGOAL_OPTIONS: maxIterations=1; budgetUsd=1.5; surface=code";
    outcome.mockImplementation(async () => {
      expect(items.filter((item) => item.status === "active").map((item) => item.content)).toContain(whole);
      await handleGoalCommand(deps, "session-1", ["pause"]);
      return { runId: "run-1", steps: [qaStep("GOAL_STATUS: fail")] };
    });
    const args = "Finish the release. Keep the docs green. --max-iterations 1 --budget-usd 1.5".split(" ");
    const stopped = await handleGoalCommand(deps, "session-1", args);
    expect(stopped.message).toContain("Iteration cap hit");
    expect(stopped.message).toContain("/goal resume");
    expect((await handleGoalCommand(deps, "session-1", ["resume"])).message).toContain(
      "Iteration cap hit: Finish the release. Keep the docs green.",
    );
  });

  it("runs a goal that holds a secret without saving the secret", async () => {
    const { deps, items, outcome } = depsWithLearnedMemory(["Goal: Finish the release."]);
    outcome.mockResolvedValue({ runId: "run-1", steps: [qaStep("GOAL_STATUS: fail")] });
    const secret = ["hunter2", "release", "2026"].join("-");
    const args = `Finish the release. Use password=${secret} --max-iterations 1`.split(" ");
    const stopped = await handleGoalCommand(deps, "session-1", args);
    expect(stopped.message).toContain("Iteration cap hit");
    expect(stopped.message).not.toContain("/goal resume");
    expect(JSON.stringify(items)).toContain("Finish the release.");
    expect(JSON.stringify(items)).not.toContain(secret);
  });

  it("still reports the run when the goal cannot be paused", async () => {
    const { deps, outcome } = depsWithLearnedMemory([]);
    outcome.mockResolvedValue({ runId: "run-1", steps: [qaStep("GOAL_STATUS: fail")] });
    const update = deps.updateChatSessionLearnedMemory;
    deps.updateChatSessionLearnedMemory = async (sessionId, itemId, input) => {
      if (input.status === "disabled") throw new Error("database is locked");
      return update(sessionId, itemId, input);
    };
    const stopped = await handleGoalCommand(deps, "session-1", ["Finish", "it", "--max-iterations", "1"]);
    expect(stopped.message).toContain("Iteration cap hit");
    expect(stopped.message).toContain("could not be paused");
    expect(stopped.message).not.toContain("/goal resume");
  });

  it("does not offer /goal resume for a goal that was not remembered", async () => {
    const { deps, outcome } = depsWithLearnedMemory([]);
    outcome.mockResolvedValue({ runId: "run-1", steps: [qaStep("GOAL_STATUS: fail")] });
    const stopped = await handleGoalCommand(deps, "session-1", ["Is", "it", "done?", "--max-iterations", "1"]);
    expect(stopped.message).toContain("Iteration cap hit");
    expect(stopped.message).not.toContain("/goal resume");
  });

  it("admits only one concurrent resume of the same paused goal", async () => {
    const deps = fakeDeps();
    deps.listChatSessionLearnedMemory.mockReturnValue({
      items: [goalMemory("paused-1", "Goal: Finish coverage", "disabled")],
      conflicts: [],
    } as never);
    deps.runChatDelegation.mockResolvedValue({
      runId: "run-1",
      steps: [qaStep("GOAL_STATUS: pass\nGOAL_REASON: green")],
    });

    const [first, second] = await Promise.all([
      handleGoalCommand(deps, "session-1", ["resume"]),
      handleGoalCommand(deps, "session-1", ["resume"]),
    ]);

    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, message: expect.stringContaining("already running") });
    const reopened = deps.updateChatSessionLearnedMemory.mock.calls.filter(
      ([, , input]) => JSON.stringify(input) === JSON.stringify({ status: "active" }),
    );
    expect(reopened).toHaveLength(1);
    expect(deps.runChatDelegation).toHaveBeenCalledTimes(1);
  });

  it("keeps the session claimed after the deadline until the delegation owner settles", async () => {
    vi.useFakeTimers();
    const deps = fakeDeps();
    const held = Promise.withResolvers<never>();
    const passed = { runId: "next-run", steps: [qaStep("GOAL_STATUS: pass")] };
    deps.runChatDelegation.mockReturnValueOnce(held.promise).mockResolvedValue(passed);
    try {
      const timed = handleGoalCommand(deps, "timeout-test", ["First objective"]);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      const timeout = await timed;
      expect(timeout.ok).toBe(false);

      await expect(handleGoalCommand(deps, "timeout-test", ["Second objective"])).resolves.toEqual({
        ok: false,
        message: expect.stringContaining("already running"),
      });
      expect(deps.runChatDelegation).toHaveBeenCalledTimes(1);
      expect(deps.runChatDelegation.mock.calls[0]?.[3]?.abortSignal?.aborted).toBe(true);
      expect(timeout.message).toContain("Cancellation requested");
      expect(timeout.message).not.toContain("not-started");

      held.reject(new Error("Delegation owner settled cancellation."));
      await vi.advanceTimersByTimeAsync(0);
      await expect(handleGoalCommand(deps, "timeout-test", ["Second objective"])).resolves.toMatchObject({ ok: true });
      expect(deps.runChatDelegation).toHaveBeenCalledTimes(2);
    } finally {
      held.reject(new Error("Test cleanup."));
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it("runs a goal loop until pass, budget, blocked, or iteration cap", async () => {
    const deps = fakeDeps();
    deps.getSession.mockReturnValue({ costUsdTotal: 0.25 });
    deps.runChatDelegation.mockResolvedValueOnce({
      runId: "run-pass",
      taskId: "task-1",
      steps: [qaStep("GOAL_STATUS: pass\nGOAL_REASON: done", "child-1")],
    } as never);

    await expect(
      handleGoalCommand(deps, "session-1", [
        "Ship",
        "it",
        "--max-iterations=2",
        "--budget-usd",
        "1",
        "--surface",
        "cowork",
      ]),
    ).resolves.toEqual(
      expect.objectContaining({
        ok: true,
        message: expect.stringContaining("Goal hit: Ship it"),
      }),
    );
    expect(deps.extractAndPersistLearnedMemory).toHaveBeenCalledWith(
      "session-1",
      "Goal: Ship it\nGOAL_OPTIONS: maxIterations=2; budgetUsd=1; surface=cowork",
      { role: "user", sourceRef: "chat-command:/goal" },
    );

    deps.runChatDelegation
      .mockResolvedValueOnce({
        runId: "run-fail-1",
        steps: [qaStep("GOAL_STATUS: fail\nGOAL_REASON: still red", "child-2")],
      } as never)
      .mockResolvedValueOnce({
        runId: "run-fail-2",
        steps: [qaStep("GOAL_STATUS: fail\nGOAL_REASON: still red", "child-3")],
      } as never);
    await expect(
      handleGoalCommand(deps, "session-1", ["Try", "--max-iterations", "2", "--budget", "10"]),
    ).resolves.toEqual(expect.objectContaining({ ok: false, message: expect.stringContaining("Iteration cap hit") }));

    deps.runChatDelegation.mockResolvedValueOnce({
      runId: "run-budget",
      steps: [qaStep("GOAL_STATUS: fail", "child-4")],
    } as never);
    deps.getSession.mockReturnValueOnce({ costUsdTotal: 10 });
    await expect(handleGoalCommand(deps, "session-1", ["Budget", "--budget-usd", "0.01"])).resolves.toEqual(
      expect.objectContaining({ ok: false, message: expect.stringContaining("Budget cap hit") }),
    );

    deps.runChatDelegation.mockResolvedValueOnce({
      runId: "run-blocked",
      steps: [{ role: "qa", status: "failed", error: "tests failed", childSessionId: "child-5" }],
    } as never);
    await expect(handleGoalCommand(deps, "session-1", ["Blocked"])).resolves.toEqual(
      expect.objectContaining({ ok: false, message: expect.stringContaining("Blocked: Blocked") }),
    );
  });

  it("handles invalid commands, missing paused goals, delegation errors, and unknown verifier output", async () => {
    const deps = fakeDeps();

    await expect(handleGoalCommand(deps, "session-1", ["pause", "extra"])).resolves.toEqual({
      ok: false,
      message: expect.stringContaining("Usage: /goal Complete"),
    });
    await expect(handleGoalCommand(deps, "session-1", ["resume"])).resolves.toEqual({
      ok: false,
      message: "No paused session goal found to resume.",
    });

    deps.runChatDelegation.mockRejectedValueOnce(new Error("provider down"));
    await expect(handleGoalCommand(deps, "session-1", ["Run"])).resolves.toEqual(
      expect.objectContaining({ ok: false, message: expect.stringContaining("provider down") }),
    );

    deps.runChatDelegation
      .mockResolvedValueOnce({ runId: "unknown-1", steps: [qaStep("no verdict")] } as never)
      .mockResolvedValueOnce({ runId: "unknown-2", steps: [qaStep("still no verdict")] } as never);
    await expect(
      handleGoalCommand(deps, "session-1", ["Unknown", "--max-iterations", "8", "--budget-usd", "8"]),
    ).resolves.toEqual(
      expect.objectContaining({ ok: false, message: expect.stringContaining("Verifier did not emit GOAL_STATUS.") }),
    );
  });

  it("does not accept a coder's pass marker when the current QA step has no verdict", async () => {
    const deps = fakeDeps();
    const coderOutput = "Implementation finished.\nGOAL_STATUS: pass";
    deps.runChatDelegation.mockResolvedValueOnce({
      runId: "run-without-qa-verdict",
      steps: [{ ...qaStep(coderOutput, "coder-child"), role: "coder" }, qaStep(undefined, "qa-child")],
      stitchedOutput: coderOutput,
    });

    const result = await handleGoalCommand(deps, "session-1", ["Verify release", "--max-iterations=1"]);

    expect(result.ok).toBe(false);
    expect(result.message).toContain("1: unknown");
  });

  it("reports a missing current QA result separately from the previous iteration's failure", async () => {
    const deps = fakeDeps();
    deps.runChatDelegation
      .mockResolvedValueOnce({ runId: "run-with-failure", steps: [qaStep("GOAL_STATUS: fail")] })
      .mockResolvedValueOnce({ runId: "run-without-output", steps: [qaStep(undefined)] });

    const result = await handleGoalCommand(deps, "session-1", ["Verify release", "--max-iterations=2"]);

    expect(result.ok).toBe(false);
    expect(result.message).toContain("1: fail");
    expect(result.message).toContain("2: unknown");
  });
});

function fakeDeps() {
  return {
    extractAndPersistLearnedMemory: vi.fn(),
    getSession: vi.fn(() => ({ costUsdTotal: 0 })),
    listChatSessionLearnedMemory: vi.fn(() => ({ items: [], conflicts: [] })),
    runChatDelegation: vi.fn(),
    updateChatSessionLearnedMemory: vi.fn((_, itemId: string, input: unknown) => ({ itemId, ...input })),
  } satisfies ChatGoalCommandDependencies;
}

/** The real learned-memory service over an in-memory table, fed by each run's objective as delegation does. */
function depsWithLearnedMemory(seed: string[]) {
  let clock = 0;
  const items = seed.map((content, index) => ({ ...goalMemory(`seed-${index}`, content), updatedAt: ++clock }));
  const change = (itemId: string, fields: object) => {
    const index = items.findIndex((item) => item.itemId === itemId);
    items[index] = { ...items[index]!, ...fields, updatedAt: ++clock };
  };
  const newestFirst = () => [...items].sort((left, right) => right.updatedAt - left.updatedAt);
  const service = new ChatLearnedMemoryService({
    storage: {
      sessions: { getBySessionId: async () => ({}) },
      learnedMemory: {
        listItemsBySession: async () => newestFirst(),
        listConflictsBySession: async () => [],
        findActiveByType: async (_session: string, itemType: string) =>
          newestFirst()
            .filter((item) => item.itemType === itemType && ["active", "conflict"].includes(item.status))
            .slice(0, 5),
        getItem: async (itemId: string) => {
          const item = items.find((candidate) => candidate.itemId === itemId);
          return item && { ...item, sessionId: "session-1" };
        },
        insertItem: async (input: { itemType: string; content: string; status: string }) => {
          const item = { ...goalMemory(`item-${items.length}`, input.content, input.status), itemType: input.itemType };
          items.push({ ...item, updatedAt: ++clock });
          return item;
        },
        updateItemFields: async (itemId: string, fields: object) => change(itemId, fields),
        updateItemConfidence: async (itemId: string, confidence: number) => change(itemId, { confidence }),
        appendSource: async () => undefined,
      },
    },
  } as never);
  const outcome = vi.fn();
  const deps = {
    ...fakeDeps(),
    extractAndPersistLearnedMemory: service.extractAndPersistLearnedMemory.bind(service),
    listChatSessionLearnedMemory: service.listChatSessionLearnedMemory.bind(service),
    updateChatSessionLearnedMemory: service.updateChatSessionLearnedMemory.bind(service),
    runChatDelegation: async (sessionId: string, input: { objective: string }) => {
      await service.extractAndPersistLearnedMemory(sessionId, input.objective, { role: "user", sourceRef: "run" });
      return outcome();
    },
  } satisfies ChatGoalCommandDependencies;
  return { deps, items, outcome };
}

function goalMemory(itemId: string, content: string, status = "active") {
  return {
    itemId,
    itemType: "goal",
    status,
    content,
    confidence: 0.8,
  };
}

function qaStep(output?: string, childSessionId = "child-1") {
  return {
    role: "qa",
    status: "completed",
    output,
    childSessionId,
  };
}
