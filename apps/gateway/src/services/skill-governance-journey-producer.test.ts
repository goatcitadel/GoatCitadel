import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConflictError } from "@goatcitadel/contracts";
import { Storage, createSqliteAsyncStorage } from "@goatcitadel/storage";
import {
  buildCapabilityLifecycleApprovalBinding,
  buildCapabilityLifecycleApprovalPayload,
  buildSkillLifecycleApprovalBinding,
  buildSkillLifecycleApprovalPayload,
  buildSkillLifecycleRequestSha256,
  CapabilityLifecycleApplyError,
  createSkillGovernedLifecycleRepository,
  deriveCapabilityLifecycleApprovalId,
  deriveSkillLifecycleApprovalId,
  isSkillGovernanceSystemAuthority,
  mintSkillGovernanceSystemAuthority,
  parseCapabilityLifecycleApprovalBinding,
  parseSkillLifecycleApprovalBinding,
  parseSkillLifecycleRequestEnvelope,
  persistApprovedCapabilityCandidateEvidence,
  persistApprovedSkillIntegrityReactivationEvidence,
  persistApprovedSkillStateEvidence,
  persistCapabilityProposalCreatedEvidence,
  persistCapabilitySystemRevokeEvidence,
  persistSkillSystemDisableEvidence,
  SKILL_GOVERNANCE_SYSTEM_ACTOR_ID,
  SkillLifecycleApplyError,
  supersedeSkillLifecycleApprovalBinding,
} from "./skill-governance-journey-producer.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function createStorage(): Storage {
  const storage = storages.open({ transcriptsDir: ".", auditDir: "." });
  cleanups.push(() => storage.close());
  return storage;
}

function skillBinding(overrides?: { mutation?: unknown; expectedState?: unknown }) {
  return buildSkillLifecycleApprovalBinding({
    subjectKind: "skill",
    subjectId: "skill-alpha",
    action: "skill_state_set",
    mutation: overrides?.mutation ?? { state: "enabled", note: null },
    expectedState: overrides?.expectedState ?? { state: "disabled", revision: 3 },
  });
}

describe("skill governance producer approval identity", () => {
  it("derives one deterministic payload-hash UUID per exact request AND exact reviewed state", () => {
    const binding = skillBinding();
    const approvalId = deriveSkillLifecycleApprovalId(binding);
    expect(approvalId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(deriveSkillLifecycleApprovalId(binding)).toBe(approvalId);
    // A different reviewed state is a DIFFERENT approval identity.
    expect(deriveSkillLifecycleApprovalId(skillBinding({ expectedState: { state: "sleep", revision: 3 } }))).not.toBe(
      approvalId,
    );
    // A different mutation is a DIFFERENT approval identity.
    expect(deriveSkillLifecycleApprovalId(skillBinding({ mutation: { state: "sleep", note: null } }))).not.toBe(
      approvalId,
    );
  });

  it("derives distinct deterministic capability approval identities per action and state", () => {
    const promote = buildCapabilityLifecycleApprovalBinding({
      subjectId: "candidate-1",
      action: "candidate_promoted",
      mutation: { versionId: "v1" },
      expectedState: { versionsSha256: "a".repeat(64), revision: 2 },
    });
    const approvalId = deriveCapabilityLifecycleApprovalId(promote);
    expect(approvalId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const revoke = buildCapabilityLifecycleApprovalBinding({
      subjectId: "candidate-1",
      action: "candidate_revoked",
      mutation: { versionId: "v1" },
      expectedState: { versionsSha256: "a".repeat(64), revision: 2 },
    });
    expect(deriveCapabilityLifecycleApprovalId(revoke)).not.toBe(approvalId);
  });

  it("same approval identity with different payload material conflicts in the approvals owner", () => {
    const storage = createStorage();
    const binding = skillBinding();
    const approvalId = deriveSkillLifecycleApprovalId(binding);
    const create = (requesterId: string) =>
      storage.approvals.createDeterministicDetachedWithTtlDuration(
        {
          approvalId,
          kind: "skill.lifecycle",
          riskLevel: "danger",
          payload: buildSkillLifecycleApprovalPayload({
            binding,
            requesterId,
            mutation: { state: "enabled", note: null },
          }),
          preview: { title: "Skill approval" },
        },
        60_000,
      );
    const first = create("operator-one");
    expect(first.created).toBe(true);
    const replay = create("operator-one");
    expect(replay.created).toBe(false);
    expect(replay.approval.approvalId).toBe(approvalId);
    expect(() => create("operator-two")).toThrow();
  });

  it("round-trips the immutable request envelope and rejects malformed payload shapes", () => {
    const binding = skillBinding();
    const payload = buildSkillLifecycleApprovalPayload({
      binding,
      requesterId: "operator-one",
      mutation: { state: "enabled", note: null },
    });
    expect(parseSkillLifecycleRequestEnvelope(payload)).toMatchObject({
      requesterId: "operator-one",
      mutation: { state: "enabled", note: null },
    });
    expect(parseSkillLifecycleApprovalBinding(payload.skillLifecycle)).toEqual(binding);
    expect(parseSkillLifecycleRequestEnvelope({})).toBeUndefined();
    expect(parseSkillLifecycleRequestEnvelope({ request: { requesterId: "x" } })).toBeUndefined();
    expect(
      parseSkillLifecycleRequestEnvelope({
        request: { schemaVersion: "wrong", requesterId: "x", mutation: {} },
      }),
    ).toBeUndefined();
    expect(
      parseSkillLifecycleRequestEnvelope({
        request: {
          schemaVersion: "goatcitadel.skill-lifecycle-request-envelope.v1",
          requesterId: "x",
          mutation: {},
          extra: 1,
        },
      }),
    ).toBeUndefined();
    expect(parseSkillLifecycleApprovalBinding({ ...binding, scopeKind: "workspace" })).toBeUndefined();
    expect(parseSkillLifecycleApprovalBinding({ ...binding, extra: true })).toBeUndefined();
  });

  it("keeps the id of an approval made before the change", () => {
    const binding = skillBinding();
    // Pinned from the derivation before `supersedesApprovalId` existed: a first request keeps its old id and bytes.
    expect(deriveSkillLifecycleApprovalId(binding)).toBe("ad57f4f5-c2df-3dd0-0b04-4899ec135ad8");
    expect(deriveSkillLifecycleApprovalId({ ...binding, supersedesApprovalId: undefined })).toBe(
      "ad57f4f5-c2df-3dd0-0b04-4899ec135ad8",
    );
    expect(binding).not.toHaveProperty("supersedesApprovalId");
    const payload = buildSkillLifecycleApprovalPayload({
      binding,
      requesterId: "operator-one",
      mutation: { state: "enabled", note: null },
    });
    expect(payload.skillLifecycle).not.toHaveProperty("supersedesApprovalId");
  });

  it("derives a fresh id for asking again, linked to the declined approval", () => {
    const binding = skillBinding();
    const declinedId = deriveSkillLifecycleApprovalId(binding);
    const again = supersedeSkillLifecycleApprovalBinding(binding, declinedId);
    expect(again).toEqual({ ...binding, supersedesApprovalId: declinedId });
    const freshId = deriveSkillLifecycleApprovalId(again);
    expect(freshId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(freshId).not.toBe(declinedId);
    // The link is identity material: each declined approval leads to its own next one.
    expect(deriveSkillLifecycleApprovalId(supersedeSkillLifecycleApprovalBinding(binding, freshId))).not.toBe(freshId);
    expect(deriveSkillLifecycleApprovalId(again)).toBe(freshId);
    // The stored payload carries the link, so the executor re-derives the same id.
    const payload = buildSkillLifecycleApprovalPayload({
      binding: again,
      requesterId: "operator-one",
      mutation: { state: "enabled", note: null },
    });
    const parsed = parseSkillLifecycleApprovalBinding(payload.skillLifecycle);
    expect(parsed).toEqual(again);
    expect(deriveSkillLifecycleApprovalId(parsed!)).toBe(freshId);
  });

  it("refuses a binding whose supersedesApprovalId is not a canonical id", () => {
    const binding = skillBinding();
    // A canonical id is accepted…
    expect(parseSkillLifecycleApprovalBinding({ ...binding, supersedesApprovalId: "approval-1" })).toEqual({
      ...binding,
      supersedesApprovalId: "approval-1",
    });
    // …and anything else fails closed.
    for (const supersedesApprovalId of ["", " padded-id", "padded-id ", "x".repeat(257), 42, null, {}]) {
      expect(parseSkillLifecycleApprovalBinding({ ...binding, supersedesApprovalId })).toBeUndefined();
    }
    expect(() => supersedeSkillLifecycleApprovalBinding(binding, " padded-id")).toThrow(
      /superseded approval ID is invalid/,
    );
    expect(() => supersedeSkillLifecycleApprovalBinding(binding, "")).toThrow(/superseded approval ID is invalid/);
  });

  it("round-trips a changed skill's approval binding through its payload, parse and hash", () => {
    const mutation = {
      skillId: "workspace:meeting-notes",
      manifestVersion: "goatcitadel.skill-tree.v1",
      treeSha256: "e".repeat(64),
      fileCount: 2,
      totalBytes: 512,
    };
    const binding = buildSkillLifecycleApprovalBinding({
      subjectKind: "skill",
      subjectId: "workspace:meeting-notes",
      action: "skill_integrity_reactivate",
      mutation,
      expectedState: { lifecycleState: "candidate", treeSha256: "e".repeat(64) },
    });
    const payload = buildSkillLifecycleApprovalPayload({ binding, requesterId: "operator-one", mutation });

    const parsed = parseSkillLifecycleApprovalBinding(payload.skillLifecycle);
    expect(parsed).toEqual(binding);
    expect(deriveSkillLifecycleApprovalId(parsed!)).toBe(deriveSkillLifecycleApprovalId(binding));
    expect(parseSkillLifecycleRequestEnvelope(payload)).toMatchObject({ requesterId: "operator-one", mutation });
    expect(
      buildSkillLifecycleRequestSha256({
        subjectKind: parsed!.subjectKind,
        subjectId: parsed!.subjectId,
        action: parsed!.action,
        mutation: parseSkillLifecycleRequestEnvelope(payload)!.mutation,
      }),
    ).toBe(binding.requestSha256);
    // A different action over the same request and state is a different approval.
    expect(deriveSkillLifecycleApprovalId(binding)).not.toBe(
      deriveSkillLifecycleApprovalId({ ...binding, action: "skill_state_set" }),
    );
    expect(parseSkillLifecycleApprovalBinding({ ...binding, action: "skill_integrity_reset" })).toBeUndefined();
  });

  it("fail-closed parses the capability binding", () => {
    const binding = buildCapabilityLifecycleApprovalBinding({
      subjectId: "candidate-1",
      action: "candidate_rolled_back",
      mutation: { targetVersionId: "v0" },
      expectedState: { versionsSha256: "b".repeat(64), revision: 5 },
    });
    const payload = buildCapabilityLifecycleApprovalPayload({
      binding,
      requesterId: "operator-one",
      mutation: { targetVersionId: "v0" },
    });
    expect(parseCapabilityLifecycleApprovalBinding(payload.capabilityLifecycle)).toEqual(binding);
    expect(parseCapabilityLifecycleApprovalBinding({ ...binding, action: "candidate_activated" })).toBeUndefined();
    expect(parseCapabilityLifecycleApprovalBinding({ ...binding, subjectId: 42 })).toBeUndefined();
  });
});

describe("governed skill/capability evidence writes", () => {
  const authority = {
    approvalId: "0adf1111-2222-3333-4444-555566667777",
    actorId: "operator-resolver",
    requesterId: "operator-requester",
    occurredAt: "2026-07-23T00:00:00.000Z",
    requestSha256: "c".repeat(64),
    expectedStateSha256: "d".repeat(64),
  };

  it("writes approved skill-state evidence transactionally and converges exact replays", async () => {
    const storage = createStorage();
    const repository = createSkillGovernedLifecycleRepository(createSqliteAsyncStorage(storage));
    const input = {
      authority,
      skillId: "skill-alpha",
      state: "enabled" as const,
      activationEventId: "activation-1",
    };
    const first = await persistApprovedSkillStateEvidence(repository, input);
    expect(first.event.operation).toBe("enabled");
    expect(first.event.approvalId).toBe(authority.approvalId);
    expect(first.event.scopeKind).toBe("global");
    expect(first.journeyEvent.approvalId).toBe(authority.approvalId);
    expect(first.journeyEvent.summary.callable).toBe(false);
    // Exact replay converges on the original stored pair.
    const replay = await persistApprovedSkillStateEvidence(repository, input);
    expect(replay.event.eventId).toBe(first.event.eventId);
    expect(replay.event.materialSha256).toBe(first.event.materialSha256);
    // The same identity with different material conflicts inside the owner.
    await expect(persistApprovedSkillStateEvidence(repository, { ...input, state: "sleep" as const })).rejects.toThrow(
      ConflictError,
    );
  });

  it("writes a changed skill's approved files as evidence, with the old and new hashes, and converges replays", async () => {
    const storage = createStorage();
    const repository = createSkillGovernedLifecycleRepository(createSqliteAsyncStorage(storage));
    const input = {
      authority,
      skillId: "workspace:meeting-notes",
      previousTreeSha256: "a".repeat(64),
      treeSha256: "b".repeat(64),
      activationEventId: "activation-2",
    };

    const first = await persistApprovedSkillIntegrityReactivationEvidence(repository, input);
    expect(first.event).toMatchObject({
      eventId: `skill-lifecycle:${authority.approvalId}:workspace:meeting-notes`,
      domain: "skill_state",
      operation: "enabled",
      targetKind: "skill",
      targetId: "workspace:meeting-notes",
      actorId: authority.actorId,
      actorType: "operator",
      approvalId: authority.approvalId,
      sourceKind: "skill_activation_event",
      sourceId: "activation-2",
    });
    expect(first.journeyEvent).toMatchObject({
      idempotencyKey: `skill:lifecycle:${authority.approvalId}:workspace:meeting-notes:integrity_reactivated`,
      eventType: "skill_state_lifecycle",
      action: "integrity_reactivated",
      approvalId: authority.approvalId,
      actorId: authority.actorId,
      provenance: { requesterId: authority.requesterId, requestSha256: authority.requestSha256 },
      summary: { previousTreeSha256: "a".repeat(64), treeSha256: "b".repeat(64), skillMutationObserved: true },
    });
    const replay = await persistApprovedSkillIntegrityReactivationEvidence(repository, input);
    expect(replay.event.materialSha256).toBe(first.event.materialSha256);
    // A legacy row had no hash to replace.
    const legacy = await persistApprovedSkillIntegrityReactivationEvidence(repository, {
      ...input,
      authority: { ...authority, approvalId: "0adf1111-2222-3333-4444-555566668888" },
      previousTreeSha256: null,
    });
    expect(legacy.journeyEvent.summary).toMatchObject({ previousTreeSha256: null });
    // The same identity with other files conflicts inside the owner.
    await expect(
      persistApprovedSkillIntegrityReactivationEvidence(repository, { ...input, treeSha256: "c".repeat(64) }),
    ).rejects.toThrow(ConflictError);
  });

  it("writes approved capability-candidate evidence with approval linkage", async () => {
    const storage = createStorage();
    const repository = createSkillGovernedLifecycleRepository(createSqliteAsyncStorage(storage));
    const stored = await persistApprovedCapabilityCandidateEvidence(repository, {
      authority,
      candidateId: "candidate-1",
      action: "candidate_promoted",
      selectedVersionId: "version-1",
      changedVersionIds: ["version-1", "version-0"],
    });
    expect(stored.event.operation).toBe("candidate_promoted");
    expect(stored.event.targetKind).toBe("capability_candidate");
    expect(stored.event.approvalId).toBe(authority.approvalId);
    expect(stored.journeyEvent.subjectId).toBe("candidate-1");
  });

  it("writes review-only proposal evidence as approval-free source-required governance", async () => {
    const storage = createStorage();
    const repository = createSkillGovernedLifecycleRepository(createSqliteAsyncStorage(storage));
    const stored = await persistCapabilityProposalCreatedEvidence(repository, {
      proposalId: "proposal-1",
      proposalKind: "skill",
      proposalEventId: "proposal-event-1",
      actorId: "operator",
      occurredAt: "2026-07-23T00:00:00.000Z",
    });
    expect(stored.event.operation).toBe("proposal_created");
    expect(stored.event.approvalRequired).toBe(false);
    expect(stored.event.sourceRequired).toBe(true);
    expect(stored.event.approvalId).toBeUndefined();
    expect(stored.journeyEvent.summary.callable).toBe(false);
    expect(stored.journeyEvent.summary.directPromotion).toBe(false);
  });
});

describe("module-private fail-safe authority (brand-forgery matrix)", () => {
  it("mints an unforgeable authority that JSON, spread, and prototype grafts cannot reproduce", () => {
    const authority = mintSkillGovernanceSystemAuthority();
    expect(authority.actorId).toBe(SKILL_GOVERNANCE_SYSTEM_ACTOR_ID);
    expect(isSkillGovernanceSystemAuthority(authority)).toBe(true);
    expect(() => JSON.stringify(authority)).toThrow(ConflictError);
    expect(isSkillGovernanceSystemAuthority({ actorId: SKILL_GOVERNANCE_SYSTEM_ACTOR_ID })).toBe(false);
    expect(isSkillGovernanceSystemAuthority({ ...authority })).toBe(false);
    expect(
      isSkillGovernanceSystemAuthority(
        Object.assign(Object.create(Object.getPrototypeOf(authority) as object), { actorId: authority.actorId }),
      ),
    ).toBe(false);
    expect(isSkillGovernanceSystemAuthority(undefined)).toBe(false);
    expect(isSkillGovernanceSystemAuthority(null)).toBe(false);
  });

  it("refuses fail-safe skill disable evidence for forged authorities and writes it for minted ones", async () => {
    const storage = createStorage();
    const repository = createSkillGovernedLifecycleRepository(createSqliteAsyncStorage(storage));
    const forged = { actorId: SKILL_GOVERNANCE_SYSTEM_ACTOR_ID, toJSON: () => undefined } as never;
    await expect(
      persistSkillSystemDisableEvidence(repository, {
        authority: forged,
        skillId: "skill-alpha",
        reasonCode: "curator_idle_archive",
        activationEventId: "activation-2",
        occurredAt: "2026-07-23T00:00:00.000Z",
      }),
    ).rejects.toThrow(ConflictError);

    const stored = await persistSkillSystemDisableEvidence(repository, {
      authority: mintSkillGovernanceSystemAuthority(),
      skillId: "skill-alpha",
      reasonCode: "curator_idle_archive",
      activationEventId: "activation-2",
      occurredAt: "2026-07-23T00:00:00.000Z",
    });
    expect(stored.event.operation).toBe("system_disabled");
    expect(stored.event.actorType).toBe("system");
    expect(stored.event.approvalRequired).toBe(false);
    expect(stored.journeyEvent.actorType).toBe("system");
  });

  it("refuses fail-safe capability revoke evidence for forged authorities and requires versions", async () => {
    const storage = createStorage();
    const repository = createSkillGovernedLifecycleRepository(createSqliteAsyncStorage(storage));
    await expect(
      persistCapabilitySystemRevokeEvidence(repository, {
        authority: { ...mintSkillGovernanceSystemAuthority() } as never,
        candidateId: "candidate-1",
        revokedVersionIds: ["v1"],
        reasonCode: "integrity_failure",
        occurredAt: "2026-07-23T00:00:00.000Z",
      }),
    ).rejects.toThrow(ConflictError);
    await expect(
      persistCapabilitySystemRevokeEvidence(repository, {
        authority: mintSkillGovernanceSystemAuthority(),
        candidateId: "candidate-1",
        revokedVersionIds: [],
        reasonCode: "integrity_failure",
        occurredAt: "2026-07-23T00:00:00.000Z",
      }),
    ).rejects.toThrow(ConflictError);

    const stored = await persistCapabilitySystemRevokeEvidence(repository, {
      authority: mintSkillGovernanceSystemAuthority(),
      candidateId: "candidate-1",
      revokedVersionIds: ["v1", "v0"],
      reasonCode: "integrity_failure",
      occurredAt: "2026-07-23T00:00:00.000Z",
    });
    expect(stored.event.operation).toBe("system_revoked");
    expect(stored.event.actorType).toBe("system");
  });
});

describe("apply error taxonomy", () => {
  it("exposes terminal content-free codes for both domains", () => {
    const skillError = new SkillLifecycleApplyError("skill_lifecycle_request_drift");
    expect(skillError.code).toBe("skill_lifecycle_request_drift");
    expect(skillError.name).toBe("SkillLifecycleApplyError");
    const capabilityError = new CapabilityLifecycleApplyError("capability_lifecycle_state_drift");
    expect(capabilityError.code).toBe("capability_lifecycle_state_drift");
    expect(capabilityError.name).toBe("CapabilityLifecycleApplyError");
  });
});
