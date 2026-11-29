import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExternalSideEffectRunRecord } from "@goatcitadel/contracts";
import { createSqliteAsyncStorage, type AsyncStorage } from "@goatcitadel/storage";
import {
  type ExternalSideEffectProbeResult,
  type ExternalSideEffectRunStore,
  type IdempotentExternalSideEffectRunInput,
  runIdempotentExternalSideEffect,
  runReplaySafeExternalSideEffectWorker,
} from "./external-side-effect-runner-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const CHECKED_AT = "2026-10-16T00:00:00.000Z";
const BOUNDARY = "durable_connector_delivery";
const ACTION_ID = "send";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createStorage(): AsyncStorage {
  const root = mkdtempSync(path.join(os.tmpdir(), "goatcitadel-extfx-reconcile-"));
  tempRoots.push(root);
  return createSqliteAsyncStorage(
    storages.open({
      transcriptsDir: path.join(root, "transcripts"),
      auditDir: path.join(root, "audit"),
    }),
  );
}

function routePathFor(connectionId: string): string {
  return ["external_side_effect", BOUNDARY, "unknown_catalog", connectionId, ACTION_ID].join(":");
}

async function readMutationStatus(storage: AsyncStorage, connectionId: string, idempotencyKey: string) {
  const record = await storage.mutationIdempotency.get({
    method: "POST",
    routePath: routePathFor(connectionId),
    idempotencyKey,
    actorScope: connectionId,
  });
  return record?.status;
}

/** Drives a real dispatch that crosses the boundary and then fails ambiguously. */
async function seedCrossedRun(
  storage: AsyncStorage,
  connectionId: string,
  idempotencyKey: string,
): Promise<ExternalSideEffectRunRecord> {
  const crossed = await runIdempotentExternalSideEffect({
    mutationStore: storage.mutationIdempotency,
    sideEffectRunStore: storage.externalSideEffectRuns,
    runClaimTransaction: storage.runImmediateTransaction.bind(storage),
    boundary: BOUNDARY,
    connectionId,
    actionId: ACTION_ID,
    idempotencyKey,
    checkedAt: CHECKED_AT,
    payload: { message: "hello" },
    label: "Reconciliation seed",
    requireMutationClaimOwnership: true,
    requireDurableBoundaryRecord: true,
    execute: async (claim) => {
      await claim.markExternalCallStarted();
      throw new Error("socket hang up after send");
    },
  });
  expect(crossed.status).toBe("failed");
  const [run] = await storage.externalSideEffectRuns.listByConnection(connectionId);
  expect(run).toMatchObject({ status: "unknown_external_outcome" });
  expect(await readMutationStatus(storage, connectionId, idempotencyKey)).toBe("unknown_after_send");
  return run!;
}

function buildReplayJob(
  storage: AsyncStorage,
  run: ExternalSideEffectRunRecord,
  overrides: Partial<IdempotentExternalSideEffectRunInput<Record<string, unknown>>> = {},
): IdempotentExternalSideEffectRunInput<Record<string, unknown>> & { execute: ReturnType<typeof vi.fn> } {
  return {
    mutationStore: storage.mutationIdempotency,
    sideEffectRunStore: storage.externalSideEffectRuns,
    runClaimTransaction: storage.runImmediateTransaction.bind(storage),
    boundary: run.boundary,
    catalogId: run.catalogId,
    connectionId: run.connectionId,
    actionId: run.actionId,
    idempotencyKey: run.idempotencyKey,
    checkedAt: CHECKED_AT,
    payload: { message: "hello" },
    label: "Reconciliation replay",
    ...overrides,
    execute: vi.fn(async () => ({ resent: true })),
  };
}

describe("reconcileCrossedExternalSideEffectRun", () => {
  it("settles a crossed run completed when the probe finds the effect", async () => {
    const storage = createStorage();
    try {
      const run = await seedCrossedRun(storage, "conn-found", "key-found");
      const probe = vi.fn(
        async (): Promise<ExternalSideEffectProbeResult> => ({
          found: true,
          externalReferenceId: "messageId:abc-123",
          output: { messageId: "abc-123", nested: { secret: "ignored" }, longText: "x".repeat(2000) },
        }),
      );
      const job = buildReplayJob(storage, run, { reconcileExternalOutcome: probe });

      const results = await runReplaySafeExternalSideEffectWorker({
        runs: [run],
        checkedAt: CHECKED_AT,
        buildJob: async () => job,
      });

      expect(results).toMatchObject([
        { status: "reconciled", run: { runId: run.runId }, externalReferenceId: "messageId:abc-123" },
      ]);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(job.execute).not.toHaveBeenCalled();
      const settled = await storage.externalSideEffectRuns.get(run.runId);
      expect(settled).toMatchObject({
        status: "completed",
        replayOutcome: "duplicate",
        externalReferenceId: "messageId:abc-123",
        responsePayload: expect.objectContaining({ reconciled: true, messageId: "abc-123" }),
      });
      expect(settled.responsePayload).not.toHaveProperty("nested");
      expect(String(settled.responsePayload?.longText).length).toBeLessThanOrEqual(512);
      expect(await readMutationStatus(storage, "conn-found", "key-found")).toBe("completed");
    } finally {
      await storage.close();
    }
  });

  it("never executes a crossed run when the probe finds nothing", async () => {
    const storage = createStorage();
    try {
      const run = await seedCrossedRun(storage, "conn-missing", "key-missing");
      const job = buildReplayJob(storage, run, {
        reconcileExternalOutcome: async () => ({ found: false, reason: "no message with that key" }),
      });

      const results = await runReplaySafeExternalSideEffectWorker({
        runs: [run],
        checkedAt: CHECKED_AT,
        buildJob: async () => job,
      });

      expect(results).toEqual([
        {
          status: "skipped",
          run,
          reason: "external_outcome_not_found",
          message: "The provider shows no matching effect; the outcome stays unknown and replay will not resend it.",
        },
      ]);
      expect(job.execute).not.toHaveBeenCalled();
      expect(await storage.externalSideEffectRuns.get(run.runId)).toMatchObject({ status: "unknown_external_outcome" });
      expect(await readMutationStatus(storage, "conn-missing", "key-missing")).toBe("unknown_after_send");
    } finally {
      await storage.close();
    }
  });

  it.each([
    { label: "fresh", stale: false },
    { label: "stale", stale: true },
  ])("leaves a $label external_call_started run alone without probing", async ({ label, stale }) => {
    const storage = createStorage();
    try {
      const connectionId = `conn-started-${label}`;
      const created = await storage.externalSideEffectRuns.createOrGet(
        {
          boundary: BOUNDARY,
          routePath: routePathFor(connectionId),
          connectionId,
          actionId: ACTION_ID,
          actorScope: connectionId,
          idempotencyKey: `key-started-${label}`,
          payloadHash: "hash-started",
          status: "claimed_not_sent",
          replayOutcome: "claimed",
          replayAttempt: "new",
        },
        CHECKED_AT,
      );
      const run = await storage.externalSideEffectRuns.markExternalCallStarted(created.runId, {}, CHECKED_AT);
      expect(run.status).toBe("external_call_started");
      // A stale started run still has a pending/dispatched mutation row; only the
      // next claim converges it to unknown_after_send, so it must not be probed.
      const isStatusStale = vi.fn(async () => stale);
      const sideEffectRunStore = new Proxy(storage.externalSideEffectRuns, {
        get(target, property, receiver) {
          if (property === "isStatusStale") {
            return isStatusStale;
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as ExternalSideEffectRunStore;
      const probe = vi.fn(async (): Promise<ExternalSideEffectProbeResult> => ({ found: true }));
      const job = buildReplayJob(storage, run, { sideEffectRunStore, reconcileExternalOutcome: probe });

      const results = await runReplaySafeExternalSideEffectWorker({
        runs: [run],
        checkedAt: CHECKED_AT,
        buildJob: async () => job,
      });

      expect(results).toMatchObject([{ status: "skipped", reason: "external_call_in_flight" }]);
      expect(probe).not.toHaveBeenCalled();
      expect(job.execute).not.toHaveBeenCalled();
      expect(await storage.externalSideEffectRuns.get(run.runId)).toMatchObject({ status: "external_call_started" });
    } finally {
      await storage.close();
    }
  });

  it("probe error leaves the run for manual review", async () => {
    const storage = createStorage();
    try {
      const run = await seedCrossedRun(storage, "conn-probe-error", "key-probe-error");
      class ProviderReadError extends Error {
        public override name = "ProviderReadError";
      }
      const job = buildReplayJob(storage, run, {
        reconcileExternalOutcome: async () => {
          throw new ProviderReadError("401 for token sk-live-secret-value at https://provider.example/x?key=abc");
        },
      });

      const results = await runReplaySafeExternalSideEffectWorker({
        runs: [run],
        checkedAt: CHECKED_AT,
        buildJob: async () => job,
      });

      expect(results).toMatchObject([{ status: "skipped", reason: "external_outcome_not_found" }]);
      const [result] = results;
      const message = result && "message" in result ? result.message : "";
      expect(message).toContain("ProviderReadError");
      expect(message).not.toContain("sk-live-secret-value");
      expect(message).not.toContain("provider.example");
      expect(job.execute).not.toHaveBeenCalled();
      expect(await storage.externalSideEffectRuns.get(run.runId)).toMatchObject({ status: "unknown_external_outcome" });
      expect(await readMutationStatus(storage, "conn-probe-error", "key-probe-error")).toBe("unknown_after_send");
    } finally {
      await storage.close();
    }
  });

  it("a lost completion CAS reports completed without double settlement", async () => {
    const storage = createStorage();
    try {
      const run = await seedCrossedRun(storage, "conn-cas", "key-cas");
      const runs = storage.externalSideEffectRuns;
      const racingRunStore = new Proxy(runs, {
        get(target, property, receiver) {
          if (property === "markCompletedIfStatus") {
            return async (...args: Parameters<NonNullable<ExternalSideEffectRunStore["markCompletedIfStatus"]>>) => {
              // A concurrent owner settles the run first, so the CAS must miss.
              await target.markCompleted(args[0], { responsePayload: { winner: true } }, CHECKED_AT);
              return target.markCompletedIfStatus(...args);
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as ExternalSideEffectRunStore;
      const markReconciledCompleted = vi.fn(async () => true);
      const mutationStore = new Proxy(storage.mutationIdempotency, {
        get(target, property, receiver) {
          if (property === "markReconciledCompleted") {
            return markReconciledCompleted;
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const job = buildReplayJob(storage, run, {
        sideEffectRunStore: racingRunStore,
        mutationStore,
        reconcileExternalOutcome: async () => ({ found: true, externalReferenceId: "messageId:late" }),
      });

      const results = await runReplaySafeExternalSideEffectWorker({
        runs: [run],
        checkedAt: CHECKED_AT,
        buildJob: async () => job,
      });

      expect(results).toMatchObject([{ status: "skipped", reason: "completed" }]);
      expect(markReconciledCompleted).not.toHaveBeenCalled();
      expect(job.execute).not.toHaveBeenCalled();
      const settled = await storage.externalSideEffectRuns.get(run.runId);
      expect(settled.status).toBe("completed");
      expect(settled.responsePayload).toEqual({ winner: true });
      expect(settled.externalReferenceId).toBeUndefined();
    } finally {
      await storage.close();
    }
  });

  it("rolls the run completion back when the mutation row is not unknown_after_send", async () => {
    const storage = createStorage();
    try {
      const connectionId = "conn-ledger-mismatch";
      const idempotencyKey = "key-ledger-mismatch";
      const claim = await storage.mutationIdempotency.claim({
        method: "POST",
        routePath: routePathFor(connectionId),
        idempotencyKey,
        actorScope: connectionId,
        payloadHash: "hash-ledger-mismatch",
        now: CHECKED_AT,
      });
      expect(claim.outcome).toBe("claimed");
      const mutationStatusBefore = await readMutationStatus(storage, connectionId, idempotencyKey);
      expect(mutationStatusBefore).toBeDefined();
      expect(mutationStatusBefore).not.toBe("unknown_after_send");
      const created = await storage.externalSideEffectRuns.createOrGet(
        {
          boundary: BOUNDARY,
          routePath: routePathFor(connectionId),
          connectionId,
          actionId: ACTION_ID,
          actorScope: connectionId,
          idempotencyKey,
          payloadHash: "hash-ledger-mismatch",
          status: "claimed_not_sent",
          replayOutcome: "claimed",
          replayAttempt: "new",
        },
        CHECKED_AT,
      );
      await storage.externalSideEffectRuns.markExternalCallStarted(created.runId, {}, CHECKED_AT);
      const run = await storage.externalSideEffectRuns.markFailure(
        created.runId,
        { status: "unknown_external_outcome", errorText: "ambiguous" },
        CHECKED_AT,
      );
      expect(run.status).toBe("unknown_external_outcome");
      const probe = vi.fn(
        async (): Promise<ExternalSideEffectProbeResult> => ({ found: true, externalReferenceId: "messageId:x" }),
      );
      const job = buildReplayJob(storage, run, { reconcileExternalOutcome: probe });

      const results = await runReplaySafeExternalSideEffectWorker({
        runs: [run],
        checkedAt: CHECKED_AT,
        buildJob: async () => job,
      });

      expect(results).toMatchObject([{ status: "skipped", reason: "blocked_or_unrecoverable" }]);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(job.execute).not.toHaveBeenCalled();
      const after = await storage.externalSideEffectRuns.get(run.runId);
      expect(after).toMatchObject({ status: "unknown_external_outcome" });
      expect(after.externalReferenceId).toBeUndefined();
      expect(after.updatedAt).toBe(run.updatedAt);
      expect(await readMutationStatus(storage, connectionId, idempotencyKey)).toBe(mutationStatusBefore);
    } finally {
      await storage.close();
    }
  });

  it("jobs without a probe keep the boundary-crossed skip", async () => {
    const storage = createStorage();
    try {
      const run = await seedCrossedRun(storage, "conn-no-probe", "key-no-probe");
      const job = buildReplayJob(storage, run);

      const results = await runReplaySafeExternalSideEffectWorker({
        runs: [run],
        checkedAt: CHECKED_AT,
        buildJob: async () => job,
      });

      expect(results).toEqual([
        {
          status: "skipped",
          run,
          reason: "external_boundary_already_crossed",
          message:
            "External boundary was already crossed; replay is blocked until an operator reconciles the external system.",
        },
      ]);
      expect(job.execute).not.toHaveBeenCalled();
      expect(await storage.externalSideEffectRuns.get(run.runId)).toMatchObject({ status: "unknown_external_outcome" });
    } finally {
      await storage.close();
    }
  });
});
