import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError } from "@goatcitadel/contracts";
import {
  CandidateSkillQuarantine,
  describeCandidateQuarantine,
  listWorkspaceCandidateSkills,
} from "./candidate-skill-catalog-service.js";

const load = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());
vi.mock("./candidate-runtime-skills.js", () => ({ loadApprovedCandidateSkill: load }));
vi.mock("@goatcitadel/gateway-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@goatcitadel/gateway-core")>();
  return { ...actual, logger: { ...actual.logger, warn, info } };
});

function fixture() {
  const version = { versionId: "version-a", candidateId: "candidate-a", sourceKind: "upstream_hub" };
  const lifecycle = {
    skillId: "candidate-a",
    category: "candidate",
    lifecycleState: "approved",
    trustLabel: "reviewed",
    provenance: { workspaceId: "workspace-a" },
  };
  const loaded = { skill: { skillId: "candidate-a" }, lifecycle };
  const storage = {
    candidateSkillVersions: { listApprovedInstructions: vi.fn(async () => [version]) },
    governedLifecycleEvents: { findLatestCandidateSwitchOn: vi.fn(async () => undefined) },
    skillLifecycle: { find: vi.fn(async () => lifecycle), upsert: vi.fn() },
    skillAggregateRevisions: { ensure: vi.fn(async () => ({ revision: 3 })) },
  };
  const deps = { storage, rootDir: "fixture-root" } as unknown as Parameters<typeof listWorkspaceCandidateSkills>[0];
  load.mockResolvedValue(loaded);
  return { deps, storage, version, lifecycle, loaded };
}

describe("candidate skill catalog projection", () => {
  beforeEach(() => vi.resetAllMocks());

  it("binds approved instruction loading to the requested workspace and preserves matching projections", async () => {
    const f = fixture();
    const result = await listWorkspaceCandidateSkills(f.deps, "candidate-root", "workspace-a", new Map());
    expect(f.storage.candidateSkillVersions.listApprovedInstructions).toHaveBeenCalledWith("workspace-a", 200);
    expect(load).toHaveBeenCalledWith({
      rootDir: "fixture-root",
      candidateRoot: "candidate-root",
      switchedOnAutomatically: false,
      version: f.version,
      workspaceId: "workspace-a",
    });
    expect(result.skills).toMatchObject([{ skillId: "candidate-a", revision: 3, callable: true }]);
    expect(result.quarantined).toEqual([]);
    expect(f.storage.skillLifecycle.upsert).not.toHaveBeenCalled();
  });

  it("omits rejected artifact loads without projecting lifecycle or revision state", async () => {
    const f = fixture();
    load.mockResolvedValue(undefined);
    expect(await listWorkspaceCandidateSkills(f.deps, "candidate-root", "workspace-a", new Map())).toEqual({
      skills: [],
      quarantined: [],
    });
    expect(f.storage.skillLifecycle.find).not.toHaveBeenCalled();
    expect(f.storage.skillLifecycle.upsert).not.toHaveBeenCalled();
    expect(f.storage.skillAggregateRevisions.ensure).not.toHaveBeenCalled();
  });

  it("withholds learned instructions when the activation record is missing", async () => {
    const f = fixture();
    f.version.sourceKind = "background_workflow";
    const result = await listWorkspaceCandidateSkills(f.deps, "candidate-root", "workspace-a", new Map());
    expect(result.skills).toEqual([]);
    expect(result.quarantined).toEqual([
      {
        candidateId: "candidate-a",
        versionId: "version-a",
        reason: "The activation record for this learned skill could not be verified.",
      },
    ]);
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a bundle changed after review",
      new ConflictError({ message: "Approved skill bundle changed after artifact review." }),
      "Approved skill bundle changed after artifact review.",
    ],
    [
      "a deleted bundle file",
      Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
      "ENOENT",
    ],
  ])("quarantines %s without failing the rest of the workspace catalog", async (_label, failure, reason) => {
    const f = fixture();
    const broken = { ...f.version, versionId: "version-broken", candidateId: "candidate-broken" };
    f.storage.candidateSkillVersions.listApprovedInstructions.mockResolvedValue([broken, f.version]);
    load.mockImplementation(async ({ version }: { version: unknown }) => {
      if (version === broken) throw failure;
      return f.loaded;
    });
    const result = await listWorkspaceCandidateSkills(f.deps, "candidate-root", "workspace-a", new Map());
    expect(result.skills).toMatchObject([{ skillId: "candidate-a", callable: true }]);
    expect(result.skills).toHaveLength(1);
    expect(result.quarantined).toEqual([{ candidateId: "candidate-broken", versionId: "version-broken", reason }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("preserves disabled state and its existing revision while repairing stale lifecycle projection", async () => {
    const f = fixture();
    f.storage.skillLifecycle.find.mockResolvedValue({ ...f.lifecycle, trustLabel: "stale" });
    const states = new Map([
      ["candidate-a", { state: "disabled", revision: 8, pinned: true }],
    ]) as unknown as Parameters<typeof listWorkspaceCandidateSkills>[3];
    const result = await listWorkspaceCandidateSkills(f.deps, "candidate-root", "workspace-a", states);
    expect(result.skills).toMatchObject([{ state: "disabled", revision: 8, pinned: true, callable: false }]);
    expect(f.storage.skillLifecycle.upsert).toHaveBeenCalledWith(f.lifecycle);
    expect(f.storage.skillAggregateRevisions.ensure).not.toHaveBeenCalled();
  });
});

describe("candidate skill quarantine", () => {
  beforeEach(() => vi.resetAllMocks());

  const entry = { candidateId: "candidate-broken", versionId: "version-broken", reason: "ENOENT" };

  it("logs a new quarantine once, again when its reason changes, and when it clears", () => {
    const quarantine = new CandidateSkillQuarantine();
    quarantine.record("workspace-a", [entry], "2026-09-23T09:00:00.000Z");
    quarantine.record("workspace-a", [entry], "2026-09-23T09:05:00.000Z");
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Quarantined"), {
      workspaceId: "workspace-a",
      candidateId: "candidate-broken",
      versionId: "version-broken",
      reason: "ENOENT",
    });
    // Each check refreshes the observation time without logging again.
    expect(quarantine.find("workspace-a", "version-broken")).toEqual({
      ...entry,
      observedAt: "2026-09-23T09:05:00.000Z",
    });
    expect(quarantine.find("workspace-b", "version-broken")).toBeUndefined();

    quarantine.record("workspace-a", [{ ...entry, reason: "Approved skill bundle changed after artifact review." }]);
    expect(warn).toHaveBeenCalledTimes(2);

    quarantine.record("workspace-a", []);
    expect(info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("no longer quarantined"), {
      workspaceId: "workspace-a",
      candidateId: "candidate-broken",
      versionId: "version-broken",
    });
    expect(quarantine.find("workspace-a", "version-broken")).toBeUndefined();
  });

  it("describes a quarantine for operators with its check time, without doubling the full stop", () => {
    expect(
      describeCandidateQuarantine({
        ...entry,
        reason: "Approved skill bundle changed after artifact review.",
        observedAt: "2026-09-23T09:00:00.000Z",
      }),
    ).toBe(
      "This approved bundle did not load when last checked at 2026-09-23T09:00:00.000Z (Approved skill bundle changed after artifact review), so it is not offered as a skill. Review it again or restore its reviewed files.",
    );
  });
});
