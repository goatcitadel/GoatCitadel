import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CronJobRecord, CronReviewItem, DurableRunStatus } from "@goatcitadel/contracts";
import { Storage, createSqliteAsyncStorage } from "@goatcitadel/storage";
import { createCronRoutePort } from "../cron-route-service.js";
import { buildCronChatAdmissionIdentity } from "../scheduled-chat-authority.js";
import { CronAutomationService, type CronAutomationServiceDeps } from "./cron-automation-service.js";
import { createTestCronSpecOwner } from "./cron-spec-owner.test-utils.js";

const OWNER = "auth:owner";

let root: string;
let storage: Storage;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-cron-review-"));
  storage = new Storage({
    dbPath: path.join(root, "gateway.db"),
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
  });
}, 120_000);
// All tests share one storage: trouble that one of them makes must not reach the next.
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  storage.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** One Gateway process. Another one on the same storage is what a restart looks like. */
function startGateway(handlers: Partial<CronAutomationServiceDeps["runHandlers"]> = {}, reviewQueue = true) {
  const publishRealtime = vi.fn(async () => undefined);
  const service = new CronAutomationService({
    storage: createSqliteAsyncStorage(storage),
    specOwner: createTestCronSpecOwner(storage.cronJobs),
    publishRealtime,
    requireFeatureEnabled: async () => {},
    isFeatureEnabled: async (flag) => reviewQueue && flag === "cronReviewQueueV1Enabled",
    runHandlers: {
      task: async () => ({ taskId: "task" }),
      improvement: async () => {},
      backup: async () => {},
      memoryFlush: async () => {},
      memoryConsolidation: async () => {},
      costReport: async () => {},
      updateReview: async () => {},
      curator: async () => {},
      watchdog: async () => ({ status: "ok", checkId: "runtime_health", summary: "healthy" }),
      noAgent: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      agentTurn: async ({ cronRun }) => {
        const identity = buildCronChatAdmissionIdentity(cronRun);
        storage.durableRuns.createRun({
          runId: identity.durableRunId,
          workflowKey: "chat.turn.execute",
          status: "queued",
          payload: { cronAdmission: identity },
          metadata: {
            cronRunId: cronRun.runId,
            cronJobId: cronRun.jobId,
            cronExecutionGeneration: cronRun.executionGeneration,
            cronAdmission: identity,
            autonomous: { profilePosture: "scheduled_restricted" },
          },
        });
        return {
          mode: "agent_turn",
          durableRunId: identity.durableRunId,
          sessionId: `session-${cronRun.jobId}`,
          turnId: identity.turnId,
          userMessageId: identity.userMessageId,
          assistantMessageId: identity.assistantMessageId,
        };
      },
      ...handlers,
    },
  });
  const itemsOf = async (jobId: string) => (await service.reviews.list(1_000)).filter((item) => item.jobId === jobId);
  const theItemOf = async (jobId: string): Promise<CronReviewItem> => {
    const items = await itemsOf(jobId);
    expect(items).toHaveLength(1);
    return items[0]!;
  };
  return { service, publishRealtime, itemsOf, theItemOf };
}

let seeded = 0;
function seedSchedule(action: CronJobRecord["action"], extra: Partial<CronJobRecord> = {}): string {
  seeded += 1;
  const jobId = `schedule-${seeded}`;
  storage.cronJobs.createSpec({
    jobId,
    name: jobId,
    action,
    schedule: "0 12 * * * UTC",
    enabled: true,
    ...(action === "agent_turn" ? { actionConfig: { agentTurn: { prompt: "Write the digest" } } } : {}),
    ...(action === "watchdog" ? { actionConfig: { watchdog: { checkId: "runtime_health" } } } : {}),
    ...extra,
  });
  return jobId;
}

/** A schedule whose last run failed, with the item that failure left behind. */
async function failedSchedule(extra: Partial<CronJobRecord> = {}) {
  const jobId = seedSchedule("task", extra);
  const task = vi.fn<CronAutomationServiceDeps["runHandlers"]["task"]>(async () => ({ taskId: "task" }));
  task.mockRejectedValueOnce(new Error("The inbox was unavailable."));
  const gateway = startGateway({ task });
  await expect(gateway.service.runCronJobNow(jobId)).rejects.toThrow("The inbox was unavailable.");
  return { ...gateway, jobId, task, item: await gateway.theItemOf(jobId) };
}

/** Failed runs that never reached the queue. */
async function failuresNobodySaw(count: number) {
  const jobId = seedSchedule("task");
  const { service } = startGateway(
    {
      task: async () => {
        throw new Error("No inbox.");
      },
    },
    false,
  );
  for (let run = 0; run < count; run += 1) {
    await expect(service.runCronJobNow(jobId, { force: true })).rejects.toThrow("No inbox.");
  }
  const runs = storage.cronRuns.listByJob(jobId);
  expect(runs.map((run) => run.status)).toEqual(Array.from({ length: count }, () => "failed"));
  return { jobId, runs };
}

/** Starts a run and abandons it halfway, as a stopped process does. Answers the run's id. */
async function cutOffRun(jobId: string, start: (service: CronAutomationService) => Promise<unknown>): Promise<string> {
  const { service } = startGateway({ task: () => new Promise(() => {}) });
  const before = storage.cronJobs.get(jobId)?.activeRunId;
  void start(service);
  await vi.waitFor(() => {
    const active = storage.cronJobs.get(jobId)?.activeRunId;
    expect(active).toBeDefined();
    expect(active).not.toBe(before);
    expect(storage.cronRuns.get(active!)?.status).toBe("running");
  });
  return storage.cronJobs.get(jobId)!.activeRunId!;
}

function setChild(cronRunId: string, status: DurableRunStatus, lastError?: string): void {
  const current = storage.durableRuns.getRun(storage.cronRuns.get(cronRunId)!.childDurableRunId!);
  storage.durableRuns.updateRun({
    runId: current.runId,
    status,
    metadata: {
      ...current.metadata,
      ...(status === "completed"
        ? { autonomousChatPostCommit: { delivery: { status: "skipped", reason: "no destination" } } }
        : {}),
    },
    ...(lastError ? { lastError } : {}),
    ...(status === "completed" || status === "failed" ? { finishedAt: new Date().toISOString() } : {}),
    expectedVersion: current.version,
  });
}

describe("retrying a review item", () => {
  it("runs the schedule again and resolves the item once that run is saved as completed", async () => {
    const { service, publishRealtime, theItemOf, jobId, task, item } = await failedSchedule();
    expect(item).toMatchObject({
      severity: "medium",
      status: "open",
      summary: { trigger: "run_failed", message: "The inbox was unavailable." },
    });
    // The person asked for it, so the pause the scheduler takes after a failure doesn't count.
    expect(Date.parse(storage.cronJobs.get(jobId)!.backoffUntil!)).toBeGreaterThan(Date.now());

    const retried = await service.reviews.retry(item.itemId, OWNER);

    expect(task).toHaveBeenCalledTimes(2);
    expect(retried.runId).not.toBe(item.runId);
    expect(storage.cronRuns.get(retried.runId)).toMatchObject({ jobId, status: "completed", trigger: "manual" });
    expect(retried).toMatchObject({
      itemId: item.itemId,
      status: "resolved",
      summary: item.summary,
      resolvedAt: expect.any(String),
      lastRetry: {
        runId: retried.runId,
        previousRunId: item.runId,
        startedBy: OWNER,
        settledAt: expect.any(String),
        outcome: "completed",
      },
    });
    // One row: the retry's run is the item's own, not another finished run.
    expect(await theItemOf(jobId)).toEqual(retried);
    expect(await service.reviews.getRunDiff(retried.runId)).toMatchObject({ previousRunId: item.runId });
    expect(
      publishRealtime.mock.calls.map((call: unknown[]) => (call[2] as { type?: string } | undefined)?.type),
    ).toEqual(expect.arrayContaining(["cron_review_item_retried", "cron_review_item_settled"]));
    await expect(service.reviews.retry(item.itemId, OWNER)).rejects.toThrow("already settled");
  });

  it("leaves the item open with the new error when the run fails again", async () => {
    const { service, theItemOf, jobId, task, item } = await failedSchedule();
    task.mockRejectedValueOnce(new Error("The disk is full."));

    const retried = await service.reviews.retry(item.itemId, OWNER);

    expect(retried).toMatchObject({
      status: "open",
      summary: { message: "The inbox was unavailable." },
      lastRetry: { previousRunId: item.runId, outcome: "failed", message: "The disk is full." },
    });
    expect(retried.resolvedAt).toBeUndefined();
    expect(storage.cronRuns.get(retried.runId)).toMatchObject({ status: "failed" });
    expect(await theItemOf(jobId)).toEqual(retried);
    expect((await service.reviews.retry(item.itemId, OWNER)).status).toBe("resolved");
  });

  it("does not count a run that did no work, or only part of it, as success", async () => {
    const jobId = seedSchedule("backup");
    const backup = vi
      .fn<CronAutomationServiceDeps["runHandlers"]["backup"]>()
      .mockRejectedValueOnce(new Error("No space"))
      .mockResolvedValueOnce({ status: "skipped", reason: "job_disabled" })
      .mockResolvedValueOnce({ status: "completed", partial: { reason: "time_limit" } });
    const { service, theItemOf } = startGateway({ backup });
    await expect(service.runCronJobNow(jobId)).rejects.toThrow("No space");
    const { itemId } = await theItemOf(jobId);

    expect(await service.reviews.retry(itemId)).toMatchObject({
      status: "open",
      lastRetry: { outcome: "skipped", message: "job_disabled" },
    });
    expect(await service.reviews.retry(itemId)).toMatchObject({
      status: "open",
      lastRetry: { outcome: "partial", message: "time_limit" },
    });
  });

  it("starts one run when the same item, or two items of one schedule, are retried at once", async () => {
    const { service, itemsOf, jobId, task, item } = await failedSchedule();
    storage.cronReviews.add({ ...item, itemId: `${item.itemId}-other`, diff: { type: "watchdog" } });
    let finish!: () => void;
    task.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      return { taskId: "task" };
    });

    const attempts = Promise.allSettled([
      service.reviews.retry(item.itemId),
      service.reviews.retry(item.itemId),
      service.reviews.retry(`${item.itemId}-other`),
    ]);
    await vi.waitFor(() => expect(finish).toBeDefined());
    // While it runs, the item says so, nothing puts it back, and it can't be retried or dismissed.
    await service.runDueTaskCronJobs();
    expect((await itemsOf(jobId)).map((row) => row.status).sort()).toEqual(["open", "retrying"]);
    await expect(service.reviews.retry(item.itemId)).rejects.toThrow("is already running");
    await expect(service.reviews.dismiss(item.itemId)).rejects.toThrow("is already running");
    finish();
    const settled = await attempts;

    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((result) => result.status === "rejected")).toEqual(
      Array.from({ length: 2 }, () =>
        expect.objectContaining({
          reason: expect.objectContaining({
            code: "STATE_CONFLICT",
            message: expect.stringMatching(/already (running|has a run under way)/u),
          }),
        }),
      ),
    );
    expect(task).toHaveBeenCalledTimes(2);
    expect(storage.cronRuns.listByJob(jobId)).toHaveLength(2);
    expect((await itemsOf(jobId)).map((row) => row.status).sort()).toEqual(["open", "resolved"]);
  });

  it.each([
    [
      "deleted",
      (jobId: string) => storage.cronJobs.delete(jobId),
      "This schedule was deleted, so it can't run again. Dismiss this item instead.",
    ],
    [
      "paused",
      (jobId: string) => storage.cronJobs.updateSpecWithRevision(jobId, { enabled: false }, 1),
      "This schedule is paused. Resume it, then retry.",
    ],
    [
      "ended",
      (jobId: string) => storage.cronJobs.updateSpecWithRevision(jobId, { endAt: "2026-01-01T00:00:00.000Z" }, 1),
      "This schedule has ended. Give it a later end date, then retry.",
    ],
    [
      "busy with another run",
      (jobId: string) => cutOffRun(jobId, (service) => service.runCronJobNow(jobId, { force: true })),
      "This schedule already has a run under way. Retry when that one has ended.",
    ],
  ])("changes nothing and says why when the schedule is %s", async (_state, change, reason) => {
    const { service, theItemOf, jobId, task, item } = await failedSchedule();
    expect(item.retryBlocked).toBeUndefined();
    await change(jobId);

    // The list says it up front, in the words a retry is refused with.
    expect(await theItemOf(jobId)).toEqual({ ...item, retryBlocked: reason });
    await expect(service.reviews.retry(item.itemId)).rejects.toThrow(reason);
    expect(await theItemOf(jobId)).toEqual({ ...item, retryBlocked: reason });
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("does not offer a retry that could not repeat the run: one-time and event schedules", async () => {
    const { theItemOf } = startGateway();
    const once = seedSchedule("agent_turn", {
      actionConfig: { agentTurn: { prompt: "Once", oneShot: { at: "2026-12-01T08:00:00.000Z", timezone: "UTC" } } },
    });
    const onEvent = seedSchedule("agent_turn", {
      actionConfig: {
        agentTurn: {
          prompt: "On event",
          eventWake: { eventType: "subagent.end", workspaceId: "default", hookId: "hook", timezone: "UTC" } as never,
        },
      },
    });
    for (const jobId of [once, onEvent]) {
      const now = new Date().toISOString();
      storage.cronReviews.add({
        itemId: `item-${jobId}`,
        jobId,
        runId: "run",
        severity: "medium",
        status: "open",
        summary: {},
        createdAt: now,
        updatedAt: now,
      });
    }
    expect((await theItemOf(once)).retryBlocked).toBe(
      "This schedule runs only once. Create a new one to run it again.",
    );
    expect((await theItemOf(onEvent)).retryBlocked).toBe(
      "This schedule runs when its event arrives, and a retry can't bring that event back. Dismiss this item instead.",
    );
  });

  it("puts the item back when the run is refused before it starts", async () => {
    const { service, theItemOf, jobId, item } = await failedSchedule();
    const refused = vi.spyOn(storage.cronRuns, "beginAdmission").mockImplementationOnce(() => {
      throw new Error("The Gateway is shutting down.");
    });
    const refusal: unknown = await service.reviews.retry(item.itemId).catch((error: unknown) => error);
    refused.mockRestore();
    expect(refusal).toMatchObject({ message: "The Gateway is shutting down." });
    // Nothing ran, so the same request may be sent again.
    expect(refusal).not.toHaveProperty("mutationCommitted");
    expect(await theItemOf(jobId)).toEqual(item);
    await expect(service.reviews.retry("missing")).rejects.toThrow("Cron review item not found: missing");
  });

  it("puts the item back when the schedule can't be taken off hold", async () => {
    const jobId = seedSchedule("task");
    await cutOffRun(jobId, (service) => service.runCronJobNow(jobId));
    const { service, theItemOf } = startGateway();
    await service.recoverPendingAgentTurnCronRuns();
    const item = await theItemOf(jobId);
    const stuck = vi.spyOn(storage.cronRuns, "recordReconciliation").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await expect(service.reviews.retry(item.itemId)).rejects.toThrow("database is locked");
    stuck.mockRestore();
    expect(await theItemOf(jobId)).toEqual(item);
  });

  it.each(["cronRuns", "cronReviews"] as const)(
    "says that the schedule did run when what came of it can't be read (%s)",
    async (repository) => {
      const { service, theItemOf, jobId, task, item } = await failedSchedule();
      const run = service.runCronJobNow.bind(service);
      vi.spyOn(service, "runCronJobNow").mockImplementationOnce(async (...input) => {
        const result = await run(...input);
        vi.spyOn(storage[repository], "get").mockImplementationOnce(() => {
          throw new Error("database is locked");
        });
        return result;
      });
      await expect(service.reviews.retry(item.itemId)).rejects.toMatchObject({
        httpStatus: 503,
        mutationCommitted: true,
        details: { mutationCommitted: true },
        message: "The retry was started, but its result couldn't be read. Check this item before you retry it again.",
      });
      expect(await theItemOf(jobId)).toMatchObject({ status: "resolved", lastRetry: { outcome: "completed" } });
      expect(task).toHaveBeenCalledTimes(2);
    },
  );

  it("does what was asked when nobody can be told about it", async () => {
    const { service, publishRealtime, item } = await failedSchedule();
    const other = await failedSchedule();
    for (const gateway of [{ publishRealtime }, other]) {
      gateway.publishRealtime.mockImplementation(async (...event: unknown[]) => {
        if ((event[2] as { type: string }).type.startsWith("cron_review_item_")) throw new Error("No listeners.");
        return undefined;
      });
    }
    expect((await service.reviews.retry(item.itemId)).status).toBe("resolved");
    expect((await other.service.reviews.dismiss(other.item.itemId)).status).toBe("ignored");
  });

  it("says that the schedule's Citadel is gone, not that the person lacks permission", async () => {
    const { service, theItemOf, jobId, item } = await failedSchedule();
    storage.cronJobs.updateSpecWithRevision(jobId, { citadelId: "gone" }, 1);
    await expect(service.reviews.retry(item.itemId)).rejects.toMatchObject({
      code: "STATE_CONFLICT",
      message:
        "This schedule belongs to a Citadel, workspace or Chat that is no longer active, so it can't run again. Dismiss this item instead.",
    });
    expect(await theItemOf(jobId)).toEqual(item);
  });
});

describe("retrying an agent's schedule", () => {
  async function failedAgentSchedule() {
    const jobId = seedSchedule("agent_turn");
    const gateway = startGateway();
    const first = await gateway.service.runCronJobNow(jobId);
    setChild(first.runId, "failed", "The provider was down.");
    await gateway.service.runDueTaskCronJobs();
    return { ...gateway, jobId, item: await gateway.theItemOf(jobId) };
  }

  it("keeps the item in retry while its run waits for an approval, and resolves it when that run completes", async () => {
    const { service, theItemOf, jobId, item } = await failedAgentSchedule();
    expect(item).toMatchObject({
      status: "open",
      summary: { trigger: "run_failed", message: "The provider was down." },
    });

    const started = await service.reviews.retry(item.itemId, OWNER);
    const { childDurableRunId } = storage.cronRuns.get(started.runId)!;
    expect(started).toMatchObject({ status: "retrying", lastRetry: { childDurableRunId } });
    expect(started.lastRetry?.waiting).toBeUndefined();

    setChild(started.runId, "waiting");
    await service.runDueTaskCronJobs();
    expect(await theItemOf(jobId)).toMatchObject({
      status: "retrying",
      runId: started.runId,
      lastRetry: { childDurableRunId, waiting: true },
    });

    // A restart picks the same run up: no second one, and the item still follows it.
    const { service: restarted } = startGateway();
    await restarted.recoverPendingAgentTurnCronRuns();
    expect((await theItemOf(jobId)).status).toBe("retrying");
    setChild(started.runId, "completed");
    await restarted.runDueTaskCronJobs();
    expect(await theItemOf(jobId)).toMatchObject({ status: "resolved", lastRetry: { outcome: "completed" } });
    expect(storage.cronRuns.listByJob(jobId)).toHaveLength(2);
  });

  it.each([
    ["failed", "failed", "The tool was refused."],
    ["cancelled", "cancelled", "Stopped by the owner."],
  ] as const)("reopens the item when that run is %s", async (childStatus, outcome, message) => {
    const { service, theItemOf, jobId, item } = await failedAgentSchedule();
    const started = await service.reviews.retry(item.itemId);
    setChild(started.runId, childStatus, message);
    await service.runDueTaskCronJobs();
    expect(await theItemOf(jobId)).toMatchObject({
      status: "open",
      runId: started.runId,
      lastRetry: { outcome, message },
    });
  });

  it("reopens the item with the reason when the turn is refused, until that run does get its turn", async () => {
    const { theItemOf, jobId, item } = await failedAgentSchedule();
    const { service } = startGateway({
      agentTurn: async () => {
        throw new Error("Scheduled Chat execution is disabled.");
      },
    });
    const refused = await service.reviews.retry(item.itemId);
    expect(refused).toMatchObject({
      status: "open",
      lastRetry: { outcome: "failed", message: "Scheduled Chat execution is disabled." },
      retryBlocked: expect.stringContaining("already has a run under way"),
    });

    // The scheduler tries an admitted run again after a restart.
    const { service: restarted } = startGateway();
    await restarted.recoverPendingAgentTurnCronRuns();
    expect(await theItemOf(jobId)).toMatchObject({ status: "open", runId: refused.runId });
    setChild(refused.runId, "completed");
    await restarted.runDueTaskCronJobs();
    const resolved = await theItemOf(jobId);
    expect(resolved).toMatchObject({ status: "resolved", lastRetry: { outcome: "completed" } });
    expect(resolved.lastRetry?.message).toBeUndefined();
  });

  it("does not stay in retry when the schedule is deleted under it", async () => {
    const { service, theItemOf, jobId, item } = await failedAgentSchedule();
    await service.reviews.retry(item.itemId);
    storage.cronJobs.delete(jobId);
    await service.runDueTaskCronJobs();
    expect(await theItemOf(jobId)).toMatchObject({
      status: "open",
      lastRetry: { outcome: "unconfirmed" },
      retryBlocked: expect.stringContaining("was deleted"),
    });
  });
});

describe("a Gateway that stops during a retry", () => {
  it("reopens an item whose run never started, also one an older version left in retry", async () => {
    const { theItemOf, jobId, item } = await failedSchedule();
    // Claimed, then the process ended. Older versions left every retry like this, with only the link row.
    storage.cronReviews.replace(item, { ...item, status: "retrying", runId: "never-ran" }, { retryOf: item.runId });

    const { service } = startGateway();
    await service.recoverPendingAgentTurnCronRuns();

    const reopened = await theItemOf(jobId);
    expect(reopened).toMatchObject({
      status: "open",
      runId: item.runId,
      lastRetry: { runId: "never-ran", previousRunId: item.runId, outcome: "not_started" },
    });
    expect((await service.reviews.retry(item.itemId)).status).toBe("resolved");
  });

  it("reopens an item whose run was cut off, and lets the next retry replace that run", async () => {
    const { theItemOf, jobId, item } = await failedSchedule();
    const heldRunId = await cutOffRun(jobId, (service) => service.reviews.retry(item.itemId));

    const { service } = startGateway();
    await service.recoverPendingAgentTurnCronRuns();
    expect(await theItemOf(jobId)).toMatchObject({
      status: "open",
      runId: heldRunId,
      lastRetry: { outcome: "unconfirmed" },
      holdsSchedule: true,
    });

    expect(await service.reviews.retry(item.itemId, OWNER)).toMatchObject({
      status: "resolved",
      lastRetry: { previousRunId: heldRunId, outcome: "completed" },
    });
    expect(storage.cronRuns.get(heldRunId)).toMatchObject({ status: "failed", reconciledBy: OWNER });
  });

  it("follows a run to its end that another Gateway had given up on before it began", async () => {
    const { service, theItemOf, jobId, item } = await failedSchedule();
    const other = startGateway();
    const begin = storage.cronRuns.beginAdmission.bind(storage.cronRuns);
    const states: string[] = [];
    const admission = vi.spyOn(storage.cronRuns, "beginAdmission").mockImplementationOnce((async (
      ...input: Parameters<typeof begin>
    ) => {
      // The first Gateway's storage is busy with this very call.
      await other.service.reviews.catchUp();
      const { status, lastRetry } = await other.theItemOf(jobId);
      states.push(`${status} ${lastRetry?.outcome}`);
      return begin(...input);
    }) as never);
    const retried = await service.reviews.retry(item.itemId, OWNER);
    admission.mockRestore();

    expect(states).toEqual(["open not_started"]);
    expect(retried).toMatchObject({
      status: "resolved",
      runId: retried.lastRetry?.runId,
      lastRetry: { previousRunId: item.runId, startedBy: OWNER, outcome: "completed" },
    });
    expect(retried.runId).not.toBe(item.runId);
    expect(await theItemOf(jobId)).toEqual(retried);
    expect(await service.reviews.getRunDiff(retried.runId)).toMatchObject({ previousRunId: item.runId });
  });

  it("settles an item whose run ended just before the process did", async () => {
    const { service, theItemOf, jobId, item } = await failedSchedule();
    const lost = vi.spyOn(storage.cronReviews, "listUnsettled").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    expect((await service.reviews.retry(item.itemId)).status).toBe("retrying");
    lost.mockRestore();

    await service.runDueTaskCronJobs();
    expect(await theItemOf(jobId)).toMatchObject({ status: "resolved", lastRetry: { outcome: "completed" } });
  });
});

describe("dismissing a review item", () => {
  it("records who and when, keeps the item, and answers a repeat the same way", async () => {
    const { service, publishRealtime, theItemOf, jobId, item } = await failedSchedule();
    const dismissed = await service.reviews.dismiss(item.itemId, OWNER);
    expect(dismissed).toMatchObject({
      itemId: item.itemId,
      runId: item.runId,
      status: "ignored",
      summary: item.summary,
      dismissedAt: expect.any(String),
      dismissedBy: OWNER,
    });
    expect(publishRealtime).toHaveBeenCalledWith(
      "system",
      "cron",
      expect.objectContaining({ type: "cron_review_item_dismissed", itemId: item.itemId, jobId }),
    );
    expect(await service.reviews.dismiss(item.itemId, "auth:someone-else")).toEqual(dismissed);
    expect(await theItemOf(jobId)).toEqual(dismissed);
    await expect(service.reviews.retry(item.itemId)).rejects.toThrow("already settled");
    await expect(service.reviews.dismiss("missing")).rejects.toThrow("Cron review item not found: missing");
  });

  it("refuses an item that a run already resolved", async () => {
    const { service, item } = await failedSchedule();
    await service.reviews.retry(item.itemId);
    await expect(service.reviews.dismiss(item.itemId)).rejects.toThrow("already settled");
  });

  it("lets a schedule run again that a cut-off run was holding", async () => {
    const jobId = seedSchedule("task");
    const heldRunId = await cutOffRun(jobId, (service) => service.runCronJobNow(jobId));
    const task = vi.fn(async () => ({ taskId: "task" }));
    const { service, theItemOf } = startGateway({ task });
    await service.recoverPendingAgentTurnCronRuns();
    const item = await theItemOf(jobId);
    expect(item).toMatchObject({ severity: "high", summary: { trigger: "run_unconfirmed" }, holdsSchedule: true });
    // On hold: a run only answers with the one nobody can confirm.
    expect(await service.runCronJobNow(jobId)).toMatchObject({ runId: heldRunId, status: "pending" });
    expect(task).not.toHaveBeenCalled();

    const dismissed = await service.reviews.dismiss(item.itemId, OWNER);
    expect(dismissed.holdsSchedule).toBeUndefined();
    expect(storage.cronRuns.get(heldRunId)).toMatchObject({ status: "failed", reconciledBy: OWNER });
    expect(await service.runCronJobNow(jobId)).toMatchObject({ status: "ok" });
    expect(task).toHaveBeenCalledTimes(1);
  });
});

it("answers the routes, which say who asked", async () => {
  const { service, jobId, item } = await failedSchedule();
  const port = createCronRoutePort(service);

  const retried = await port.retryCronReviewQueueItem(item.itemId, OWNER);
  expect(retried).toMatchObject({ status: "resolved", lastRetry: { startedBy: OWNER } });
  expect(await port.getCronRunDiff(retried.runId)).toMatchObject({ previousRunId: item.runId });
  expect(await port.listCronReviewQueue(1_000)).toEqual(expect.arrayContaining([retried]));
  expect(await port.listCronReviewQueue(1)).toHaveLength(1);

  const other = await failedSchedule();
  expect(other.jobId).not.toBe(jobId);
  expect(await port.dismissCronReviewQueueItem(other.item.itemId, OWNER)).toMatchObject({
    status: "ignored",
    dismissedBy: OWNER,
  });
});

describe("what runs leave in the queue", () => {
  it("keeps one open item for a schedule that keeps failing, with its latest run", async () => {
    const { service, theItemOf, jobId, task, item } = await failedSchedule();
    task.mockRejectedValueOnce(new Error("Still unavailable."));
    await expect(service.runCronJobNow(jobId, { force: true })).rejects.toThrow("Still unavailable.");
    const latest = await theItemOf(jobId);
    expect(latest).toMatchObject({
      itemId: item.itemId,
      createdAt: item.createdAt,
      status: "open",
      runId: storage.cronJobs.get(jobId)!.lastRunId,
      summary: { message: "Still unavailable." },
    });
    expect(latest.runId).not.toBe(item.runId);
  });

  it("keeps one item when two of a schedule's runs fail at once", async () => {
    const { jobId, runs } = await failuresNobodySaw(2);
    const { service, theItemOf } = startGateway();
    await Promise.all(runs.map((run) => service.reviews.runEnded(run)));
    expect((await theItemOf(jobId)).summary).toMatchObject({ trigger: "run_failed", message: "No inbox." });
  });

  it("adds a failure it couldn't save, as soon as it can", async () => {
    const jobId = seedSchedule("task");
    const { service, itemsOf, theItemOf } = startGateway({
      task: async () => {
        throw new Error("No inbox.");
      },
    });
    const locked = vi.spyOn(storage.cronReviews, "listUnsettled").mockImplementation(() => {
      throw new Error("database is locked");
    });
    await expect(service.runCronJobNow(jobId)).rejects.toThrow("No inbox.");
    await service.runDueTaskCronJobs();
    locked.mockRestore();
    expect(await itemsOf(jobId)).toEqual([]);

    await service.runDueTaskCronJobs();
    const added = await theItemOf(jobId);
    expect(added).toMatchObject({ status: "open", runId: storage.cronJobs.get(jobId)!.lastRunId });
    await service.runDueTaskCronJobs();
    expect(await theItemOf(jobId)).toEqual(added);
  });

  it("adds a failure after a restart when the process stopped before it was saved, and only once", async () => {
    const { jobId, runs } = await failuresNobodySaw(1);
    const paused = await failuresNobodySaw(1);
    storage.cronJobs.updateSpecWithRevision(paused.jobId, { enabled: false }, 1);
    const restart = async () => {
      const gateway = startGateway();
      await gateway.service.recoverPendingAgentTurnCronRuns();
      return gateway;
    };
    const { theItemOf, itemsOf } = await restart();
    const item = await theItemOf(jobId);
    expect(item).toMatchObject({ status: "open", runId: runs[0]!.runId, summary: { message: "No inbox." } });
    // Whoever pauses a schedule knows about it.
    expect(await itemsOf(paused.jobId)).toEqual([]);

    // Neither a person's answer nor a retry under way makes it a new failure.
    const { service } = await restart();
    await cutOffRun(jobId, (gateway) => gateway.reviews.retry(item.itemId));
    await service.runDueTaskCronJobs();
    expect(await theItemOf(jobId)).toMatchObject({ itemId: item.itemId, lastRetry: { previousRunId: item.runId } });
    await service.recoverPendingAgentTurnCronRuns();
    expect((await service.reviews.dismiss(item.itemId)).status).toBe("ignored");
    await restart();
    expect(await theItemOf(jobId)).toMatchObject({ itemId: item.itemId, status: "ignored" });
  });

  it("announces a finding once it is saved, so a page that reads the queue then shows it", async () => {
    const jobId = seedSchedule("task");
    const { service, publishRealtime } = startGateway({
      task: async () => {
        throw new Error("No inbox.");
      },
    });
    const saved: unknown[] = [];
    publishRealtime.mockImplementation(async (...event: unknown[]) => {
      const { type, itemId } = event[2] as { type: string; itemId?: string };
      if (type === "cron_review_item_opened") saved.push(storage.cronReviews.get(itemId!)?.runId);
      return undefined;
    });
    const failed: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(service.runCronJobNow(jobId, { force: true })).rejects.toThrow("No inbox.");
      failed.push(storage.cronJobs.get(jobId)!.lastRunId);
    }
    // The second failure refreshes the item the first one opened.
    expect(saved).toEqual(failed);
  });

  it("adds a finished row for an ordinary run, after that run is saved", async () => {
    const jobId = seedSchedule("task");
    const { service, theItemOf } = startGateway();
    const run = await service.runCronJobNow(jobId);
    expect(await theItemOf(jobId)).toMatchObject({
      runId: run.runId,
      severity: "low",
      status: "resolved",
      summary: { trigger: "manual_run", taskId: "task" },
      diff: { type: "manual_run", changed: false },
    });
  });

  it("never calls a run that ended badly resolved", async () => {
    const { service, itemsOf } = startGateway();
    const statuses: Record<string, string[]> = {};
    for (const status of ["failed", "dead_lettered", "cancelled"] as const) {
      const jobId = seedSchedule("agent_turn");
      const run = await service.runCronJobNow(jobId);
      setChild(run.runId, status, "It ended badly.");
      await service.runDueTaskCronJobs();
      statuses[status] = (await itemsOf(jobId)).map((item) => `${item.status} ${String(item.summary.trigger)}`);
    }
    // Somebody stopped the cancelled one on purpose: there is nothing to follow up.
    expect(statuses).toEqual({ failed: ["open run_failed"], dead_lettered: ["open run_failed"], cancelled: [] });
  });

  it("puts what a retried watchdog finds on the same item", async () => {
    const jobId = seedSchedule("watchdog");
    const found = (summary: string) => ({ status: "warning" as const, checkId: "runtime_health" as const, summary });
    const watchdog = vi
      .fn<CronAutomationServiceDeps["runHandlers"]["watchdog"]>()
      .mockResolvedValueOnce(found("One worker is stuck."))
      .mockResolvedValueOnce(found("Two workers are stuck."))
      .mockResolvedValue({ status: "ok", checkId: "runtime_health", summary: "healthy" });
    const { service, theItemOf } = startGateway({ watchdog });
    await service.runCronJobNow(jobId);
    const item = await theItemOf(jobId);

    const flagged = await service.reviews.retry(item.itemId);
    expect(flagged).toMatchObject({
      status: "open",
      summary: { trigger: "watchdog", summary: "Two workers are stuck." },
      lastRetry: { previousRunId: item.runId, runId: flagged.runId, outcome: "flagged" },
    });
    expect(await theItemOf(jobId)).toEqual(flagged);
    expect((await service.reviews.retry(item.itemId)).status).toBe("resolved");
    // A healthy check leaves no row of its own.
    await service.runCronJobNow(jobId);
    expect((await theItemOf(jobId)).itemId).toBe(item.itemId);
  });

  it("has the run's end decide about a retry, whatever its work reported before", async () => {
    const jobId = seedSchedule("update_review");
    const failures = [undefined, "The report couldn't be written.", undefined];
    const seen: CronReviewItem[] = [];
    const gateway: ReturnType<typeof startGateway> = startGateway({
      updateReview: async () => {
        const outdatedDependencyCount = failures.length;
        await gateway.service.recordCronReviewItem({
          jobId,
          runId: "own-run-id",
          severity: "medium",
          status: "open",
          summary: { trigger: "manual_run", outdatedDependencyCount },
          diff: { type: "update_review_daily", changed: true },
        });
        seen.push(await theItemOf(jobId));
        const failure = failures.shift();
        if (failure) throw new Error(failure);
      },
    });
    const { service, theItemOf } = gateway;
    await service.runCronJobNow(jobId);
    const { itemId } = await theItemOf(jobId);

    // It found something and then failed: both are kept, on the item that was retried.
    expect(await service.reviews.retry(itemId)).toMatchObject({
      itemId,
      status: "open",
      summary: { outdatedDependencyCount: 2 },
      lastRetry: { outcome: "failed", message: "The report couldn't be written." },
    });
    expect(await service.reviews.retry(itemId)).toMatchObject({
      itemId,
      status: "open",
      summary: { outdatedDependencyCount: 1 },
      lastRetry: { outcome: "flagged" },
    });
    // While a run goes on, its item says so, and not how it ended.
    expect(seen.map((item) => [item.status, item.lastRetry?.outcome])).toEqual([
      ["open", undefined],
      ["retrying", undefined],
      ["retrying", undefined],
    ]);
  });

  it("lists the failure of a run as well when that run had reported something else", async () => {
    const jobId = seedSchedule("update_review");
    const gateway: ReturnType<typeof startGateway> = startGateway({
      updateReview: async () => {
        await gateway.service.recordCronReviewItem({
          jobId,
          runId: "own-run-id",
          severity: "medium",
          status: "open",
          summary: { trigger: "manual_run", outdatedDependencyCount: 3 },
          diff: { type: "update_review_daily", changed: true },
        });
        throw new Error("The report couldn't be written.");
      },
    });
    const { service, itemsOf } = gateway;
    await expect(service.runCronJobNow(jobId)).rejects.toThrow("The report couldn't be written.");
    const items = await itemsOf(jobId);
    expect(items.map((item) => item.diff?.type).sort()).toEqual(["run_failed", "update_review_daily"]);
    expect(new Set(items.map((item) => item.runId)).size).toBe(1);
  });

  it("follows the update review, which reports under a run id of its own", async () => {
    const jobId = seedSchedule("update_review");
    const outdated = [3, 2, 0];
    const gateway: ReturnType<typeof startGateway> = startGateway({
      updateReview: async () => {
        const count = outdated.shift()!;
        await gateway.service.recordCronReviewItem({
          jobId,
          runId: "own-run-id",
          severity: count ? "medium" : "low",
          status: count ? "open" : "resolved",
          summary: { trigger: "manual_run", outdatedDependencyCount: count },
          diff: { type: "update_review_daily", changed: count > 0 },
        });
      },
    });
    const { service, theItemOf } = gateway;
    const run = await service.runCronJobNow(jobId);
    const item = await theItemOf(jobId);
    expect(item).toMatchObject({ runId: run.runId, status: "open", summary: { outdatedDependencyCount: 3 } });

    expect(await service.reviews.retry(item.itemId)).toMatchObject({
      status: "open",
      summary: { outdatedDependencyCount: 2 },
      lastRetry: { outcome: "flagged" },
    });
    expect((await service.reviews.retry(item.itemId)).status).toBe("resolved");
    expect(await theItemOf(jobId)).toMatchObject({ itemId: item.itemId, status: "resolved" });
  });

  it("lists at least one item whatever the limit, and names a run it has no link for", async () => {
    const { service } = await failedSchedule();
    expect(await service.reviews.list(0.5)).toHaveLength(1);
    await expect(service.reviews.getRunDiff("missing")).rejects.toThrow("Cron run diff not found for run missing");
  });

  it("does not let trouble with the queue change how a run ended", async () => {
    const jobId = seedSchedule("task");
    const { service, itemsOf } = startGateway();
    const broken = vi.spyOn(storage.cronReviews, "listUnsettled").mockImplementation(() => {
      throw new Error("database is locked");
    });
    const run = await service.runCronJobNow(jobId);
    broken.mockRestore();
    expect(run.status).toBe("ok");
    expect(storage.cronRuns.get(run.runId)?.status).toBe("completed");
    expect(storage.cronJobs.get(jobId)?.lastRunStatus).toBe("ok");
    expect(await itemsOf(jobId)).toEqual([]);
  });

  it("records nothing while the queue is turned off", async () => {
    const jobId = seedSchedule("task");
    const { service } = startGateway(
      {
        task: async () => {
          throw new Error("No inbox.");
        },
      },
      false,
    );
    await expect(service.runCronJobNow(jobId)).rejects.toThrow("No inbox.");
    await service.runDueTaskCronJobs();
    expect(storage.cronReviews.list(1_000).filter((item) => item.jobId === jobId)).toEqual([]);
  });
});
