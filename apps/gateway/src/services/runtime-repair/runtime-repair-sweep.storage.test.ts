import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Storage } from "@goatcitadel/storage";
import { RUNTIME_REPAIR_AUDIT_STREAM, type DeploymentProfile } from "@goatcitadel/contracts";
import {
  createRuntimeRepairActionPort,
  createRuntimeRepairAuditPort,
  createRuntimeRepairReadPort,
} from "./runtime-repair-composition.js";
import { RuntimeRepairSweepService } from "./runtime-repair-sweep-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "../migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterAll(() => storages.cleanup());

let root: string;
let storage: Storage;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "gc-runtime-repair-"));
  storage = storages.open({
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
  });
}, 60_000);

afterAll(() => {
  storage?.close();
  if (root) {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("gc-runtime-repair-"));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function sweepAt(nowMs: number): RuntimeRepairSweepService {
  return new RuntimeRepairSweepService({
    reads: createRuntimeRepairReadPort(storage),
    audit: createRuntimeRepairAuditPort(storage),
    now: () => nowMs,
    newId: randomUUID,
  });
}

describe("runtime repair sweep against real SQLite storage", () => {
  it("finds real stuck state, records it in the audit stream, and leaves every owner unchanged", async () => {
    const orphanedWait = storage.durableRuns.createRun({
      workflowKey: "approval.wait",
      status: "waiting",
      payload: { version: "approval.wait.v1", approvalId: "approval-that-was-never-created" },
    });
    const crashLooped = storage.durableRuns.createRun({
      workflowKey: "chat.turn.execute",
      status: "failed",
      lastError:
        "The run was restarted 8 times after its worker stopped without finishing, so it was stopped instead of being restarted again. Review the run before retrying it.",
    });
    const hidden = storage.approvals.create({
      kind: "tool.invoke",
      riskLevel: "medium",
      payload: {},
      preview: {},
      linkage: { durableRunId: "run-without-workspace" },
    });
    const visible = storage.approvals.create({
      kind: "tool.invoke",
      riskLevel: "medium",
      payload: {},
      preview: {},
      linkage: { workspaceId: "default" },
    });
    const before = {
      orphanedWait: storage.durableRuns.getRun(orphanedWait.runId),
      crashLooped: storage.durableRuns.getRun(crashLooped.runId),
      hidden: storage.approvals.get(hidden.approvalId),
      visible: storage.approvals.get(visible.approvalId),
    };

    const sweep = sweepAt(Date.now() + 10 * 60_000);
    await sweep.runTick();

    const open = sweep.snapshot().open;
    expect(open.map((finding) => [finding.detectorId, finding.subject]).sort()).toEqual(
      [
        ["approval.no-inbox", { approvalId: hidden.approvalId, runId: "run-without-workspace" }],
        ["approval.wait-orphaned", { approvalId: "approval-that-was-never-created", runId: orphanedWait.runId }],
        ["durable.reclaim-exhausted", { runId: crashLooped.runId }],
      ].sort(),
    );
    expect(sweep.snapshot().detectors.every((detector) => detector.lastError === undefined)).toBe(true);

    const logged = await storage.audit.list(RUNTIME_REPAIR_AUDIT_STREAM);
    expect(logged.map((record) => record.event)).toEqual(["finding_observed", "finding_observed", "finding_observed"]);

    // Detect-only: nothing the sweep looked at changed.
    expect(storage.durableRuns.getRun(orphanedWait.runId)).toEqual(before.orphanedWait);
    expect(storage.durableRuns.getRun(crashLooped.runId)).toEqual(before.crashLooped);
    expect(storage.approvals.get(hidden.approvalId)).toEqual(before.hidden);
    expect(storage.approvals.get(visible.approvalId)).toEqual(before.visible);
  });

  it("rebuilds from the real audit stream after a restart and logs nothing new", async () => {
    const restarted = sweepAt(Date.now() + 15 * 60_000);
    await restarted.runTick();
    expect(restarted.snapshot().open).toHaveLength(3);
    expect(await storage.audit.list(RUNTIME_REPAIR_AUDIT_STREAM)).toHaveLength(3);
  });
});

describe("automatic dead-letter recovery against real SQLite storage", () => {
  it("recovers once, counts it from the run's real history, and leaves a repeat failure to the operator", async () => {
    const created = storage.durableRuns.createRun({ workflowKey: "chat.turn.execute", status: "dead_lettered" });
    const letter = storage.durableRuns.upsertDeadLetter({
      runId: created.runId,
      reason: "retry_exhausted: provider returned HTTP 429 Too Many Requests",
    });
    // The storage steps DurableRunService.recoverDurableDeadLetter takes, including its version check.
    const recoverDeadLetter = vi.fn(async (deadLetterId: string, actorId: string, expectedRunVersion: number) => {
      const entry = storage.durableRuns.getDeadLetterById(deadLetterId);
      storage.durableRuns.resolveDeadLetter(deadLetterId, { resolutionNote: `recovered by ${actorId}` });
      const next = storage.durableRuns.updateRun({
        runId: entry.runId,
        status: "queued",
        clearLastError: true,
        expectedVersion: expectedRunVersion,
      });
      storage.durableRunEvents.append({
        eventId: randomUUID(),
        runId: entry.runId,
        eventType: "dead_letter_recovered",
        payload: { actorId, deadLetterId },
        createdAt: new Date().toISOString(),
      });
      return next;
    });
    let profile: DeploymentProfile = "remote_hardened";
    let nowMs = Date.now() + 60_000;
    const sweep = new RuntimeRepairSweepService({
      reads: createRuntimeRepairReadPort(storage),
      audit: createRuntimeRepairAuditPort(storage),
      now: () => nowMs,
      newId: randomUUID,
      actions: createRuntimeRepairActionPort({
        storage,
        isFeatureEnabled: async () => true,
        deploymentProfile: () => profile,
        recoverDeadLetter,
      }),
    });
    const ours = () => sweep.snapshot().open.find((finding) => finding.subject.runId === created.runId);

    // Hardened: the flag is on, but nothing is repaired.
    await sweep.runTick();
    expect(recoverDeadLetter).not.toHaveBeenCalled();
    expect(ours()?.state).toBe("observed");

    profile = "trusted_local";
    nowMs += 5 * 60_000;
    await sweep.runTick();
    expect(recoverDeadLetter).toHaveBeenCalledWith(letter.deadLetterId, "system:repair-sweep", expect.any(Number));
    expect(storage.durableRuns.getRun(created.runId).status).toBe("queued");
    expect(storage.durableRunEvents.countByRunAndType(created.runId, "dead_letter_recovered")).toBe(1);
    expect(ours()?.state).toBe("repaired");

    // It fails again. Storage reuses the run's dead-letter row, id included.
    storage.durableRuns.updateRun({ runId: created.runId, status: "dead_lettered" });
    const again = storage.durableRuns.upsertDeadLetter({ runId: created.runId, reason: "retry_exhausted: HTTP 503" });
    expect(again.deadLetterId).toBe(letter.deadLetterId);
    expect(again.resolvedAt).toBeUndefined();
    nowMs += 5 * 60_000;
    await sweep.runTick();
    expect(recoverDeadLetter).toHaveBeenCalledTimes(1);
    expect(ours()).toMatchObject({ state: "manual_required", repair: { outcome: "not_eligible" } });

    const logged = (await storage.audit.list(RUNTIME_REPAIR_AUDIT_STREAM)).filter(
      (record) =>
        (record.subject as { runId?: string } | undefined)?.runId === created.runId ||
        record.fingerprint === ours()?.fingerprint,
    );
    expect(logged.map((record) => record.event)).toEqual([
      "finding_observed",
      "repair_started",
      "repair_finished",
      "repair_finished",
    ]);
  });
});

describe("runtime repair sweep on a busy install", () => {
  it("sees old stuck runs past 200 newer records and clears their findings once the operator acts", async () => {
    const busy = storages.open({
      transcriptsDir: path.join(root, "busy-transcripts"),
      auditDir: path.join(root, "busy-audit"),
    });
    try {
      const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
      const stopped = busy.durableRuns.createRun({
        workflowKey: "connector.delivery",
        status: "dead_lettered",
        now: at(0),
      });
      const letter = busy.durableRuns.upsertDeadLetter({
        runId: stopped.runId,
        reason: "payload rejected",
        createdAt: at(0),
      });
      const crashLooped = busy.durableRuns.createRun({
        workflowKey: "chat.turn.execute",
        status: "failed",
        now: at(1),
        lastError:
          "The run was restarted 8 times after its worker stopped without finishing, so it was stopped instead of being restarted again. Review the run before retrying it.",
      });
      // A long-lived install: hundreds of newer runs and dead letters the operator already recovered.
      for (let index = 0; index < 220; index += 1) {
        const run = busy.durableRuns.createRun({
          workflowKey: "connector.delivery",
          status: "completed",
          now: at(10 + index),
        });
        busy.durableRuns.upsertDeadLetter({
          runId: run.runId,
          reason: "payload rejected",
          createdAt: at(10 + index),
          resolvedAt: at(11 + index),
        });
      }
      const sweep = new RuntimeRepairSweepService({
        reads: createRuntimeRepairReadPort(busy),
        audit: createRuntimeRepairAuditPort(busy),
        now: () => Date.UTC(2026, 10, 2),
        newId: randomUUID,
      });
      const openSubjects = () => sweep.snapshot().open.map((finding) => [finding.detectorId, finding.subject.runId]);

      await sweep.runTick();
      expect(openSubjects()).toEqual(
        expect.arrayContaining([
          ["durable.dead-letter", stopped.runId],
          ["durable.reclaim-exhausted", crashLooped.runId],
        ]),
      );
      expect(sweep.snapshot().detectors.filter((detector) => detector.truncated)).toEqual([]);

      // The operator recovers the stopped run and retries the crash-looped one.
      busy.durableRuns.resolveDeadLetter(letter.deadLetterId, { resolutionNote: "recovered by operator" });
      busy.durableRuns.updateRun({ runId: crashLooped.runId, status: "queued", clearLastError: true });
      await sweep.runTick();
      expect(openSubjects()).toEqual([]);
    } finally {
      busy.close();
    }
  });
});

describe("stopped-run Inbox links against real SQLite storage", () => {
  it("says which workspace's Inbox lists a stopped run, by the run's own workspace", async () => {
    const scoped = storage.durableRuns.createRun({
      workflowKey: "connector.delivery",
      status: "dead_lettered",
      payload: { workspaceId: "default" },
    });
    const unscoped = storage.durableRuns.createRun({ workflowKey: "connector.delivery", status: "dead_lettered" });
    const scopedLetter = storage.durableRuns.upsertDeadLetter({ runId: scoped.runId, reason: "payload rejected" });
    const unscopedLetter = storage.durableRuns.upsertDeadLetter({ runId: unscoped.runId, reason: "payload rejected" });
    const sweep = sweepAt(Date.now() + 60_000);
    await sweep.runTick();
    const facts = Object.fromEntries(sweep.snapshot().open.map((item) => [item.subject.deadLetterId, item.facts]));
    expect(facts[scopedLetter.deadLetterId]).toMatchObject({ inboxWorkspaceId: "default" });
    expect(facts[unscopedLetter.deadLetterId]).toMatchObject({ inboxListed: false });
  });
});
