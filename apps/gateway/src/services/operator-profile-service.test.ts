import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSqliteAsyncStorage, Storage } from "@goatcitadel/storage";
import type { OperatorProfileFact } from "@goatcitadel/contracts";
import { OperatorProfileService } from "./operator-profile-service.js";
import { MIGRATED_SNAPSHOT_WARMUP_TIMEOUT_MS, warmSqliteSchemaTemplate } from "./migrated-snapshot.test-support.js";

beforeAll(warmSqliteSchemaTemplate, MIGRATED_SNAPSHOT_WARMUP_TIMEOUT_MS);

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function createStorage(): Promise<Storage> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-operator-profile-svc-"));
  tempRoots.push(rootDir);
  return new Storage({
    dbPath: path.join(rootDir, "runtime.sqlite"),
    transcriptsDir: path.join(rootDir, "transcripts"),
    auditDir: path.join(rootDir, "audit"),
  });
}

function createService(storage: Storage, options: { autonomyDisabled?: boolean } = {}): OperatorProfileService {
  return new OperatorProfileService({
    storage: createSqliteAsyncStorage(storage),
    isFeatureEnabled: (flag) => (flag === "autonomyV1Disabled" ? Boolean(options.autonomyDisabled) : false),
  });
}

describe("OperatorProfileService.ensureOperatorProfile", () => {
  it("derives accepted standing lessons without writing profile copies and invalidates after forget", async () => {
    let records = [
      {
        learningId: "lesson-one",
        workspaceId: "A",
        type: "operator_preference",
        status: "trusted",
        insight: "Prefer concise verdicts before details",
        sourceHash: "a".repeat(64),
        confidence: 0.9,
      },
    ];
    const service = new OperatorProfileService({
      storage: {
        workspaces: { find: async () => undefined },
        operatorProfiles: { getByWorkspace: async () => undefined },
      } as never,
      isFeatureEnabled: () => true,
      readTrustedLearnings: async () => records as never,
    });
    const before = await service.composeFrozenProfileDigest("A");
    expect(before).toContain("concise verdicts");
    expect(before).toContain("memory_learning:lesson-one");
    records = [];
    expect(await service.composeFrozenProfileDigest("A")).toBeUndefined();
  });

  it("creates one profile when two ask for it at the same moment", async () => {
    const storage = await createStorage();
    const { workspaceId } = storage.workspaces.create({ name: "Acme" });
    const service = createService(storage);

    const [first, second] = await Promise.all([
      service.ensureOperatorProfile(workspaceId),
      service.ensureOperatorProfile(workspaceId),
    ]);

    expect(second.operatorProfileId).toBe(first.operatorProfileId);
    expect((await service.findOperatorProfile(workspaceId))?.operatorProfileId).toBe(first.operatorProfileId);
  });

  it("creates a profile and stamps WorkspacePrefs.operatorProfileId on first use", async () => {
    const storage = await createStorage();
    const workspace = storage.workspaces.create({ name: "Acme" });
    expect(workspace.workspacePrefs?.operatorProfileId).toBeUndefined();

    const service = createService(storage);
    const profile = await service.ensureOperatorProfile(workspace.workspaceId);

    expect(profile.operatorProfileId).toMatch(/^op_/);
    expect(profile.workspaceId).toBe(workspace.workspaceId);
    expect(profile.revision).toBe(1);

    // The id is now persisted onto the workspace prefs.
    const reloaded = storage.workspaces.get(workspace.workspaceId);
    expect(reloaded.workspacePrefs?.operatorProfileId).toBe(profile.operatorProfileId);

    // Idempotent: a second ensure returns the same profile without re-stamping.
    const again = await service.ensureOperatorProfile(workspace.workspaceId);
    expect(again.operatorProfileId).toBe(profile.operatorProfileId);
    expect(again.revision).toBe(1);
  });

  it("works without a workspace record (default fallback), keyed by workspaceId", async () => {
    const storage = await createStorage();
    const service = createService(storage);
    const profile = await service.ensureOperatorProfile("default");
    expect(profile.workspaceId).toBe("default");
    expect(storage.operatorProfiles.getByWorkspace("default")?.operatorProfileId).toBe(profile.operatorProfileId);
  });
});

describe("OperatorProfileService.recordOperatorProfileFacts", () => {
  const facts: OperatorProfileFact[] = [
    { kind: "preference", content: "Prefers metric units.", confidence: 0.9 },
    { kind: "goal", content: "Ship GoatCitadel v1.", confidence: 0.8 },
  ];

  it("auto-applies agent-proposed facts under full autonomy, snapshotting the prior revision", async () => {
    const storage = await createStorage();
    const service = createService(storage, { autonomyDisabled: false });

    const result = await service.recordOperatorProfileFacts("default", { facts });
    expect(result.outcome).toBe("applied");
    expect(result.record.facts).toHaveLength(2);
    // Prior snapshot is the empty profile created by ensure (revision 1).
    expect(result.priorSnapshot?.revision).toBe(1);
    expect(result.record.revision).toBe(2);

    const stored = storage.operatorProfiles.getByWorkspace("default");
    expect(stored?.facts.map((fact) => fact.content)).toContain("Prefers metric units.");
  });

  it("keeps what every writer saved when several save at the same moment", async () => {
    const storage = await createStorage();
    const { workspaceId } = storage.workspaces.create({ name: "Acme" });
    const service = createService(storage);
    await service.ensureOperatorProfile(workspaceId);
    const learn = (content: string) =>
      service.recordOperatorProfileFacts(workspaceId, {
        authority: "operator",
        facts: [{ kind: "fact", content, confidence: 1, sourceRef: "manual" }],
      });

    await Promise.all([
      learn("Lives in Lisbon."),
      learn("Owns a dog."),
      service.replaceOperatorManagedFacts(workspaceId, {
        sourceRefPrefix: "work-passport:",
        facts: [{ kind: "fact", content: "legal", confidence: 1, sourceRef: "work-passport:domain:legal" }],
      }),
      service.setOperatorProfileSummary(workspaceId, "Prefers short answers."),
    ]);

    const profile = await service.ensureOperatorProfile(workspaceId);
    expect(profile.summary).toBe("Prefers short answers.");
    expect(profile.facts.map((fact) => fact.content).sort()).toEqual(["Lives in Lisbon.", "Owns a dog.", "legal"]);
  });

  it("keeps agent-proposed facts as proposed (not persisted) when autonomy is off", async () => {
    const storage = await createStorage();
    const service = createService(storage, { autonomyDisabled: true });

    const result = await service.recordOperatorProfileFacts("default", { facts });
    expect(result.outcome).toBe("proposed");
    expect(result.proposedFacts).toHaveLength(2);

    // Nothing was persisted beyond the empty ensure-created profile.
    const stored = storage.operatorProfiles.getByWorkspace("default");
    expect(stored?.facts).toHaveLength(0);
    expect(stored?.revision).toBe(1);
  });

  it("always applies trusted/operator authority writes regardless of autonomy", async () => {
    const storage = await createStorage();
    const service = createService(storage, { autonomyDisabled: true });

    const result = await service.recordOperatorProfileFacts("default", { facts, authority: "operator" });
    expect(result.outcome).toBe("applied");
    expect(result.record.facts).toHaveLength(2);
  });

  it("excludes a blocked secret from proposedFacts when autonomy is off (content dedup, not reference)", async () => {
    const storage = await createStorage();
    const service = createService(storage, { autonomyDisabled: true });

    const result = await service.recordOperatorProfileFacts("default", {
      facts: [
        { kind: "fact", content: "Prefers dark mode.", confidence: 0.7 },
        { kind: "fact", content: "API key is sk-abcdef0123456789abcdef.", confidence: 0.9 },
      ],
      // Default authority (agent_proposed): non-secret facts are held as proposed.
    });

    expect(result.outcome).toBe("proposed");
    expect(result.blockedFacts).toHaveLength(1);
    // The blocked secret must NOT leak into the proposed-for-review list.
    expect(result.proposedFacts).toHaveLength(1);
    expect(result.proposedFacts?.map((fact) => fact.content)).toEqual(["Prefers dark mode."]);
    expect(JSON.stringify(result.proposedFacts)).not.toContain("sk-abcdef");
  });

  it("does not re-apply a blocked secret under full autonomy (content dedup in auto-apply)", async () => {
    const storage = await createStorage();
    const service = createService(storage, { autonomyDisabled: false });

    const result = await service.recordOperatorProfileFacts("default", {
      facts: [
        { kind: "preference", content: "Prefers metric units.", confidence: 0.9 },
        { kind: "fact", content: "Token is ghp_abcdef0123456789abcdef.", confidence: 0.9 },
      ],
      // agent_proposed → gate marks both proposed; auto-apply must still drop the secret.
    });

    expect(result.outcome).toBe("applied");
    expect(result.blockedFacts).toHaveLength(1);
    expect(result.record.facts.map((fact) => fact.content)).toEqual(["Prefers metric units."]);
    expect(JSON.stringify(result.record)).not.toContain("ghp_abcdef");
  });

  it("blocks secret-like facts even under full autonomy", async () => {
    const storage = await createStorage();
    const service = createService(storage, { autonomyDisabled: false });

    const result = await service.recordOperatorProfileFacts("default", {
      facts: [
        { kind: "fact", content: "Prefers dark mode.", confidence: 0.7 },
        { kind: "fact", content: "API key is sk-abcdef0123456789abcdef.", confidence: 0.9 },
      ],
      authority: "operator",
    });

    expect(result.blockedFacts).toHaveLength(1);
    expect(result.record.facts.map((fact) => fact.content)).toEqual(["Prefers dark mode."]);
    expect(JSON.stringify(result.record)).not.toContain("sk-abcdef");
  });
});

describe("OperatorProfileService.composeFrozenProfileDigest", () => {
  it("returns undefined when there is nothing to inject", async () => {
    const storage = await createStorage();
    const service = createService(storage);
    await service.ensureOperatorProfile("default");
    expect(await service.composeFrozenProfileDigest("default")).toBeUndefined();
  });

  it("renders a bounded USER.md-style block grouped by kind, with secrets stripped", async () => {
    const storage = await createStorage();
    const service = createService(storage);
    await service.setOperatorProfileSummary("default", "Founder who prefers terse, source-grounded answers.");
    await service.recordOperatorProfileFacts("default", {
      authority: "operator",
      facts: [
        { kind: "preference", content: "Prefers metric units.", confidence: 0.9 },
        { kind: "constraint", content: "Never email vendors without approval.", confidence: 1 },
        { kind: "goal", content: "Ship v1 by Q3.", confidence: 0.85 },
      ],
    });

    const digest = await service.composeFrozenProfileDigest("default");
    expect(digest).toBeDefined();
    expect(digest).toContain("Operator profile");
    expect(digest).toContain("Founder who prefers terse");
    expect(digest).toContain("Preferences:");
    expect(digest).toContain("- Prefers metric units.");
    expect(digest).toContain("Constraints:");
    expect(digest).toContain("Goals:");
  });

  it("is byte-stable across calls at the same revision and changes when the profile changes (cache key = revision)", async () => {
    const storage = await createStorage();
    const service = createService(storage);
    await service.recordOperatorProfileFacts("default", {
      authority: "operator",
      facts: [{ kind: "preference", content: "Prefers metric units.", confidence: 0.9 }],
    });

    const first = await service.composeFrozenProfileDigest("default");
    const second = await service.composeFrozenProfileDigest("default");
    expect(first).toBe(second);

    // A new write bumps the revision and busts the cache.
    await service.recordOperatorProfileFacts("default", {
      authority: "operator",
      facts: [{ kind: "goal", content: "Ship v1.", confidence: 0.8 }],
    });
    const third = await service.composeFrozenProfileDigest("default");
    expect(third).not.toBe(first);
    expect(third).toContain("Goals:");
  });

  it("strips a secret that somehow landed in a stored summary before rendering", async () => {
    const storage = await createStorage();
    const service = createService(storage);
    const profile = await service.ensureOperatorProfile("default");
    // Simulate a tainted summary written directly to storage (defense in depth).
    storage.operatorProfiles.upsert({
      operatorProfileId: profile.operatorProfileId,
      workspaceId: "default",
      summary: "password=hunter2 is the operator login.",
      facts: [{ kind: "preference", content: "Prefers metric units.", confidence: 0.9 }],
    });
    const digest = await service.composeFrozenProfileDigest("default");
    expect(digest).toBeDefined();
    expect(digest).not.toContain("hunter2");
    expect(digest).toContain("Prefers metric units.");
  });
});

describe("OperatorProfileService.restoreOperatorProfileSnapshot", () => {
  it("restores a captured snapshot and re-bumps the revision", async () => {
    const storage = await createStorage();
    const service = createService(storage);
    await service.recordOperatorProfileFacts("default", {
      authority: "operator",
      facts: [{ kind: "preference", content: "Original preference.", confidence: 0.9 }],
    });
    const write = await service.recordOperatorProfileFacts("default", {
      authority: "operator",
      facts: [{ kind: "goal", content: "New goal.", confidence: 0.8 }],
    });
    expect(write.priorSnapshot).toBeDefined();

    const restored = await service.restoreOperatorProfileSnapshot(write.priorSnapshot!);
    expect(restored.facts.map((fact) => fact.content)).toEqual(["Original preference."]);
    expect(restored.revision).toBeGreaterThan(write.record.revision);
  });
});
