import type { StandingMemoryContext } from "./chat-learning-memory-manifest.js";
/**
 * Operator profile service (P2-S4b).
 *
 * Owns the cross-session operator profile: a durable, workspace-scoped model of
 * the operator's standing preferences, recurring goals, and constraints. It is
 * GoatCitadel's "deepening model of who you are" — persisted across sessions and
 * injected once per session as a frozen, compact USER.md-style snapshot (the
 * `memoryDigest` of the P0-A base prompt).
 *
 * Three responsibilities:
 *   - {@link OperatorProfileService.ensureOperatorProfile} — lazily create the
 *     profile and stamp its id onto `WorkspacePrefs.operatorProfileId`.
 *   - {@link OperatorProfileService.composeFrozenProfileDigest} — build the frozen
 *     snapshot, cached by `workspaceId + revision` so it is byte-stable within a
 *     session (it does not bust the P0-A cache prefix mid-session) and cheap
 *     (no model call on the hot path). Secrets are always stripped.
 *   - {@link OperatorProfileService.recordOperatorProfileFacts} — durable,
 *     cross-session write routed through the memory write gate: secrets blocked,
 *     agent-proposed facts stay proposed unless full autonomy is on, and the
 *     prior revision is snapshotted for rollback.
 *
 * Safety: profile injection is read-only; writes are reversible (prior snapshot
 * captured); secrets are blocked regardless of autonomy; auto-apply respects the
 * master autonomy kill switch (`autonomyV1Disabled`).
 */
import type {
  MemoryLearningRecord,
  MemoryWriteAuthority,
  OperatorProfileFact,
  OperatorProfileRecord,
} from "@goatcitadel/contracts";
import {
  ConflictError,
  memoryClaimKey,
  MAX_OPERATOR_PROFILE_FACT_LENGTH,
  MAX_OPERATOR_PROFILE_FACTS,
  MAX_OPERATOR_PROFILE_SUMMARY_LENGTH,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage, OperatorProfileWriteResult } from "@goatcitadel/storage";
import { createOperatorProfileId } from "@goatcitadel/storage";
import { MemoryWriteGateService } from "./memory-write-gate-service.js";
import { describeWorkPassportFacts, WORK_PASSPORT_SOURCE_PREFIX } from "./work-passport-facts.js";

type OperatorProfileStorage = Pick<Storage, "operatorProfiles" | "workspaces">;

export interface OperatorProfileServiceDeps {
  readTrustedLearnings?: (workspaceId: string) => Promise<MemoryLearningRecord[]>;
  storage: OperatorProfileStorage;
  /** Reuse the master autonomy kill switch (`autonomyV1Disabled`). */
  isFeatureEnabled(flag: string): boolean | Promise<boolean>;
  /** Optional injectable gate (defaults to a fresh stateless instance). */
  memoryWriteGate?: MemoryWriteGateService;
  /** Optional clock for deterministic tests. */
  now?: () => string;
}

export interface RecordOperatorProfileFactsInput {
  facts: OperatorProfileFact[];
  /** Defaults to `agent_proposed` (the S1 fork / extraction path). */
  authority?: MemoryWriteAuthority;
}

export interface RecordOperatorProfileFactsResult {
  /** The profile after the write (unchanged on a fully-blocked/empty write). */
  record: OperatorProfileRecord;
  /** `applied` ⇒ persisted now; `proposed` ⇒ held pending review (not persisted). */
  outcome: "applied" | "proposed";
  /** Facts dropped because they tripped the secret block. */
  blockedFacts: OperatorProfileFact[];
  /** Snapshot of the profile before this write, when a write actually applied. */
  priorSnapshot?: OperatorProfileRecord;
  /** Facts being held for review when `outcome === "proposed"`. */
  proposedFacts?: OperatorProfileFact[];
}

export interface ReplaceOperatorProfileFactsInput {
  /** Namespace owned by the caller, for example `work-passport:`. */
  sourceRefPrefix: string;
  facts: OperatorProfileFact[];
  /** Throws when the stored profile isn't what the caller's change began from. Asked again before every try. */
  assertExpected?: (stored: OperatorProfileRecord) => void;
}

/** How often a change is worked out again because somebody else saved the profile meanwhile. */
const MAX_PROFILE_SAVE_TRIES = 20;

/** The digest a chat starts with, and whether it may support an answer about an earlier chat. */
export interface FrozenOperatorProfile extends StandingMemoryContext {
  /** False when it holds only Your work: what people write about their own work says nothing about earlier chats. */
  holdsRecallEvidence: boolean;
}

interface CachedDigest {
  revision: string;
  digest: string;
  sources: StandingMemoryContext["sources"];
  holdsRecallEvidence: boolean;
}

export class OperatorProfileService {
  private readonly storage: OperatorProfileStorage;
  private readonly isFeatureEnabled: (flag: string) => boolean | Promise<boolean>;
  private readonly gate: MemoryWriteGateService;
  private readonly now: () => string;
  private readonly readTrustedLearnings?: OperatorProfileServiceDeps["readTrustedLearnings"];
  /** Frozen-digest cache keyed by workspaceId → {revision, digest}. */
  private readonly digestCache = new Map<string, CachedDigest>();

  public constructor(deps: OperatorProfileServiceDeps) {
    this.storage = deps.storage;
    this.isFeatureEnabled = deps.isFeatureEnabled;
    this.gate = deps.memoryWriteGate ?? new MemoryWriteGateService();
    this.now = deps.now ?? (() => new Date().toISOString());
    this.readTrustedLearnings = deps.readTrustedLearnings;
  }

  /**
   * Ensure a profile exists for the workspace and that
   * `WorkspacePrefs.operatorProfileId` points at it. Idempotent. Returns the
   * profile record. First use creates an empty profile (revision 1) and stamps
   * its id onto the workspace prefs.
   */
  public async ensureOperatorProfile(workspaceId: string): Promise<OperatorProfileRecord> {
    const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
    const workspace = await this.storage.workspaces.find(normalizedWorkspaceId);
    const stampedId = workspace?.workspacePrefs?.operatorProfileId;

    if (stampedId) {
      const existing = await this.storage.operatorProfiles.get(stampedId);
      if (existing) {
        return existing;
      }
      // Prefs point at a missing profile (e.g. partial restore) — recreate under
      // the stamped id so the pointer stays valid.
      return await this.storage.operatorProfiles.createIfMissing(
        { operatorProfileId: stampedId, workspaceId: normalizedWorkspaceId },
        this.now(),
      );
    }

    // No pointer yet. Reuse a profile already keyed to this workspace if present,
    // else create a fresh one; then stamp the id onto prefs (when the workspace exists).
    const byWorkspace = await this.storage.operatorProfiles.getByWorkspace(normalizedWorkspaceId);
    const profile =
      byWorkspace ??
      (await this.storage.operatorProfiles.createIfMissing(
        { operatorProfileId: createOperatorProfileId(), workspaceId: normalizedWorkspaceId },
        this.now(),
      ));
    await this.stampOperatorProfileId(normalizedWorkspaceId, profile.operatorProfileId);
    return profile;
  }

  /**
   * Compose the frozen, compact USER.md-style digest for the workspace. Cached by
   * `workspaceId + revision` so it is byte-stable for a session and recomputed
   * only when the profile changes. Returns `undefined` when there is nothing
   * useful to inject (no summary and no facts). Secrets are always stripped.
   */
  public async composeFrozenProfileDigest(
    workspaceId: string,
    options: { includeLearnings?: boolean } = {},
  ): Promise<string | undefined> {
    return (await this.composeFrozenProfileContext(workspaceId, options))?.instruction;
  }

  public async composeFrozenProfileContext(
    workspaceId: string,
    options: { includeLearnings?: boolean } = {},
  ): Promise<FrozenOperatorProfile | undefined> {
    const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
    const storedProfile = await this.readProfile(normalizedWorkspaceId);
    const learnings = (
      options.includeLearnings === false ? [] : ((await this.readTrustedLearnings?.(normalizedWorkspaceId)) ?? [])
    ).filter(
      (record) =>
        /^[a-f0-9]{64}$/u.test(record.sourceHash ?? "") &&
        record.workspaceId === normalizedWorkspaceId &&
        record.status === "trusted" &&
        record.type === "operator_preference" &&
        (!record.claim || record.claim.identity.scope.kind === "workspace"),
    );
    if (!storedProfile && !learnings.length) return undefined;
    const claimed = new Set(
      learnings.filter((record) => record.claim).map((record) => memoryClaimKey(normalizedWorkspaceId, record.claim!)),
    );
    const profile: OperatorProfileRecord = {
      operatorProfileId: storedProfile?.operatorProfileId ?? "derived",
      workspaceId: normalizedWorkspaceId,
      summary: storedProfile?.summary ?? "",
      revision: storedProfile?.revision ?? 0,
      createdAt: storedProfile?.createdAt ?? "",
      updatedAt: storedProfile?.updatedAt ?? "",
      facts: [
        ...learnings.map((record) => ({
          kind: "preference" as const,
          content: record.insight,
          confidence: record.confidence,
          sourceRef: `memory_learning:${record.learningId} sha256:${record.sourceHash}`,
          claim: record.claim,
        })),
        ...(storedProfile?.facts ?? []).filter(
          (fact) => !fact.claim || !claimed.has(memoryClaimKey(normalizedWorkspaceId, fact.claim)),
        ),
      ],
    };
    const revision = JSON.stringify([
      profile.revision,
      learnings.map((record) => [record.learningId, record.sourceHash, record.insight]),
    ]);

    const cached = this.digestCache.get(normalizedWorkspaceId);
    if (cached && cached.revision === revision) {
      return frozenProfileFrom(cached);
    }

    const digest = renderFrozenProfileDigest(profile, this.gate);
    const sources = learnings
      .filter((record) => digest.includes(`[memory_learning:${record.learningId} sha256:${record.sourceHash}]`))
      .map((record) => ({ learningId: record.learningId, sourceHash: record.sourceHash! }));
    const besidesYourWork = profile.facts.filter((fact) => !fact.sourceRef?.startsWith(WORK_PASSPORT_SOURCE_PREFIX));
    const holdsRecallEvidence = Boolean(renderFrozenProfileDigest({ ...profile, facts: besidesYourWork }, this.gate));
    const composed: CachedDigest = { revision, digest, sources, holdsRecallEvidence };
    this.digestCache.set(normalizedWorkspaceId, composed);
    return frozenProfileFrom(composed);
  }

  /**
   * Durable cross-session write of operator facts, gated for safety.
   *
   * Secrets are always blocked (dropped from the write). With full autonomy on
   * (master kill switch `autonomyV1Disabled` off) an agent-proposed write
   * auto-applies — still snapshotted + secret-filtered. With autonomy off the
   * write is held as `proposed` and NOT persisted. Trusted/operator authorities
   * always apply. Every applied write captures the prior revision for rollback.
   */
  public async recordOperatorProfileFacts(
    workspaceId: string,
    input: RecordOperatorProfileFactsInput,
  ): Promise<RecordOperatorProfileFactsResult> {
    const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
    const authority: MemoryWriteAuthority = input.authority ?? "agent_proposed";
    const profile = await this.ensureOperatorProfile(normalizedWorkspaceId);

    const accepted: OperatorProfileFact[] = [];
    const blockedFacts: OperatorProfileFact[] = [];
    let anyProposed = false;
    for (const fact of normalizeFacts(input.facts)) {
      const decision = this.gate.evaluate({ authority, content: fact.content });
      if (decision.decision === "blocked") {
        blockedFacts.push(fact);
        continue;
      }
      if (decision.decision === "proposed") {
        anyProposed = true;
        continue;
      }
      accepted.push(fact);
    }

    // The gate forces agent writes to `proposed` unless authority is trusted. Under
    // full autonomy we may apply them anyway (snapshotted + secret-filtered); with
    // autonomy off they stay proposed and unpersisted.
    const fullAutonomy = !(await this.isFeatureEnabled("autonomyV1Disabled"));
    const applyProposed = anyProposed && fullAutonomy;
    const factsToApply = applyProposed
      ? [...accepted, ...this.filterSecretsForAutoApply(input.facts, blockedFacts)]
      : accepted;

    if (factsToApply.length === 0) {
      // Exclude blocked facts by CONTENT: `normalizeFacts` returns fresh objects
      // each call, so a reference check against `blockedFacts` never matches and
      // would leak a blocked (secret) fact into `proposedFacts`.
      const blockedContents = new Set(blockedFacts.map((fact) => fact.content));
      const proposedFacts = anyProposed
        ? normalizeFacts(input.facts).filter((fact) => !blockedContents.has(fact.content))
        : [];
      return {
        record: profile,
        outcome: proposedFacts.length > 0 ? "proposed" : "applied",
        blockedFacts,
        ...(proposedFacts.length > 0 ? { proposedFacts } : {}),
      };
    }

    const write = await this.saveOverStored(normalizedWorkspaceId, profile, (stored) => ({
      facts: mergeFacts(stored.facts, factsToApply),
    }));

    return {
      record: write.record,
      outcome: "applied",
      blockedFacts,
      ...(write.priorSnapshot ? { priorSnapshot: write.priorSnapshot } : {}),
    };
  }

  /** Read the current profile without creating or stamping one. */
  public async findOperatorProfile(workspaceId: string): Promise<OperatorProfileRecord | undefined> {
    return await this.readProfile(normalizeWorkspaceId(workspaceId));
  }

  /**
   * Replace one explicitly operator-managed fact namespace while preserving all
   * other profile facts. This is a trusted UI path, not a learned-memory path:
   * secrets still fail closed and the prior revision remains recoverable.
   */
  public async replaceOperatorManagedFacts(
    workspaceId: string,
    input: ReplaceOperatorProfileFactsInput,
  ): Promise<RecordOperatorProfileFactsResult> {
    const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
    const prefix = input.sourceRefPrefix.trim();
    if (!prefix || prefix.length > 80) {
      throw new Error("Operator-managed fact namespace is invalid.");
    }
    const profile = await this.ensureOperatorProfile(normalizedWorkspaceId);
    const accepted: OperatorProfileFact[] = [];
    const blockedFacts: OperatorProfileFact[] = [];
    for (const fact of normalizeFacts(input.facts)) {
      if (!fact.sourceRef?.startsWith(prefix)) {
        throw new Error(`Operator-managed fact source must start with ${prefix}.`);
      }
      if (!this.isOperatorFactSafe(fact)) {
        blockedFacts.push(fact);
      } else {
        accepted.push(fact);
      }
    }
    if (blockedFacts.length > 0) {
      return { record: profile, outcome: "applied", blockedFacts };
    }
    const write = await this.saveOverStored(normalizedWorkspaceId, profile, (stored) => {
      input.assertExpected?.(stored);
      const preserved = stored.facts.filter((fact) => !fact.sourceRef?.startsWith(prefix));
      if (preserved.length + accepted.length > MAX_OPERATOR_PROFILE_FACTS) {
        throw new Error("Operator profile is full; remove an existing fact before configuring this feature.");
      }
      return { facts: [...preserved, ...accepted] };
    });
    return {
      record: write.record,
      outcome: "applied",
      blockedFacts: [],
      ...(write.priorSnapshot ? { priorSnapshot: write.priorSnapshot } : {}),
    };
  }

  /** Replace the prose summary (trusted path, e.g. the S1 fork). Snapshotted. */
  public async setOperatorProfileSummary(
    workspaceId: string,
    summary: string,
  ): Promise<RecordOperatorProfileFactsResult> {
    const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
    const profile = await this.ensureOperatorProfile(normalizedWorkspaceId);
    const decision = this.gate.evaluate({ authority: "trusted_lifecycle", content: summary });
    if (decision.decision === "blocked") {
      return { record: profile, outcome: "applied", blockedFacts: [] };
    }
    const write = await this.saveOverStored(normalizedWorkspaceId, profile, () => ({
      summary: clampText(summary, MAX_OPERATOR_PROFILE_SUMMARY_LENGTH),
    }));
    return {
      record: write.record,
      outcome: "applied",
      blockedFacts: [],
      ...(write.priorSnapshot ? { priorSnapshot: write.priorSnapshot } : {}),
    };
  }

  /** Restore a captured snapshot (global "revert autonomous changes" support). */
  public async restoreOperatorProfileSnapshot(snapshot: OperatorProfileRecord): Promise<OperatorProfileRecord> {
    const restored = await this.storage.operatorProfiles.restore(snapshot, this.now());
    this.digestCache.delete(normalizeWorkspaceId(restored.workspaceId));
    return restored;
  }

  /**
   * Works a change out from the stored profile and saves it over that same revision only. When somebody else saved
   * meanwhile, it is worked out again from what they saved, so neither change is lost.
   */
  private async saveOverStored(
    workspaceId: string,
    stored: OperatorProfileRecord,
    change: (stored: OperatorProfileRecord) => Partial<Pick<OperatorProfileRecord, "summary" | "facts">>,
  ): Promise<OperatorProfileWriteResult> {
    let current = stored;
    for (let attempt = 1; ; attempt += 1) {
      const { operatorProfileId, summary, facts, revision } = current;
      const input = { operatorProfileId, workspaceId, summary, facts, ...change(current), expectedRevision: revision };
      try {
        const write = await this.storage.operatorProfiles.upsertCapturingPrior(input, this.now());
        // The revision changed, so the digest kept for this workspace is out of date.
        this.digestCache.delete(workspaceId);
        return write;
      } catch (error) {
        if (!(error instanceof ConflictError) || attempt >= MAX_PROFILE_SAVE_TRIES) {
          throw error;
        }
        current = await this.ensureOperatorProfile(workspaceId);
      }
    }
  }

  private async readProfile(workspaceId: string): Promise<OperatorProfileRecord | undefined> {
    const stampedId = (await this.storage.workspaces.find(workspaceId))?.workspacePrefs?.operatorProfileId;
    if (stampedId) {
      const byId = await this.storage.operatorProfiles.get(stampedId);
      if (byId) {
        return byId;
      }
    }
    return await this.storage.operatorProfiles.getByWorkspace(workspaceId);
  }

  private async stampOperatorProfileId(workspaceId: string, operatorProfileId: string): Promise<void> {
    const workspace = await this.storage.workspaces.find(workspaceId);
    if (!workspace) {
      // No workspace record (e.g. default-only / test fixture). The profile is
      // still keyed by workspaceId, so reads fall back to getByWorkspace.
      return;
    }
    const prefs = workspace.workspacePrefs ?? {};
    if (prefs.operatorProfileId === operatorProfileId) {
      return;
    }
    await this.storage.workspaces.update(workspaceId, {
      workspacePrefs: { ...prefs, operatorProfileId },
    });
  }

  /**
   * Under full autonomy, agent facts that the gate flagged `proposed` (not
   * blocked) are applied, but anything secret-like is still dropped — the secret
   * block is absolute regardless of autonomy.
   */
  private filterSecretsForAutoApply(
    facts: OperatorProfileFact[],
    alreadyBlocked: OperatorProfileFact[],
  ): OperatorProfileFact[] {
    // Dedup by CONTENT, not reference: `normalizeFacts` produces new objects on
    // every call, so an identity `Set(alreadyBlocked)` never matches the
    // re-normalized facts and the already-blocked exclusion would silently no-op
    // (relying entirely on the operator-authority secret re-check below).
    const blockedContents = new Set(alreadyBlocked.map((fact) => fact.content));
    const out: OperatorProfileFact[] = [];
    for (const fact of normalizeFacts(facts)) {
      if (blockedContents.has(fact.content)) {
        continue;
      }
      if (!this.isOperatorFactSafe(fact)) {
        continue;
      }
      out.push(fact);
    }
    return out;
  }

  private isOperatorFactSafe(fact: OperatorProfileFact): boolean {
    return this.gate.evaluate({ authority: "operator", content: fact.content }).decision !== "blocked";
  }
}

const FACT_KIND_LABELS: Record<OperatorProfileFact["kind"], string> = {
  preference: "Preferences",
  goal: "Goals",
  constraint: "Constraints",
  fact: "Facts",
};

const FACT_KIND_ORDER: OperatorProfileFact["kind"][] = ["preference", "goal", "constraint", "fact"];

function frozenProfileFrom({ digest, sources, holdsRecallEvidence }: CachedDigest): FrozenOperatorProfile | undefined {
  return digest
    ? { instruction: digest, sources: sources.map((source) => ({ ...source })), holdsRecallEvidence }
    : undefined;
}

/**
 * Render the frozen USER.md-style digest. Bounded length, secrets stripped, facts
 * grouped by kind. Pure (no I/O) given the profile + gate.
 */
function renderFrozenProfileDigest(profile: OperatorProfileRecord, gate: MemoryWriteGateService): string {
  const sections: string[] = [];
  const summary = profile.summary.trim();
  if (summary && gate.evaluate({ authority: "operator", content: summary }).decision !== "blocked") {
    sections.push(clampText(summary, MAX_OPERATOR_PROFILE_SUMMARY_LENGTH));
  }

  const safeFacts = describeWorkPassportFacts(
    profile.facts
      .filter((fact) => fact.content.trim())
      .filter((fact) => gate.evaluate({ authority: "operator", content: fact.content }).decision !== "blocked")
      .slice(0, MAX_OPERATOR_PROFILE_FACTS),
  );

  for (const kind of FACT_KIND_ORDER) {
    const ofKind = safeFacts.filter((fact) => fact.kind === kind);
    if (ofKind.length === 0) {
      continue;
    }
    const lines = ofKind.map(
      (fact) =>
        `- ${clampText(fact.content.trim(), MAX_OPERATOR_PROFILE_FACT_LENGTH)}${/^memory_learning:[a-zA-Z0-9_-]{1,100}(?: sha256:[a-f0-9]{64})?$/.test(fact.sourceRef ?? "") ? ` [${fact.sourceRef}]` : ""}`,
    );
    sections.push(`${FACT_KIND_LABELS[kind]}:\n${lines.join("\n")}`);
  }

  if (sections.length === 0) {
    return "";
  }
  return ["Operator profile (durable; persists across sessions):", ...sections].join("\n\n");
}

function normalizeFacts(facts: OperatorProfileFact[]): OperatorProfileFact[] {
  if (!Array.isArray(facts)) {
    return [];
  }
  return facts
    .filter((fact) => fact && typeof fact.content === "string" && fact.content.trim())
    .map((fact) => ({
      kind: fact.kind,
      content: clampText(fact.content.trim(), MAX_OPERATOR_PROFILE_FACT_LENGTH),
      confidence: clamp01(fact.confidence),
      ...(typeof fact.sourceRef === "string" && fact.sourceRef.trim() ? { sourceRef: fact.sourceRef } : {}),
    }));
}

/**
 * Merge new facts into existing ones: dedupe on (kind, normalized content),
 * preferring the higher confidence; keep newest-first and bound the total.
 */
function mergeFacts(existing: OperatorProfileFact[], incoming: OperatorProfileFact[]): OperatorProfileFact[] {
  const byKey = new Map<string, OperatorProfileFact>();
  const keyOf = (fact: OperatorProfileFact): string => `${fact.kind}::${fact.content.trim().toLowerCase()}`;
  // Incoming first so new facts win order; existing fills in the rest.
  for (const fact of [...incoming, ...existing]) {
    if (!fact.content.trim()) {
      continue;
    }
    const key = keyOf(fact);
    const prior = byKey.get(key);
    if (!prior) {
      byKey.set(key, fact);
      continue;
    }
    if (fact.confidence > prior.confidence) {
      byKey.set(key, { ...prior, confidence: fact.confidence });
    }
  }
  return [...byKey.values()].slice(0, MAX_OPERATOR_PROFILE_FACTS);
}

function clampText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  if (value < 0) {
    return 0;
  }
  if (value > 1) {
    return 1;
  }
  return value;
}

function normalizeWorkspaceId(workspaceId?: string): string {
  const trimmed = workspaceId?.trim();
  return trimmed || "default";
}
