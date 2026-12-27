/**
 * Autonomy control service (cross-cutting kill-switch & rollback).
 *
 * The user chose "full autonomy WITH rollback": the agent may *apply* its own
 * skill/memory/tune/curator changes, but every change is snapshotted and
 * reversible. The master kill switch (`autonomyV1Disabled`) already halts all
 * autonomous loops. This service is the missing other half — a UNIFIED revert:
 *
 *   - {@link AutonomyControlService.recordAutonomousMutation} — best-effort append
 *     to the unified {@link AutonomyAuditRepository} ledger from each autonomous
 *     write path. It reuses the snapshot/ref each subsystem already produced as
 *     `restoreRef`; it never duplicates a snapshot, and an append failure must
 *     never break the mutation it describes.
 *   - {@link AutonomyControlService.revertAutonomousChangesSince} — lists
 *     un-reverted ledger entries with `occurredAt >= since` (newest-first) and
 *     restores each via its kind's existing restore function, marking each
 *     reverted. Per-entry failure isolation: one failure logs + continues.
 *   - {@link AutonomyControlService.previewAutonomousChangesSince}: the same
 *     selection, read only.
 *   - {@link AutonomyControlService.getStatus} — master kill-switch state +
 *     current settings revision + recent-audit summary.
 *   - {@link AutonomyControlService.setKillSwitch} — toggles `autonomyV1Disabled`
 *     through the gateway's revision-fenced config-generation transaction.
 *
 * The per-subsystem restore functions are injected as callbacks (mirroring the
 * ImprovementService callbacks pattern) so this service stays decoupled from the
 * GatewayService internals and is trivially testable with fakes.
 */
import type {
  AutonomyAuditAppendInput,
  AutonomyAuditEntry,
  AutonomyAuditKind,
  AutonomyAuditRestoreRef,
  AutonomyAuditSummary,
  AutonomyControlStatus,
  AutonomyRevertEntryResult,
  AutonomyRevertPreview,
  AutonomyRevertSummary,
} from "@goatcitadel/contracts";
import { AUTONOMY_AUDIT_KINDS, ConflictError, redactStructuredSecrets } from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";

type AutonomyControlStorage = Pick<Storage, "autonomyAudit">;

/** Structured best-effort diagnostic envelope (subset of the gateway's record input). */
export interface AutonomyControlDiagnostic {
  level: "info" | "warn" | "error" | "debug";
  category: string;
  event: string;
  message: string;
  context?: Record<string, unknown>;
}

/**
 * Per-kind restore callbacks. Each maps to the subsystem's existing restore
 * function (see the plan's "ALREADY-LANDED autonomous mutation paths"). They may
 * throw — the service isolates each call.
 */
export interface AutonomyRestoreHandlers {
  /** skill_revision → SkillMutationService restore via the activation snapshot ref. */
  restoreSkillRevision(snapshotRef: unknown): void | Promise<void>;
  /** operator_profile / memory → OperatorProfileService.restoreOperatorProfileSnapshot. */
  restoreOperatorProfile(priorSnapshot: unknown): void | Promise<void>;
  /** curator_archive → GatewayService.restoreCuratorIdleSkillSnapshot(skillId). */
  restoreCuratorArchive(skillId: string): boolean | Promise<boolean>;
  /** tune → ImprovementService.revertDecisionAutoTune(tuneId). */
  revertTune(tuneId: string): void | Promise<void>;
}

export interface AutonomyControlServiceDeps {
  storage: AutonomyControlStorage;
  /** Reads the master kill switch (`autonomyV1Disabled`). */
  isFeatureEnabled(flag: string): boolean | Promise<boolean>;
  /** Reads the canonical settings generation revision. */
  readSettingsRevision(): number | Promise<number>;
  /** Sets the master kill switch through the config-generation transaction. */
  setKillSwitch(input: { disabled: boolean; expectedRevision: number }): Promise<void>;
  /** Per-subsystem restore callbacks. */
  restoreHandlers: AutonomyRestoreHandlers;
  /** Best-effort diagnostics sink (failures never propagate). */
  recordDevDiagnostic(input: AutonomyControlDiagnostic): void;
  /** Optional clock for deterministic tests. */
  now?: () => string;
}

/** Options for {@link AutonomyControlService.revertAutonomousChangesSince}. */
export interface RevertAutonomousChangesOptions {
  /** Restrict the revert to a subset of kinds (default: all). */
  kinds?: AutonomyAuditKind[];
  /** Cap how many entries are reverted in one pass (default: unbounded). */
  limit?: number;
  /** The entries the operator was shown. If the set has changed since, nothing is reverted (default: not checked). */
  expectedAuditIds?: string[];
  /** Chats use the skills loaded in memory, so a skill file that was put back or deleted has to be read again. */
  reloadSkills?: () => Promise<unknown>;
}

const DEFAULT_RECENT_LIMIT = 20;

export class AutonomyControlService {
  private readonly storage: AutonomyControlStorage;
  private readonly isFeatureEnabled: (flag: string) => boolean | Promise<boolean>;
  private readonly readSettingsRevision: () => number | Promise<number>;
  private readonly setKillSwitchFlag: (input: { disabled: boolean; expectedRevision: number }) => Promise<void>;
  private readonly handlers: AutonomyRestoreHandlers;
  private readonly recordDevDiagnostic: (input: AutonomyControlDiagnostic) => void;
  private readonly now: () => string;

  public constructor(deps: AutonomyControlServiceDeps) {
    this.storage = deps.storage;
    this.isFeatureEnabled = deps.isFeatureEnabled;
    this.readSettingsRevision = deps.readSettingsRevision;
    this.setKillSwitchFlag = deps.setKillSwitch;
    this.handlers = deps.restoreHandlers;
    this.recordDevDiagnostic = deps.recordDevDiagnostic;
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  /**
   * Append an audit entry for an autonomous mutation. Best-effort: any failure is
   * swallowed (logged) so the mutation it describes is never broken. Returns the
   * stored entry, or `undefined` if the append failed.
   */
  public async recordAutonomousMutation(input: AutonomyAuditAppendInput): Promise<AutonomyAuditEntry | undefined> {
    try {
      return await this.storage.autonomyAudit.append(input, this.now());
    } catch (error) {
      this.recordDevDiagnostic({
        level: "warn",
        category: "autonomy",
        event: "autonomy_audit_append_failed",
        message: "failed to append autonomy audit entry (mutation itself is unaffected)",
        context: { kind: input.kind, targetKey: input.targetKey, error: describeError(error) },
      });
      return undefined;
    }
  }

  /** Master kill-switch state + recent-audit summary. */
  public async getStatus(recentLimit = DEFAULT_RECENT_LIMIT): Promise<AutonomyControlStatus> {
    const killSwitchEngaged = await this.isFeatureEnabled("autonomyV1Disabled");
    return {
      revision: await this.readSettingsRevision(),
      killSwitchEngaged,
      autonomyEnabled: !killSwitchEngaged,
      audit: await this.buildAuditSummary(recentLimit),
    };
  }

  /** Engage/disengage the master kill switch (`autonomyV1Disabled`). */
  public async setKillSwitch(disabled: boolean, expectedRevision: number): Promise<AutonomyControlStatus> {
    await this.setKillSwitchFlag({ disabled, expectedRevision });
    return await this.getStatus();
  }

  /** What a revert since T would undo now, newest first. Reads only. */
  public async previewAutonomousChangesSince(sinceIso: string): Promise<AutonomyRevertPreview> {
    const candidates = await this.listRevertCandidates(sinceIso);
    return {
      since: sinceIso,
      changes: candidates.map(({ auditId, kind, targetKey, occurredAt, restoreRef }) => ({
        auditId,
        kind,
        targetKey,
        occurredAt,
        ...(createdItsTarget(restoreRef) ? { removesTarget: true as const } : {}),
      })),
    };
  }

  /** The preview and the revert read the ledger the same way, so they can't disagree. */
  private async listRevertCandidates(sinceIso: string, limit?: number): Promise<AutonomyAuditEntry[]> {
    // The ledger compares timestamps as text, so a time with an offset has to become UTC first.
    return await this.storage.autonomyAudit.listUnrevertedSince(new Date(sinceIso).toISOString(), limit);
  }

  /**
   * Revert every un-reverted autonomous change with `occurredAt >= sinceIso`,
   * newest-first. Each entry is restored via its kind's restore callback; a
   * single failure is isolated (logged) and the pass continues. Successfully
   * restored entries are marked reverted (idempotent on re-run). Returns a
   * summary.
   */
  public async revertAutonomousChangesSince(
    sinceIso: string,
    opts: RevertAutonomousChangesOptions = {},
  ): Promise<AutonomyRevertSummary> {
    const kindFilter = opts.kinds && opts.kinds.length > 0 ? new Set(opts.kinds) : undefined;
    const hasLimit = typeof opts.limit === "number" && opts.limit >= 0;
    // Push the cap into SQL only when there is no kind filter — with a filter the
    // limit applies to the post-filter set, so a pre-filter DB cap could
    // under-return. In that case the repo's default bound still keeps the fetch
    // from loading an unbounded backlog, and the post-filter slice below applies
    // the caller's limit.
    let candidates = await this.listRevertCandidates(
      sinceIso,
      hasLimit && !kindFilter ? Math.floor(opts.limit as number) : undefined,
    );
    if (kindFilter) {
      candidates = candidates.filter((entry) => kindFilter.has(entry.kind));
    }
    if (hasLimit) {
      candidates = candidates.slice(0, Math.floor(opts.limit as number));
    }
    if (opts.expectedAuditIds) {
      const expected = new Set(opts.expectedAuditIds);
      if (expected.size !== candidates.length || !candidates.every((entry) => expected.has(entry.auditId))) {
        throw new ConflictError({
          message: "The automatic changes are no longer the ones that were shown. Look at the list again.",
        });
      }
    }

    const results: AutonomyRevertEntryResult[] = [];
    for (const entry of candidates) {
      results.push(await this.revertOne(entry));
    }

    const reverted = results.filter((r) => r.status === "reverted").length;
    const skipped = results.filter((r) => r.status === "skipped").length;
    const failed = results.filter((r) => r.status === "failed").length;
    const skillsPutBack = results.some((r) => r.kind === "skill_revision" && r.status === "reverted");
    const skillsNotReloaded = skillsPutBack && !(await this.reloadSkills(opts.reloadSkills));
    return {
      since: sinceIso,
      considered: candidates.length,
      reverted,
      skipped,
      failed,
      results,
      ...(skillsNotReloaded ? { skillsNotReloaded } : {}),
    };
  }

  /** The changes are already undone, so a failed reload is reported with them and never makes the undo look failed. */
  private async reloadSkills(reload: RevertAutonomousChangesOptions["reloadSkills"]): Promise<boolean> {
    try {
      await reload?.();
      return true;
    } catch (error) {
      this.recordDevDiagnostic({
        level: "warn",
        category: "autonomy",
        event: "autonomy_revert_skill_reload_failed",
        message: "skill files were put back, but loading the skills again failed; chats still use the old ones",
        context: { error: describeError(error) },
      });
      return false;
    }
  }

  /** Restore a single entry with per-entry failure isolation. */
  private async revertOne(entry: AutonomyAuditEntry): Promise<AutonomyRevertEntryResult> {
    const base = { auditId: entry.auditId, kind: entry.kind, targetKey: entry.targetKey };
    // Claim the entry BEFORE dispatching the restore. `markReverted` is an atomic
    // `... AND reverted = 0` update that returns false if the row was already
    // reverted (e.g. a concurrent revert pass), so claiming first guarantees the
    // restore callback runs at most once per entry — no double-dispatch races.
    const claimed = await this.storage.autonomyAudit.markReverted(entry.auditId, this.now());
    if (!claimed) {
      return { ...base, status: "skipped" };
    }
    try {
      const applied = await this.dispatchRestore(entry.restoreRef);
      if (!applied) {
        // The subsystem reported nothing to restore (e.g. snapshot already gone).
        // The entry is already marked reverted (claimed above) so it does not
        // block subsequent passes.
        return { ...base, status: "skipped" };
      }
      return { ...base, status: "reverted" };
    } catch (error) {
      // The restore threw: roll back the claim so the entry stays UN-reverted and
      // a later pass can retry it (the claim only existed to guard the dispatch).
      await this.storage.autonomyAudit.unmarkReverted(entry.auditId);
      const message = describeError(error);
      this.recordDevDiagnostic({
        level: "warn",
        category: "autonomy",
        event: "autonomy_revert_entry_failed",
        message: "failed to revert one autonomy audit entry; continuing with the rest",
        context: { auditId: entry.auditId, kind: entry.kind, targetKey: entry.targetKey, error: message },
      });
      return { ...base, status: "failed", error: message };
    }
  }

  /**
   * Dispatch to the kind's restore callback. Returns true when a restore was
   * applied, false when there was nothing to restore (callbacks that cannot
   * report that return true). Throws are surfaced to {@link revertOne}.
   */
  private async dispatchRestore(ref: AutonomyAuditRestoreRef): Promise<boolean> {
    switch (ref.kind) {
      case "skill_revision":
        await this.handlers.restoreSkillRevision(ref.snapshotRef);
        return true;
      case "operator_profile":
      case "memory":
        await this.handlers.restoreOperatorProfile(ref.priorSnapshot);
        return true;
      case "curator_archive":
        return await this.handlers.restoreCuratorArchive(ref.skillId);
      case "tune":
        await this.handlers.revertTune(ref.tuneId);
        return true;
      default:
        return assertNever(ref);
    }
  }

  private async buildAuditSummary(recentLimit: number): Promise<AutonomyAuditSummary> {
    const [counts, recent] = await Promise.all([
      this.storage.autonomyAudit.countByKind(),
      this.storage.autonomyAudit.listRecent(recentLimit),
    ]);
    const byKind = AUTONOMY_AUDIT_KINDS.map((kind) => {
      const found = counts.find((c) => c.kind === kind);
      return { kind, total: found?.total ?? 0, reverted: found?.reverted ?? 0 };
    });
    const totalEntries = byKind.reduce((sum, k) => sum + k.total, 0);
    const revertedEntries = byKind.reduce((sum, k) => sum + k.reverted, 0);
    return {
      totalEntries,
      unrevertedEntries: totalEntries - revertedEntries,
      byKind,
      recent: recent.map((entry) => redactStructuredSecrets(entry).value),
    };
  }
}

/** A skill file that didn't exist before the change is deleted by its restore. */
function createdItsTarget(ref: AutonomyAuditRestoreRef): boolean {
  if (ref.kind !== "skill_revision") return false;
  const snapshotRef = ref.snapshotRef as { metadata?: { snapshot?: { existed?: unknown } } } | undefined;
  return snapshotRef?.metadata?.snapshot?.existed === false;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertNever(value: never): never {
  throw new Error(`Unhandled autonomy audit restore kind: ${JSON.stringify(value)}`);
}
