import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OrchestrationRun } from "@goatcitadel/contracts";
import type { WorktreeChanges } from "@goatcitadel/orchestration";
import { OrchestrationWorktreeLeaseRepository } from "@goatcitadel/storage";
import type { GatewayRuntimeConfig } from "../config.js";
import {
  MIGRATED_DATABASE_WARMUP_TIMEOUT_MS,
  TempMigratedDatabases,
  warmMigratedDatabase,
} from "./migrated-database.test-support.js";

const worktreeManagerMocks = vi.hoisted(() => ({
  create: vi.fn(),
  remove: vi.fn(),
  prune: vi.fn(),
  // Clean unless a test says otherwise; an undefined result also counts as clean.
  listChanges: vi.fn(async (): Promise<WorktreeChanges> => ({ status: "read", changedPaths: [] })),
  constructor: vi.fn(),
}));

vi.mock("@goatcitadel/orchestration", () => ({
  WorktreeManager: vi.fn().mockImplementation(function (input) {
    worktreeManagerMocks.constructor(input);
    return {
      create: worktreeManagerMocks.create,
      remove: worktreeManagerMocks.remove,
      prune: worktreeManagerMocks.prune,
      listChanges: worktreeManagerMocks.listChanges,
    };
  }),
}));

import { OrchestrationWorktreeService } from "./orchestration-worktree-service.js";

const tempDirs: string[] = [];
const databases = new TempMigratedDatabases();
const leaseNow = "2026-04-12T00:00:00.000Z";

function buildLeaseDeps(
  input: {
    repository?: OrchestrationWorktreeLeaseRepository;
    ownerId?: string;
    now?: string | (() => string);
    leaseDurationMs?: number;
    heartbeatIntervalMs?: number | false;
  } = {},
) {
  return {
    worktreeLeases: input.repository ?? new OrchestrationWorktreeLeaseRepository(databases.open()),
    ownerId: input.ownerId ?? "test-worktree-owner",
    leaseDurationMs: input.leaseDurationMs ?? 60_000,
    heartbeatIntervalMs: input.heartbeatIntervalMs ?? (false as const),
    now: typeof input.now === "function" ? input.now : () => input.now ?? leaseNow,
  };
}

beforeAll(warmMigratedDatabase, MIGRATED_DATABASE_WARMUP_TIMEOUT_MS);

afterEach(async () => {
  databases.cleanup();
  worktreeManagerMocks.create.mockReset();
  worktreeManagerMocks.remove.mockReset();
  worktreeManagerMocks.prune.mockReset();
  worktreeManagerMocks.constructor.mockReset();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-worktrees-loop31-"));
  tempDirs.push(dir);
  return dir;
}

function buildConfig(rootDir: string): Pick<GatewayRuntimeConfig, "rootDir" | "assistant" | "toolPolicy"> {
  return {
    rootDir,
    assistant: {
      worktreesDir: ".worktrees",
    },
    toolPolicy: {
      sandbox: {
        writeJailRoots: [rootDir],
      },
    },
  } as Pick<GatewayRuntimeConfig, "rootDir" | "assistant" | "toolPolicy">;
}

function buildRun(input: Partial<OrchestrationRun>): OrchestrationRun {
  return {
    runId: "run-1",
    planId: "plan-1",
    status: "queued",
    startedAt: "2026-04-12T00:00:00.000Z",
    totalIterations: 0,
    totalCostUsd: 0,
    workspaceId: "default",
    executionState: "queued",
    ...input,
  };
}

describe("OrchestrationWorktreeService loop31 tails", () => {
  it.each(["release", "reap"] as const)(
    "fails closed when the lease changes before %s can retain dirty work",
    async (operation) => {
      const rootDir = await makeTempDir();
      const worktreePath = path.join(rootDir, ".worktrees", "orchestration", "run-cas");
      await fs.mkdir(worktreePath, { recursive: true });
      const note = path.join(worktreePath, "notes.md");
      await fs.writeFile(note, "keep operator work", "utf8");
      worktreeManagerMocks.listChanges.mockResolvedValueOnce({ status: "read", changedPaths: ["notes.md"] });
      const leaseDeps = buildLeaseDeps();
      const leases = leaseDeps.worktreeLeases;
      const get = vi.spyOn(leases, "get");
      const claim = vi.spyOn(leases, "claim");
      const release = vi.spyOn(leases, "release").mockReturnValueOnce(false);
      const service = new OrchestrationWorktreeService({
        config: buildConfig(rootDir),
        orchestrationRuns: { listRuns: vi.fn(() => []) },
        ...leaseDeps,
      });
      const result =
        operation === "release"
          ? service.release({ run: buildRun({ runId: "run-cas", worktreePath }), reason: "completed" })
          : service.reapOrphaned({ dryRun: false, minAgeMs: 0 });

      await expect(result).rejects.toThrow(/lease changed before/);
      expect(get).toHaveBeenCalled();
      for (const receiver of get.mock.contexts) expect(receiver).toBe(leases);
      expect(claim.mock.contexts).toEqual([leases]);
      expect(release.mock.contexts).toEqual([leases]);
      expect(release).toHaveBeenCalledWith({
        worktreePath,
        runId: "run-cas",
        ownerId: "test-worktree-owner",
        generation: 1,
        releasedAt: leaseNow,
      });
      expect(worktreeManagerMocks.remove).not.toHaveBeenCalled();
      expect(worktreeManagerMocks.prune).not.toHaveBeenCalled();
      await expect(fs.readFile(note, "utf8")).resolves.toBe("keep operator work");
    },
  );

  it("creates a missing git worktree through the orchestration manager", async () => {
    const rootDir = await makeTempDir();
    const service = new OrchestrationWorktreeService({
      config: buildConfig(rootDir),
      orchestrationRuns: {
        listRuns: vi.fn(() => []),
      },
      ...buildLeaseDeps(),
    });

    await expect(
      service.allocate({
        runId: "run-1",
        workspaceId: "default",
      }),
    ).resolves.toEqual({
      worktreePath: path.join(rootDir, ".worktrees", "orchestration", "run-1"),
      worktreeStatus: "ready",
      worktreeBaseRef: "HEAD",
      worktreeLeaseOwnerId: "test-worktree-owner",
      worktreeLeaseGeneration: 1,
      worktreeLeaseExpiresAt: "2026-04-12T00:01:00.000Z",
    });
    expect(worktreeManagerMocks.constructor).toHaveBeenCalledWith({
      repoRoot: rootDir,
      worktreesRoot: path.join(rootDir, ".worktrees", "orchestration"),
      spawnEnvPassthrough: [],
    });
    expect(worktreeManagerMocks.create).toHaveBeenCalledWith("run-1", "HEAD");
  });

  it("retains the worktree when git worktree removal fails", async () => {
    const rootDir = await makeTempDir();
    const worktreePath = path.join(rootDir, ".worktrees", "orchestration", "run-1");
    await fs.mkdir(worktreePath, { recursive: true });
    worktreeManagerMocks.remove.mockRejectedValueOnce("git remove failed");
    const leaseDeps = buildLeaseDeps();
    const service = new OrchestrationWorktreeService({
      config: buildConfig(rootDir),
      orchestrationRuns: {
        listRuns: vi.fn(() => []),
      },
      ...leaseDeps,
    });

    await expect(
      service.release({
        run: buildRun({ worktreePath }),
        reason: "failed",
      }),
    ).resolves.toEqual({ outcome: "retained_unverified", worktreePath, error: "git remove failed" });

    expect(worktreeManagerMocks.remove).toHaveBeenCalledWith(worktreePath);
    expect(worktreeManagerMocks.prune).not.toHaveBeenCalled();
    expect(leaseDeps.worktreeLeases.get(worktreePath)).toMatchObject({ releasedAt: leaseNow });
    await expect(fs.stat(worktreePath)).resolves.toBeTruthy();
  });

  it("does not claim retention when git errors after removing the directory", async () => {
    const rootDir = await makeTempDir();
    const worktreePath = path.join(rootDir, ".worktrees", "orchestration", "run-partial-remove");
    await fs.mkdir(worktreePath, { recursive: true });
    worktreeManagerMocks.remove.mockImplementationOnce(async () => {
      await fs.rmdir(worktreePath);
      throw new Error("git metadata cleanup failed");
    });
    const leaseDeps = buildLeaseDeps();
    const service = new OrchestrationWorktreeService({
      config: buildConfig(rootDir),
      orchestrationRuns: { listRuns: vi.fn(() => []) },
      ...leaseDeps,
    });

    await expect(
      service.release({ run: buildRun({ runId: "run-partial-remove", worktreePath }), reason: "failed" }),
    ).resolves.toEqual({ outcome: "removed" });
    expect(worktreeManagerMocks.prune).toHaveBeenCalledTimes(1);
    expect(leaseDeps.worktreeLeases.get(worktreePath)).toMatchObject({ releasedAt: leaseNow });
  });

  it("uses git worktree removal when it succeeds and prunes stale metadata", async () => {
    const rootDir = await makeTempDir();
    const worktreePath = path.join(rootDir, ".worktrees", "orchestration", "run-1");
    await fs.mkdir(worktreePath, { recursive: true });
    const service = new OrchestrationWorktreeService({
      config: buildConfig(rootDir),
      orchestrationRuns: {
        listRuns: vi.fn(() => []),
      },
      ...buildLeaseDeps(),
    });

    await expect(
      service.release({
        run: buildRun({ worktreePath }),
        reason: "completed",
      }),
    ).resolves.toEqual({ outcome: "removed" });

    expect(worktreeManagerMocks.remove).toHaveBeenCalledWith(worktreePath);
    // ORCH-004: prune after a successful removal keeps git's worktree registry clean.
    expect(worktreeManagerMocks.prune).toHaveBeenCalledTimes(1);
    await expect(fs.stat(worktreePath)).resolves.toBeTruthy();
  });

  it("holds the cleanup generation through git metadata pruning before releasing it", async () => {
    const rootDir = await makeTempDir();
    const worktreePath = path.join(rootDir, ".worktrees", "orchestration", "run-race");
    await fs.mkdir(worktreePath, { recursive: true });
    const leases = new OrchestrationWorktreeLeaseRepository(databases.open());
    const order: string[] = [];
    const releaseLease = leases.release.bind(leases);
    vi.spyOn(leases, "release").mockImplementation((input) => {
      order.push("lease-release");
      return releaseLease(input);
    });
    worktreeManagerMocks.remove.mockImplementationOnce(async () => {
      order.push("worktree-remove");
    });
    worktreeManagerMocks.prune.mockImplementationOnce(async () => {
      order.push("metadata-prune");
      expect(leases.get(worktreePath)?.releasedAt).toBeUndefined();
      expect(
        leases.claim({
          worktreePath,
          runId: "run-race",
          ownerId: "racing-owner",
          leaseDurationMs: 60_000,
          now: "2026-04-12T00:00:30.000Z",
        }).outcome,
      ).toBe("blocked");
    });
    const service = new OrchestrationWorktreeService({
      config: buildConfig(rootDir),
      orchestrationRuns: { listRuns: vi.fn(() => []) },
      ...buildLeaseDeps({ repository: leases, ownerId: "cleanup-owner" }),
    });

    await service.release({
      run: buildRun({ runId: "run-race", worktreePath }),
      reason: "completed",
    });

    expect(order).toEqual(["worktree-remove", "metadata-prune", "lease-release"]);
    expect(leases.get(worktreePath)).toMatchObject({
      ownerId: "cleanup-owner",
      generation: 1,
      releasedAt: leaseNow,
    });
  });

  it("leaves the cleanup generation leased when git metadata pruning fails", async () => {
    const rootDir = await makeTempDir();
    const worktreePath = path.join(rootDir, ".worktrees", "orchestration", "run-prune-failed");
    await fs.mkdir(worktreePath, { recursive: true });
    const leases = new OrchestrationWorktreeLeaseRepository(databases.open());
    worktreeManagerMocks.prune.mockRejectedValueOnce(new Error("prune failed"));
    const service = new OrchestrationWorktreeService({
      config: buildConfig(rootDir),
      orchestrationRuns: { listRuns: vi.fn(() => []) },
      ...buildLeaseDeps({ repository: leases, ownerId: "cleanup-owner" }),
    });

    await expect(
      service.release({
        run: buildRun({ runId: "run-prune-failed", worktreePath }),
        reason: "failed",
      }),
    ).resolves.toEqual({ outcome: "removed" });

    expect(leases.get(worktreePath)).toMatchObject({
      ownerId: "cleanup-owner",
      generation: 1,
      leaseExpiresAt: "2026-04-12T00:01:00.000Z",
      releasedAt: undefined,
    });
  });

  it("skips non-directory and young worktree candidates during orphan scans", async () => {
    const rootDir = await makeTempDir();
    const worktreesRoot = path.join(rootDir, ".worktrees", "orchestration");
    const youngPath = path.join(worktreesRoot, "young-run");
    const dryRunPath = path.join(worktreesRoot, "dry-run");
    await fs.mkdir(youngPath, { recursive: true });
    await fs.mkdir(dryRunPath, { recursive: true });
    await fs.writeFile(path.join(worktreesRoot, "README.txt"), "not a worktree", "utf8");
    const service = new OrchestrationWorktreeService({
      config: buildConfig(rootDir),
      orchestrationRuns: {
        listRuns: vi.fn(() => [buildRun({ runId: "missing-path", status: "running" })]),
      },
      ...buildLeaseDeps(),
    });

    const youngResult = await service.reapOrphaned({ dryRun: true, minAgeMs: 60 * 60 * 1000 });
    expect(youngResult.removed).toEqual([]);

    const dryRunResult = await service.reapOrphaned({ dryRun: true, minAgeMs: 0 });
    expect(dryRunResult.removed.sort()).toEqual([dryRunPath, youngPath].sort());
    await expect(fs.stat(dryRunPath)).resolves.toBeTruthy();
  });

  it("keeps an orphan when git refuses removal after the status check", async () => {
    const rootDir = await makeTempDir();
    const worktreePath = path.join(rootDir, ".worktrees", "orchestration", "run-late-write");
    await fs.mkdir(worktreePath, { recursive: true });
    await fs.writeFile(path.join(worktreePath, "notes.md"), "new work\n", "utf8");
    worktreeManagerMocks.remove.mockRejectedValueOnce(new Error("worktree contains modified files"));
    const leaseDeps = buildLeaseDeps();
    const service = new OrchestrationWorktreeService({
      config: buildConfig(rootDir),
      orchestrationRuns: { listRuns: vi.fn(() => []) },
      ...leaseDeps,
    });

    await expect(service.reapOrphaned({ dryRun: false, minAgeMs: 0 })).resolves.toMatchObject({
      removed: [],
      skippedUnverified: [worktreePath],
    });
    expect(leaseDeps.worktreeLeases.get(worktreePath)).toMatchObject({ releasedAt: leaseNow });
    await expect(fs.readFile(path.join(worktreePath, "notes.md"), "utf8")).resolves.toBe("new work\n");
  });

  it("records Error messages when git worktree cleanup is retained", async () => {
    const rootDir = await makeTempDir();
    const worktreePath = path.join(rootDir, ".worktrees", "orchestration", "run-error");
    await fs.mkdir(worktreePath, { recursive: true });
    worktreeManagerMocks.remove.mockRejectedValueOnce(new Error("git remove threw"));
    const service = new OrchestrationWorktreeService({
      config: buildConfig(rootDir),
      orchestrationRuns: {
        listRuns: vi.fn(() => []),
      },
      ...buildLeaseDeps(),
    });

    await expect(
      service.release({
        run: buildRun({ runId: "run-error", worktreePath }),
        reason: "failed",
      }),
    ).resolves.toEqual({ outcome: "retained_unverified", worktreePath, error: "git remove threw" });

    await expect(fs.stat(worktreePath)).resolves.toBeTruthy();
  });
});
