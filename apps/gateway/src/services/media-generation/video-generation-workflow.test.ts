import path from "node:path";
import { createSqliteAsyncStorage, Storage } from "@goatcitadel/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TempSqliteFiles } from "../../../../../packages/storage/src/temp-sqlite.test-support.js";
import { createDurableVideoWorkflowExecutor } from "./durable-video-generation-executor.js";
import {
  executeVideoGeneration,
  readVideoGenerationStatus,
  type VideoWorkflowPorts,
} from "./video-generation-workflow.js";

import { DailySpendingLimitError } from "../daily-spending-limit.js";
import { LlmDispatchGuardRejectedError } from "../llm-dispatch-guard.js";
import { claimVideoPreapprovalSlot, videoPreapprovalSlotIds } from "./video-generation-preapproval.js";

const files = new TempSqliteFiles();
afterEach(() => files.cleanup());
const open = (dbPath: string) =>
  files.track(
    new Storage({
      dbPath,
      transcriptsDir: path.join(path.dirname(dbPath), "transcripts"),
      auditDir: path.join(path.dirname(dbPath), "audit"),
    }),
  );
const provider = { providerId: "fal" as const, operationId: "019a1b2c-3d4e-7f80-9a1b-2c3d4e5f6a7b" };

function createRun(storage: Storage) {
  return storage.durableRuns.createRun({
    workflowKey: "media.video.generate",
    payload: { workspaceId: "workspace", sessionId: "session", providerId: "fal", prompt: "Test clip" },
  });
}

function ports(storage: Storage): VideoWorkflowPorts {
  return {
    readCheckpoint: async (id, kind) => storage.durableRuns.getLatestCheckpointByKind(id, kind)?.state,
    checkpoint: async (id, checkpointKind, state) => {
      storage.durableRuns.createCheckpoint({ runId: id, checkpointKind, state });
    },
    submit: vi.fn(async () => ({ handle: provider, usageEventIds: ["usage-1"] })),
    poll: vi.fn(async () => ({ status: "pending" })),
    wait: vi.fn(async () => undefined),
    persist: vi.fn(async () => ({ attachmentId: "attachment", sha256: "0".repeat(64), sizeBytes: 128 })),
  };
}

describe("durable video workflow", () => {
  it("reserves two follow-ups across concurrent job starts and reuses the same slot after restart", async () => {
    const dbPath = files.path("video-preapproval-slots");
    const first = open(dbPath);
    const buildPorts = (storage: Storage) => ({
      getRuns: async (ids: string[]) => storage.durableRuns.getRunsByIds(ids),
      createRun: async (runId: string, requestHash: string) =>
        storage.durableRuns.createRun({
          runId,
          workflowKey: "media.video.generate",
          payload: { workspaceId: "workspace", sessionId: "session", providerId: "fal", prompt: "Test clip" },
          metadata: { videoPreapprovalGrantId: "grant", videoRequestHash: requestHash },
        }),
    });
    const results = await Promise.all(
      ["a", "b", "c"].map((requestHash) => claimVideoPreapprovalSlot(buildPorts(first), "grant", requestHash)),
    );
    expect(results.filter(Boolean)).toHaveLength(2);
    expect(new Set(results.filter(Boolean).map((run) => run!.runId)).size).toBe(2);
    expect(first.durableRuns.getRunsByIds(videoPreapprovalSlotIds("grant")).size).toBe(2);
    const admitted = results.find(Boolean)!;
    first.close();

    const restarted = open(dbPath);
    await expect(
      claimVideoPreapprovalSlot(buildPorts(restarted), "grant", admitted.metadata!.videoRequestHash as string),
    ).resolves.toMatchObject({ runId: admitted.runId });
    await expect(claimVideoPreapprovalSlot(buildPorts(restarted), "grant", "new-request")).resolves.toBeUndefined();
  }, 30_000);
  it("polls after closing and reopening SQLite, without submitting another video", async () => {
    const dbPath = files.path("video-restart");
    const first = open(dbPath);
    const run = createRun(first);
    const interrupted = ports(first);
    interrupted.wait = vi.fn(async () => {
      throw new Error("Test worker stopped");
    });
    await expect(executeVideoGeneration(run, interrupted)).rejects.toThrow("Test worker stopped");
    expect(interrupted.submit).toHaveBeenCalledOnce();
    first.close();

    const second = open(dbPath);
    const restarted = ports(second);
    restarted.poll = vi.fn(async () => ({
      status: "completed",
      result: { url: "https://v3.fal.media/clip.mp4", providerAuth: false },
    }));
    const claimed = second.durableRuns.tryClaimQueuedRunWithDatabaseClock({
      runId: run.runId,
      workerId: "restarted-worker",
      leaseDurationMs: 60_000,
    });
    if (!claimed) throw new Error("Could not claim the retained video job.");
    const assertVideoAuthority = vi.fn(async (_run, submitted?: boolean) => {
      if (!submitted) throw new Error("Video provider selection changed.");
    });
    const executor = createDurableVideoWorkflowExecutor({
      storage: createSqliteAsyncStorage(second),
      videoPorts: () => restarted,
      assertVideoAuthority,
      recordDurableTimelineEvent: async () => undefined,
      publishRealtime: async () => undefined,
    });
    await executor.execute(claimed);
    expect(assertVideoAuthority.mock.calls.map(([, submitted]) => submitted)).toEqual([true, true, true]);
    expect(second.durableRuns.getRun(run.runId).status).toBe("completed");
    expect(restarted.submit).not.toHaveBeenCalled();
    expect(restarted.poll).toHaveBeenCalledWith(provider, undefined);
    await expect(
      readVideoGenerationStatus(run, { workspaceId: "workspace", sessionId: "session" }, restarted),
    ).resolves.toMatchObject({
      status: "completed",
      evidence: {
        persistedArtifact: { attachmentId: "attachment", sizeBytes: 128 },
        modelUsageEventIds: ["usage-1"],
      },
    });
    await expect(
      readVideoGenerationStatus(run, { workspaceId: "workspace", sessionId: "other" }, restarted),
    ).rejects.toThrow(/unavailable/i);
    expect(restarted.poll).toHaveBeenCalledOnce();
    expect(JSON.stringify(second.durableRuns.listCheckpoints(run.runId))).not.toContain("v3.fal.media");
  });

  it("reports a video the daily spending limit refused as failed, not as possibly paid for", async () => {
    const storage = open(files.path("video-spending-limit"));
    const refused = ports(storage);
    refused.submit = vi.fn(async () => {
      throw new LlmDispatchGuardRejectedError(new DailySpendingLimitError("Today's spending limit is reached."));
    });
    await expect(executeVideoGeneration(createRun(storage), refused)).resolves.toMatchObject({ status: "failed" });
    expect(refused.poll).not.toHaveBeenCalled();
  });

  it("reports an ambiguous submission instead of paying twice after restart", async () => {
    const dbPath = files.path("video-unknown-submit");
    const first = open(dbPath);
    const run = createRun(first);
    const interrupted = ports(first);
    interrupted.submit = vi.fn(async () => {
      throw new Error("Test transport interrupted");
    });
    await expect(executeVideoGeneration(run, interrupted)).resolves.toMatchObject({ status: "outcome_unknown" });
    first.close();

    const second = open(dbPath);
    const restarted = ports(second);
    await expect(executeVideoGeneration(second.durableRuns.getRun(run.runId), restarted)).resolves.toMatchObject({
      status: "outcome_unknown",
    });
    expect(restarted.submit).not.toHaveBeenCalled();
    expect(restarted.poll).not.toHaveBeenCalled();
  });
});
