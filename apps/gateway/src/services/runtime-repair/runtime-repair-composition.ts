/**
 * Wires the Runtime Repair Sweep to Gateway storage and owners. Route
 * composition creates the runtime; the Gateway maintenance tick (every 60 s)
 * calls `runIfDue`, which throttles itself to the sweep cadence. This keeps the
 * sweep's lifecycle out of GatewayService: the maintenance scheduler already
 * owns start, stop, closing, and shared-host admission.
 *
 * Automatic repairs need `runtimeRepairSweepV1Enabled` and a deployment profile
 * other than `remote_hardened`; both are read on every tick, so switching the
 * flag off stops new repairs on the next tick.
 */
import { randomUUID } from "node:crypto";
import {
  NotFoundError,
  RUNTIME_REPAIR_AUDIT_STREAM,
  type ApprovalRequest,
  type DeploymentProfile,
  type DurableDeadLetterRecord,
  type DurableRunRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import { STARTUP_FAILURE_FILE_ENV } from "../../startup-failure-record.js";
import { runWorkspaceId } from "../inbox-projection-model.js";
import { desktopWatchdogLogPath, withDesktopRestarts } from "./runtime-repair-desktop-restarts.js";
import type { RuntimeRepairActionPort } from "./runtime-repair-recipes.js";
import { RECLAIM_EXHAUSTED_ERROR_PREFIX, type RuntimeRepairDeadLetter } from "./runtime-repair-detectors.js";
import {
  RuntimeRepairSweepService,
  type RuntimeRepairAuditPort,
  type RuntimeRepairReadPort,
  type RuntimeRepairsRouteService,
} from "./runtime-repair-sweep-service.js";
import type { GatewayRouteCompositionPort } from "../gateway-route-composition-port.js";

/** Detect-only work is not urgent; a slow cadence keeps its read cost negligible. */
export const RUNTIME_REPAIR_SWEEP_INTERVAL_MS = 5 * 60_000;
export const RUNTIME_REPAIR_SWEEP_BOOT_DELAY_MS = 60_000;

type Awaitable<T> = T | Promise<T>;

/** The slice of Gateway storage the sweep reads. Works for both the SQLite and PostgreSQL storage shapes. */
export interface RuntimeRepairStorageView {
  durableRuns: {
    listRunIdsByStatus(status: "waiting", limit: number): Awaitable<string[]>;
    getRunsByIds(runIds: string[]): Awaitable<Map<string, DurableRunRecord>>;
    listUnresolvedDeadLetters(limit: number): Awaitable<DurableDeadLetterRecord[]>;
    listFailedRunsByErrorPrefix(prefix: string, limit: number): Awaitable<DurableRunRecord[]>;
    getRun(runId: string): Awaitable<DurableRunRecord>;
    getDeadLetterById(deadLetterId: string): Awaitable<DurableDeadLetterRecord>;
  };
  durableRunEvents: {
    countByRunAndType(runId: string, eventType: "dead_letter_recovered"): Awaitable<number>;
  };
  approvals: {
    get(approvalId: string): Awaitable<ApprovalRequest>;
    list(status: "pending", limit: number): Awaitable<ApprovalRequest[]>;
    listExpiredPending(nowIso: string, limit: number): Awaitable<ApprovalRequest[]>;
  };
  audit: {
    append(stream: typeof RUNTIME_REPAIR_AUDIT_STREAM, payload: Record<string, unknown>): Promise<void>;
    listRecent(stream: typeof RUNTIME_REPAIR_AUDIT_STREAM, limit: number): Promise<Record<string, unknown>[]>;
  };
}

/**
 * Adds which workspace's Inbox lists each unresolved stopped run, by the Inbox's own rule (`runWorkspaceId`): `null`
 * when none does. When the runs cannot be read, the dead letters come back without it, so the sweep still records
 * them, just without an Inbox link.
 */
async function withInboxWorkspaces(
  deadLetters: DurableDeadLetterRecord[],
  getRunsByIds: (runIds: string[]) => Promise<Map<string, DurableRunRecord>>,
): Promise<RuntimeRepairDeadLetter[]> {
  const runIds = [...new Set(deadLetters.filter((entry) => !entry.resolvedAt).map((entry) => entry.runId))];
  if (!runIds.length) return deadLetters;
  let runs: Map<string, DurableRunRecord>;
  try {
    runs = await getRunsByIds(runIds);
  } catch (error) {
    logger.warn("runtime repair sweep could not read which Inbox lists each stopped run", {
      error: error instanceof Error ? error.message : String(error),
    });
    return deadLetters;
  }
  return deadLetters.map((entry) => {
    if (entry.resolvedAt) return entry;
    const run = runs.get(entry.runId);
    return { ...entry, inboxWorkspaceId: run ? runWorkspaceId(run) : null };
  });
}

export function createRuntimeRepairReadPort(storage: RuntimeRepairStorageView): RuntimeRepairReadPort {
  const getRunsByIds = async (runIds: string[]) => await storage.durableRuns.getRunsByIds(runIds);
  return {
    listWaitingRunIds: async (limit) => await storage.durableRuns.listRunIdsByStatus("waiting", limit),
    getRunsByIds,
    getApproval: async (approvalId) => {
      try {
        return await storage.approvals.get(approvalId);
      } catch (error) {
        if (error instanceof NotFoundError) return null;
        throw error;
      }
    },
    listPendingApprovals: async (limit) => await storage.approvals.list("pending", limit),
    listExpiredPendingApprovals: async (nowIso, limit) => await storage.approvals.listExpiredPending(nowIso, limit),
    listDeadLetters: async (limit) =>
      await withInboxWorkspaces(await storage.durableRuns.listUnresolvedDeadLetters(limit), getRunsByIds),
    listCrashLoopedRuns: async (limit) =>
      await storage.durableRuns.listFailedRunsByErrorPrefix(RECLAIM_EXHAUSTED_ERROR_PREFIX, limit),
  };
}

async function orNullWhenMissing<T>(read: () => Awaitable<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof NotFoundError) return null;
    throw error;
  }
}

export interface RuntimeRepairActionInput {
  storage: RuntimeRepairStorageView;
  isFeatureEnabled: (flag: "runtimeRepairSweepV1Enabled") => Promise<boolean>;
  deploymentProfile: () => DeploymentProfile;
  /** The durable owner's dead-letter recovery, the same call the operator's Recover button makes. */
  recoverDeadLetter: (deadLetterId: string, actorId: string, expectedRunVersion: number) => Promise<DurableRunRecord>;
}

export function createRuntimeRepairActionPort(input: RuntimeRepairActionInput): RuntimeRepairActionPort {
  const { storage } = input;
  return {
    automaticRepairGate: async () => {
      // The profile is checked first: under remote_hardened the sweep stays detect-only whatever the flag says.
      if (input.deploymentProfile() === "remote_hardened") return { allowed: false, blockedBy: "remote_hardened" };
      return (await input.isFeatureEnabled("runtimeRepairSweepV1Enabled"))
        ? { allowed: true }
        : { allowed: false, blockedBy: "flag_off" };
    },
    getDeadLetter: (deadLetterId) => orNullWhenMissing(() => storage.durableRuns.getDeadLetterById(deadLetterId)),
    getRun: (runId) => orNullWhenMissing(() => storage.durableRuns.getRun(runId)),
    countDeadLetterRecoveries: async (runId) =>
      await storage.durableRunEvents.countByRunAndType(runId, "dead_letter_recovered"),
    recoverDeadLetter: (deadLetterId, actorId, expectedRunVersion) =>
      input.recoverDeadLetter(deadLetterId, actorId, expectedRunVersion),
  };
}

export function createRuntimeRepairAuditPort(storage: RuntimeRepairStorageView): RuntimeRepairAuditPort {
  return {
    append: async (payload) => await storage.audit.append(RUNTIME_REPAIR_AUDIT_STREAM, payload),
    listRecent: async (limit) => await storage.audit.listRecent(RUNTIME_REPAIR_AUDIT_STREAM, limit),
  };
}

/** The route view plus the hook the Gateway maintenance tick calls. */
export interface RuntimeRepairsRuntime extends RuntimeRepairsRouteService {
  /** Runs one sweep when the cadence says one is due. Never throws. */
  runIfDue(): Promise<void>;
}

export interface RuntimeRepairsRuntimeInput {
  storage: RuntimeRepairStorageView;
  /** Runs the work only when this Gateway is admitted to background cron work on a shared host. */
  runAdmitted: (label: string, work: () => Promise<void>) => Promise<unknown>;
  /** Owner calls for automatic repairs; without them the sweep stays detect-only. */
  actions?: RuntimeRepairActionPort;
  /** Reads `assistant.runtimeRepair` from the live config. */
  readSettings?: () => unknown;
  now?: () => number;
}

/** Route-composition entry point: builds the sweep runtime from the Gateway's composition port. */
export function composeRuntimeRepairs(gateway: GatewayRouteCompositionPort): RuntimeRepairsRuntime {
  const { storage } = gateway;
  const runtime = createRuntimeRepairsRuntime({
    storage,
    runAdmitted: gateway.runSharedHostCronWork,
    readSettings: () => gateway.config.assistant.runtimeRepair,
    actions: createRuntimeRepairActionPort({
      storage,
      isFeatureEnabled: (flag) => gateway.isFeatureEnabled(flag),
      deploymentProfile: () => gateway.config.assistant.deploymentProfile,
      recoverDeadLetter: (deadLetterId, actorId, expectedRunVersion) =>
        gateway.durableOperatorService.recoverDeadLetter(deadLetterId, actorId, { expectedRunVersion }),
    }),
  });
  // The launcher names its startup-failure file in <install>/runtime/logs; the desktop watchdog writes beside it.
  const desktopRestartLog = desktopWatchdogLogPath(process.env[STARTUP_FAILURE_FILE_ENV]);
  return {
    ...runtime,
    snapshot: async () => await withDesktopRestarts(await runtime.snapshot(), desktopRestartLog, Date.now()),
  };
}

export function createRuntimeRepairsRuntime(input: RuntimeRepairsRuntimeInput): RuntimeRepairsRuntime {
  const now = input.now ?? Date.now;
  const sweep = new RuntimeRepairSweepService({
    reads: createRuntimeRepairReadPort(input.storage),
    audit: createRuntimeRepairAuditPort(input.storage),
    now,
    newId: randomUUID,
    readSettings: input.readSettings,
    actions: input.actions,
    onError: (message, error) =>
      logger.warn(message, { error: error instanceof Error ? error.message : String(error) }),
  });
  let nextDueAt = now() + RUNTIME_REPAIR_SWEEP_BOOT_DELAY_MS;
  return {
    snapshot: () => sweep.snapshot(),
    runIfDue: async () => {
      if (now() < nextDueAt) return;
      nextDueAt = now() + RUNTIME_REPAIR_SWEEP_INTERVAL_MS;
      try {
        await input.runAdmitted("runtime-repair-sweep", () => sweep.runTick());
      } catch (error) {
        logger.warn("runtime repair sweep could not run", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
