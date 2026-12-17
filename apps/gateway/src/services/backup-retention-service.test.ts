import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { backup, DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findSqliteRestoreRecovery } from "../unfinished-restore.js";
import {
  BACKUP_TRUST_REVERIFY_MS,
  BackupRetentionService,
  restoreBackupOffline,
  verifyBackupOffline,
} from "./backup-retention-service.js";
import type { GatewayRuntimeConfig } from "../config.js";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("BackupRetentionService", () => {
  it("says when the newest backup came from an upgrade and when the schedule last ran", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-kinds-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const scheduled = path.join(backupDir, "private-beta-20261201.backup");
    const upgrade = path.join(backupDir, "pre-upgrade-0.9.12.backup");
    await fs.mkdir(scheduled);
    await fs.mkdir(upgrade);
    const scheduledAt = Date.parse("2026-12-01T10:30:00.000Z") / 1000;
    const upgradeAt = Date.parse("2026-12-10T22:00:00.000Z") / 1000;
    await fs.utimes(scheduled, scheduledAt, scheduledAt);
    await fs.utimes(upgrade, upgradeAt, upgradeAt);
    const service = new BackupRetentionService({
      storage: createStorageMock({
        sqliteSourcePath: path.join(rootDir, "data", "index.db"),
        backupJob: { enabled: true },
      }),
      config: createConfig(rootDir),
    });

    await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({
      kind: "pre_upgrade",
      latestScheduledCreatedAt: "2026-12-01T10:30:00.000Z",
      scheduledBackupsEnabled: true,
    });
  });

  it("passes on when the backup schedule last changed, for a schedule that never made a backup", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-never-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    await fs.mkdir(path.join(backupDir, "pre-upgrade-0.9.12.backup"));
    const service = new BackupRetentionService({
      storage: createStorageMock({
        sqliteSourcePath: path.join(rootDir, "data", "index.db"),
        backupJob: { enabled: true, updatedAt: "2026-12-01T00:00:00.000Z" },
      }),
      config: createConfig(rootDir),
    });

    const inspection = await service.inspectLatestBackupTrust();
    expect(inspection).toMatchObject({ scheduledBackupsEnabled: true, scheduleChangedAt: "2026-12-01T00:00:00.000Z" });
    expect(inspection?.latestScheduledCreatedAt).toBeUndefined();
  });

  it("refuses to replace the backup directory itself", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-output-root-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const existing = path.join(backupDir, "previous.backup");
    await fs.mkdir(existing);
    const service = new BackupRetentionService({
      storage: createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") }),
      config: createConfig(rootDir),
    });

    await expect(service.createBackup({ outputPath: "." })).rejects.toThrow("Backup output must name an archive");
    await expect(fs.readdir(backupDir)).resolves.toEqual(["previous.backup"]);
  });

  it("preserves a published archive when its name is reused", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-existing-name-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const storage = createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") });
    const service = new BackupRetentionService({ storage, config: createConfig(rootDir) });
    const backup = await service.createBackup({ name: "retained" });
    const manifestPath = path.join(backup.outputPath, "manifest.json");
    const original = await fs.readFile(manifestPath);

    await expect(service.createBackup({ name: "retained" })).rejects.toThrow("A backup already exists");
    await expect(fs.readFile(manifestPath)).resolves.toEqual(original);
    expect(storage.createSqliteSnapshot).toHaveBeenCalledOnce();
  });

  describe("publishing a staged backup", () => {
    async function fixture() {
      const rootDir = await createRuntimeFixture();
      const backupDir = await makeTempDir("gc-backup-publish-");
      vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
      const storage = createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") });
      const service = new BackupRetentionService({ storage, config: createConfig(rootDir) });
      return { backupDir, storage, create: () => service.createBackup({ name: "guarded" }) };
    }

    it("retries only publication when Windows briefly holds the staged backup open", async () => {
      const { create, storage } = await fixture();
      vi.spyOn(os, "platform").mockReturnValue("win32");
      const rename = vi
        .spyOn(fs, "rename")
        .mockRejectedValueOnce(Object.assign(new Error("reader"), { code: "EPERM" }))
        .mockRejectedValueOnce(Object.assign(new Error("directory busy"), { code: "EBUSY" }))
        .mockRejectedValueOnce(Object.assign(new Error("sharing violation"), { code: "EACCES" }));
      const created = await create();
      expect(storage.createSqliteSnapshot).toHaveBeenCalledOnce();
      expect(rename).toHaveBeenCalledTimes(4);
      expect(rename.mock.calls.every(([source]) => source === rename.mock.calls[0]?.[0])).toBe(true);
      await expect(fs.readFile(path.join(created.outputPath, "manifest.json"), "utf8")).resolves.toContain("guarded");
    });

    it("does not replace a destination created during a sharing violation", async () => {
      const { create, backupDir } = await fixture();
      vi.spyOn(os, "platform").mockReturnValue("win32");
      const target = path.join(backupDir, "guarded.backup");
      const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async () => {
        await fs.mkdir(target);
        await fs.writeFile(path.join(target, "keep"), "existing");
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      });
      await expect(create()).rejects.toThrow("A backup already exists");
      expect(rename).toHaveBeenCalledOnce();
      await expect(fs.readFile(path.join(target, "keep"), "utf8")).resolves.toBe("existing");
      await expect(fs.readdir(backupDir)).resolves.toEqual(["guarded.backup"]);
    });

    it("neither publishes nor cleans a replacement staging directory during a retry", async () => {
      const { create, backupDir } = await fixture();
      vi.spyOn(os, "platform").mockReturnValue("win32");
      const rename = fs.rename.bind(fs);
      const original = path.join(backupDir, "original");
      const swapped = vi.spyOn(fs, "rename").mockImplementationOnce(async (staging) => {
        await rename(staging, original);
        await fs.mkdir(staging);
        await fs.writeFile(path.join(String(staging), "keep"), "unrelated");
        throw Object.assign(new Error("busy"), { code: "EPERM" });
      });
      await expect(create()).rejects.toThrow("Backup staging directory changed");
      expect(swapped).toHaveBeenCalledOnce();
      const replaced = String(swapped.mock.calls[0]?.[0]);
      await expect(fs.readFile(path.join(replaced, "keep"), "utf8")).resolves.toBe("unrelated");
      await expect(fs.stat(path.join(backupDir, "guarded.backup"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it.each([
      ["win32", "EPERM", true],
      ["win32", "ENOSPC", false],
      ["linux", "EPERM", false],
    ] as const)("bounds %s %s failures and leaves no published backup", async (platform, code, retry) => {
      const { create, backupDir, storage } = await fixture();
      vi.spyOn(os, "platform").mockReturnValue(platform);
      const error = Object.assign(new Error("could not publish"), { code });
      const rename = vi.spyOn(fs, "rename").mockRejectedValue(error);
      await expect(create()).rejects.toBe(error);
      expect(rename.mock.calls.length).toBeGreaterThan(retry ? 1 : 0);
      expect(rename.mock.calls.length).toBeLessThanOrEqual(retry ? 7 : 1);
      expect(storage.createSqliteSnapshot).toHaveBeenCalledOnce();
      await expect(fs.readdir(backupDir)).resolves.toEqual([]);
    });
  });

  it("creates, lists, verifies, and restores a SQLite backup with contract coverage", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const storage = createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") });
    const service = new BackupRetentionService({
      storage,
      config: createConfig(rootDir),
    });

    const created = await service.createBackup({ name: " Nightly Runtime Snapshot!! " });

    expect(created.backupId).toBe("nightly-runtime-snapshot");
    expect(created.outputPath).toBe(path.join(backupDir, "nightly-runtime-snapshot.backup"));
    expect(storage.createSqliteSnapshot).toHaveBeenCalledWith(
      expect.stringMatching(/[\\/]payload[\\/]data[\\/]index\.db$/),
    );
    expect(storage.gatewaySql.exec).not.toHaveBeenCalledWith(expect.stringContaining("wal_checkpoint"));
    const manifestPaths = created.manifest.files.map((file) => file.path);
    expect(manifestPaths).not.toContain("data/index.db-wal");
    expect(manifestPaths).not.toContain("data/index.db-shm");
    expect(created.manifest.contractCoverage.minimumSet).toMatchObject({
      databasePaths: ["data/index.db"],
      transcriptPaths: ["data/transcripts/session.jsonl"],
      auditPaths: ["data/audit/events.jsonl"],
      configPaths: ["config/assistant.config.json"],
    });

    // A listed backup carries the folder it was saved in, the same one the create receipt shows.
    await expect(service.listBackups()).resolves.toMatchObject([
      {
        backupId: "nightly-runtime-snapshot",
        outputPath: created.outputPath,
      },
    ]);
    await expect(service.verifyBackup({ filePath: created.outputPath })).resolves.toMatchObject({
      verified: true,
      contractVerified: true,
      filesVerified: 4,
      issues: [],
    });
    const publishedEntriesBeforeInspection = await fs.readdir(backupDir);
    const copy = vi.spyOn(fs, "cp");
    try {
      await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({
        backupId: "nightly-runtime-snapshot",
        verified: true,
        contractVerified: true,
        issueCodes: [],
      });
      expect(copy).toHaveBeenCalledTimes(1);
    } finally {
      copy.mockRestore();
    }
    await expect(fs.readdir(backupDir)).resolves.toEqual(publishedEntriesBeforeInspection);

    await fs.writeFile(path.join(created.outputPath, "payload", "data", "transcripts", "session.jsonl"), "tampered\n");
    await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({
      backupId: "nightly-runtime-snapshot",
      verified: false,
      contractVerified: false,
      issueCodes: expect.arrayContaining(["payload_size_mismatch"]),
    });

    // Restore the fixture so the existing restore proof below still exercises a
    // valid, verified published backup.
    await fs.writeFile(
      path.join(created.outputPath, "payload", "data", "transcripts", "session.jsonl"),
      '{"event":"hello"}\n',
    );

    const restoreRoot = await makeTempDir("gc-restore-");
    const restored = await restoreBackupOffline({
      rootDir: restoreRoot,
      filePath: created.outputPath,
      confirm: true,
      backupDir,
    });

    expect(restored).toEqual({
      restored: true,
      backupId: "nightly-runtime-snapshot",
      filesRestored: 4,
    });
    await expect(fs.readFile(path.join(restoreRoot, "data", "transcripts", "session.jsonl"), "utf8")).resolves.toBe(
      '{"event":"hello"}\n',
    );
  });

  it.skipIf(process.platform === "win32")("keeps staging and published backup directories private", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-permissions-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const config = createConfig(rootDir);
    const service = new BackupRetentionService({
      config,
      storage: createStorageMock({
        snapshotImpl: async (destination) => {
          const stagingRoot = path.dirname(path.dirname(path.dirname(destination)));
          expect((await fs.stat(stagingRoot)).mode & 0o777).toBe(0o700);
          await fs.copyFile(config.dbPath, destination);
        },
      }),
    });

    const created = await service.createBackup();
    expect((await fs.stat(created.outputPath)).mode & 0o777).toBe(0o700);
  });

  it("creates and restores a backup for the configured SQLite database path", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-custom-database-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const databaseRelativePath = "custom/store/runtime.sqlite3";
    const dbPath = path.join(rootDir, databaseRelativePath);
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    await fs.rename(path.join(rootDir, "data", "index.db"), dbPath);
    const service = new BackupRetentionService({
      storage: createStorageMock({ sqliteSourcePath: dbPath }),
      config: { ...createConfig(rootDir), dbPath },
    });

    const created = await service.createBackup();
    expect(created.manifest.contractCoverage.minimumSet.databasePaths).toEqual([databaseRelativePath]);
    await expect(service.verifyBackup({ filePath: created.outputPath })).resolves.toMatchObject({
      verified: true,
      contractVerified: true,
    });

    const restoreRoot = await makeTempDir("gc-restore-custom-database-");
    const targetPath = path.join(restoreRoot, databaseRelativePath);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.copyFile(dbPath, targetPath);
    await createCrashRetainedWal(targetPath, "old destination after backup");
    const beforeRuntimeWrite = vi.fn(async () => undefined);
    await restoreBackupOffline({
      rootDir: restoreRoot,
      filePath: created.outputPath,
      confirm: true,
      backupDir,
      beforeRuntimeWrite,
    });
    // The hook is told the digest the database has once its restored copy is complete.
    const restoredDigest = createHash("sha256")
      .update(await fs.readFile(targetPath))
      .digest("hex");
    expect(beforeRuntimeWrite).toHaveBeenCalledWith([targetPath], { [targetPath]: restoredDigest });
    await expect(fs.stat(`${targetPath}-wal`)).rejects.toMatchObject({ code: "ENOENT" });
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM backup_fixture WHERE id = 1").get()).toMatchObject({
        value: "sqlite",
      });
    } finally {
      restored.close();
    }
  });

  it("keeps the online snapshot when the live SQLite database is under config", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-sqlite-config-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const relativePath = "config/runtime.sqlite3";
    const dbPath = path.join(rootDir, relativePath);
    const snapshotSource = path.join(rootDir, "data", "index.db");
    await fs.writeFile(dbPath, "live database must not replace the snapshot");
    const service = new BackupRetentionService({
      storage: createStorageMock({ sqliteSourcePath: snapshotSource }),
      config: { ...createConfig(rootDir), dbPath },
    });

    const created = await service.createBackup();

    await expect(fs.readFile(path.join(created.outputPath, "payload", relativePath))).resolves.toEqual(
      await fs.readFile(snapshotSource),
    );
    await expect(service.verifyBackup({ filePath: created.outputPath })).resolves.toMatchObject({ verified: true });
  });

  it("includes custom SQLite log paths in a regular backup's contract", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-custom-logs-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const config = createConfig(rootDir);
    config.assistant.transcriptsDir = path.join(rootDir, "custom", "transcripts");
    config.assistant.auditDir = "custom/audit";
    await fs.mkdir(config.assistant.transcriptsDir, { recursive: true });
    await fs.mkdir(path.join(rootDir, config.assistant.auditDir), { recursive: true });
    await fs.writeFile(path.join(config.assistant.transcriptsDir, "one.jsonl"), "{}\n");
    await fs.writeFile(path.join(rootDir, config.assistant.auditDir, "two.jsonl"), "{}\n");
    const service = new BackupRetentionService({
      storage: createStorageMock({ sqliteSourcePath: config.dbPath }),
      config,
    });

    const created = await service.createBackup();

    expect(created.manifest.contractCoverage.minimumSet).toMatchObject({
      transcriptPaths: ["custom/transcripts/one.jsonl"],
      auditPaths: ["custom/audit/two.jsonl"],
    });
    expect(created.manifest.contractCoverage.emptySqliteLogDirectories).toBeUndefined();
    await expect(service.verifyBackup({ filePath: created.outputPath })).resolves.toMatchObject({
      contractVerified: true,
    });
  });

  it("skips config atomic-write staging paths before stat while preserving committed config", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-config-atomic-race-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const configDir = path.join(rootDir, "config");
    const generationTempPath = path.join(configDir, ".goatcitadel-11111111-2222-4333-8444-555555555555.tmp");
    const configSyncTempPath = path.join(configDir, "llm-providers.json.tmp-42-mabc123-abcdef");
    const stagingDir = path.join(configDir, ".generations", "staging", "66666666-7777-4888-8999-aaaaaaaaaaaa");
    const committedHiddenPath = path.join(configDir, ".operator-metadata.json");
    await fs.mkdir(stagingDir, { recursive: true });
    await fs.writeFile(generationTempPath, '{"state":"uncommitted"}\n', "utf8");
    await fs.writeFile(configSyncTempPath, '{"state":"uncommitted"}\n', "utf8");
    await fs.writeFile(path.join(stagingDir, "assistant.config.json"), '{"state":"staged"}\n', "utf8");
    await fs.writeFile(committedHiddenPath, '{"state":"committed"}\n', "utf8");

    const originalCp = fs.cp.bind(fs);
    let disappearingTempWasFiltered = false;
    vi.spyOn(fs, "cp").mockImplementation(async (source, destination, options) => {
      if (source === configDir && options?.filter) {
        const originalFilter = options.filter;
        await originalCp(source, destination, {
          ...options,
          filter: async (candidateSource, candidateDestination) => {
            const included = await originalFilter(candidateSource, candidateDestination);
            if (candidateSource === generationTempPath) {
              disappearingTempWasFiltered = !included;
              // Model the production race exactly: the atomic writer renames
              // the enumerated temp file before fs.cp would lstat it.
              await fs.rm(generationTempPath, { force: true });
            }
            return included;
          },
        });
        return;
      }
      await originalCp(source, destination, options);
    });

    const service = new BackupRetentionService({
      storage: createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") }),
      config: createConfig(rootDir),
    });
    const created = await service.createBackup({ name: "config-atomic-race" });
    const configPaths = created.manifest.files.map((file) => file.path).filter((file) => file.startsWith("config/"));

    expect(disappearingTempWasFiltered).toBe(true);
    expect(configPaths).toContain("config/assistant.config.json");
    expect(configPaths).toContain("config/.operator-metadata.json");
    expect(configPaths).not.toContain("config/.goatcitadel-11111111-2222-4333-8444-555555555555.tmp");
    expect(configPaths).not.toContain("config/llm-providers.json.tmp-42-mabc123-abcdef");
    expect(configPaths).not.toContain(
      "config/.generations/staging/66666666-7777-4888-8999-aaaaaaaaaaaa/assistant.config.json",
    );
    await expect(service.verifyBackup({ filePath: created.outputPath })).resolves.toMatchObject({
      verified: true,
      contractVerified: true,
      issues: [],
    });
  });

  it("fails backup creation when a committed config file disappears during the snapshot", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-config-canonical-race-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const configDir = path.join(rootDir, "config");
    const canonicalConfigPath = path.join(configDir, "assistant.config.json");
    const originalCp = fs.cp.bind(fs);
    let canonicalRaceInjected = false;
    vi.spyOn(fs, "cp").mockImplementation(async (source, destination, options) => {
      if (source === configDir && options?.filter) {
        const originalFilter = options.filter;
        await originalCp(source, destination, {
          ...options,
          filter: async (candidateSource, candidateDestination) => {
            const included = await originalFilter(candidateSource, candidateDestination);
            if (!canonicalRaceInjected && candidateSource === canonicalConfigPath) {
              canonicalRaceInjected = true;
              expect(included).toBe(true);
              await fs.rm(canonicalConfigPath, { force: true });
            }
            return included;
          },
        });
        return;
      }
      await originalCp(source, destination, options);
    });

    const service = new BackupRetentionService({
      storage: createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") }),
      config: createConfig(rootDir),
    });

    await expect(service.createBackup({ name: "canonical-config-race" })).rejects.toMatchObject({
      code: "ENOENT",
      path: canonicalConfigPath,
    });
    expect(canonicalRaceInjected).toBe(true);
    await expect(fs.readdir(backupDir)).resolves.toEqual([]);
  });

  it("rejects a published backup path swap and cleans its private inspection staging", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-path-swap-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const storage = createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") });
    const service = new BackupRetentionService({ storage, config: createConfig(rootDir) });
    const created = await service.createBackup({ name: "path-swap" });
    const originalCp = fs.cp.bind(fs);
    const swappedPath = `${created.outputPath}.swapped`;
    let swapped = false;

    vi.spyOn(fs, "cp").mockImplementation(async (source, destination, options) => {
      if (!swapped && source === created.outputPath) {
        swapped = true;
        await fs.rename(created.outputPath, swappedPath);
        await originalCp(swappedPath, created.outputPath, { recursive: true });
      }
      await originalCp(source, destination, options);
    });

    const tempEntriesBefore = new Set(
      (await fs.readdir(os.tmpdir())).filter((entry) => entry.startsWith("goatcitadel-backup-trust-")),
    );
    await expect(service.inspectLatestBackupTrust()).rejects.toThrow(/Published backup changed/);
    const leakedInspectionRoots = (await fs.readdir(os.tmpdir())).filter(
      (entry) => entry.startsWith("goatcitadel-backup-trust-") && !tempEntriesBefore.has(entry),
    );
    expect(swapped).toBe(true);
    expect(leakedInspectionRoots).toEqual([]);
  });

  describe("latest backup trust cache", () => {
    async function setup(clock: { now: number } = { now: 1_000_000 }) {
      const rootDir = await createRuntimeFixture();
      const backupDir = await makeTempDir("gc-backups-trust-cache-");
      vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
      const storage = createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") });
      const service = new BackupRetentionService({ storage, config: createConfig(rootDir), now: () => clock.now });
      const created = await service.createBackup({ name: "first-backup" });
      return { service, created, backupDir, clock, rootDir, storage };
    }

    it("verifies an unchanged backup once and reuses the verdict and its observation time", async () => {
      const { service } = await setup();
      const copy = vi.spyOn(fs, "cp");
      const first = await service.inspectLatestBackupTrust();
      const second = await service.inspectLatestBackupTrust();
      expect(copy).toHaveBeenCalledTimes(1);
      expect(first).toMatchObject({ verified: true, contractVerified: true });
      expect(second).toMatchObject({ verified: true, contractVerified: true, observedAt: first?.observedAt });
      expect(first?.cached).toBe(false);
      expect(second?.cached).toBe(true);
    });

    it("shares one inspection between concurrent callers", async () => {
      const { service } = await setup();
      const copy = vi.spyOn(fs, "cp");
      const results = await Promise.all([
        service.inspectLatestBackupTrust(),
        service.inspectLatestBackupTrust(),
        service.inspectLatestBackupTrust(),
      ]);
      expect(copy).toHaveBeenCalledTimes(1);
      expect(new Set(results.map((result) => result?.observedAt)).size).toBe(1);
    });

    it("re-verifies after an in-place payload change that follows a verified inspection", async () => {
      const { service, created } = await setup();
      await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({ verified: true });
      const payload = path.join(created.outputPath, "payload", "data", "transcripts", "session.jsonl");
      await fs.writeFile(payload, "tampered-in-place\n");
      await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({
        verified: false,
        issueCodes: expect.arrayContaining(["payload_sha256_mismatch"]),
      });
    });

    it("inspects a newer published backup instead of the cached one", async () => {
      const { service } = await setup();
      await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({ backupId: "first-backup" });
      await service.createBackup({ name: "second-backup" });
      await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({ backupId: "second-backup" });
    });

    it("does not cache a rejected inspection", async () => {
      const { service, created } = await setup();
      const originalCp = fs.cp.bind(fs);
      const swappedPath = `${created.outputPath}.swapped`;
      let swapped = false;
      const copy = vi.spyOn(fs, "cp").mockImplementation(async (source, destination, options) => {
        if (!swapped && source === created.outputPath) {
          swapped = true;
          await fs.rename(created.outputPath, swappedPath);
          await originalCp(swappedPath, created.outputPath, { recursive: true });
        }
        await originalCp(source, destination, options);
      });
      await expect(service.inspectLatestBackupTrust()).rejects.toThrow(/Published backup changed/);
      copy.mockClear();
      await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({ verified: true });
      expect(copy).toHaveBeenCalledTimes(1);
    });

    it("does not cache a copy failure on an unchanged backup", async () => {
      const { service } = await setup();
      const originalCp = fs.cp.bind(fs);
      let failed = false;
      const copy = vi.spyOn(fs, "cp").mockImplementation(async (source, destination, options) => {
        if (!failed) {
          failed = true;
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        }
        await originalCp(source, destination, options);
      });
      await expect(service.inspectLatestBackupTrust()).rejects.toThrow(/EIO/);
      await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({ verified: true, cached: false });
      expect(copy).toHaveBeenCalledTimes(2);
    });

    it("treats a backwards clock step as expired instead of extending the reuse window", async () => {
      const { service, clock } = await setup();
      const copy = vi.spyOn(fs, "cp");
      await service.inspectLatestBackupTrust();
      clock.now -= 60_000;
      await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({ cached: false });
      expect(copy).toHaveBeenCalledTimes(2);
      await expect(service.inspectLatestBackupTrust()).resolves.toMatchObject({ cached: true });
      expect(copy).toHaveBeenCalledTimes(2);
    });

    it("re-verifies an unchanged backup once the re-verification interval has passed", async () => {
      const { service, clock } = await setup();
      const copy = vi.spyOn(fs, "cp");
      const first = await service.inspectLatestBackupTrust();
      clock.now += BACKUP_TRUST_REVERIFY_MS - 1;
      await service.inspectLatestBackupTrust();
      expect(copy).toHaveBeenCalledTimes(1);
      clock.now += 1;
      const third = await service.inspectLatestBackupTrust();
      expect(copy).toHaveBeenCalledTimes(2);
      expect(third?.cached).toBe(false);
      expect(third?.observedAt).not.toBe(first?.observedAt);
    });
  });

  it("runs the storage-owned online snapshot through semantic verification and restore without changing live DB/WAL bytes", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-online-snapshot-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const databasePath = path.join(rootDir, "data", "index.db");
    const liveDatabase = new DatabaseSync(databasePath, { timeout: 5_000 });
    try {
      liveDatabase.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      liveDatabase.prepare("INSERT INTO backup_fixture (id, value) VALUES (?, ?)").run(2, "online snapshot");
      const walPath = `${databasePath}-wal`;
      const databaseBefore = await fs.readFile(databasePath);
      const walBefore = await fs.readFile(walPath);
      expect(walBefore.length).toBeGreaterThan(0);

      const storage = createStorageMock({
        snapshotImpl: async (destinationPath) => {
          await backup(liveDatabase, destinationPath, { rate: 1 });
          const stagedSnapshot = new DatabaseSync(destinationPath);
          try {
            stagedSnapshot.prepare("PRAGMA journal_mode = DELETE").get();
          } finally {
            stagedSnapshot.close();
          }
        },
      });
      const service = new BackupRetentionService({ storage, config: createConfig(rootDir) });
      const created = await service.createBackup({ name: "online-snapshot" });

      await expect(fs.readFile(databasePath)).resolves.toEqual(databaseBefore);
      await expect(fs.readFile(walPath)).resolves.toEqual(walBefore);
      const manifestPaths = created.manifest.files.map((file) => file.path);
      expect(manifestPaths).not.toContain("data/index.db-wal");
      expect(manifestPaths).not.toContain("data/index.db-shm");
      await expect(service.verifyBackup({ filePath: created.outputPath })).resolves.toMatchObject({
        verified: true,
        contractVerified: true,
        issues: [],
      });

      const restoreRoot = await makeTempDir("gc-restore-online-snapshot-");
      await expect(
        restoreBackupOffline({
          rootDir: restoreRoot,
          filePath: created.outputPath,
          backupDir,
          confirm: true,
        }),
      ).resolves.toMatchObject({ restored: true, backupId: "online-snapshot" });
      const restoredDatabase = new DatabaseSync(path.join(restoreRoot, "data", "index.db"), { readOnly: true });
      try {
        expect(restoredDatabase.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
        expect(restoredDatabase.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(restoredDatabase.prepare("SELECT value FROM backup_fixture WHERE id = 2").get()).toMatchObject({
          value: "online snapshot",
        });
      } finally {
        restoredDatabase.close();
      }
    } finally {
      liveDatabase.close();
    }
  });

  it("cleans private staging after an online snapshot failure", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-snapshot-failure-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    let stagedDatabasePath: string | undefined;
    const storage = createStorageMock({
      snapshotImpl: async (destinationPath) => {
        stagedDatabasePath = destinationPath;
        await fs.mkdir(path.dirname(destinationPath), { recursive: true });
        await fs.writeFile(destinationPath, "partial snapshot");
        throw new Error("injected online snapshot failure");
      },
    });
    const service = new BackupRetentionService({ storage, config: createConfig(rootDir) });

    await expect(service.createBackup({ name: "snapshot-failure" })).rejects.toThrow(
      "injected online snapshot failure",
    );
    expect(stagedDatabasePath).toMatch(/[\\/]payload[\\/]data[\\/]index\.db$/);
    expect(path.relative(backupDir, stagedDatabasePath ?? "").startsWith("..")).toBe(false);
    await expect(fs.readdir(backupDir)).resolves.toEqual([]);
  });

  it("fails closed for legacy injected SQLite storage and out-of-root database paths", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-snapshot-contract-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const legacyStorage = createStorageMock({
      sqliteSourcePath: path.join(rootDir, "data", "index.db"),
    }) as unknown as { createSqliteSnapshot?: (destinationPath: string) => Promise<void> };
    delete legacyStorage.createSqliteSnapshot;

    await expect(
      new BackupRetentionService({ storage: legacyStorage as never, config: createConfig(rootDir) }).createBackup({
        name: "legacy-client",
      }),
    ).rejects.toThrow("configured storage does not support online SQLite snapshots");
    await expect(fs.readdir(backupDir)).resolves.toEqual([]);

    const outsideRoot = await makeTempDir("gc-outside-database-");
    const storage = createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") });
    const unsafeConfig = createConfig(rootDir);
    unsafeConfig.dbPath = path.join(outsideRoot, "index.db");
    await expect(
      new BackupRetentionService({ storage, config: unsafeConfig }).createBackup({ name: "unsafe-db-path" }),
    ).rejects.toThrow("Path escapes allowed root");
    expect(storage.createSqliteSnapshot).not.toHaveBeenCalled();
    await expect(fs.readdir(backupDir)).resolves.toEqual([]);
  });

  it("normalizes retention policy values and prunes only when dryRun is disabled", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const storage = createStorageMock({
      systemSetting: {
        realtimeEventsDays: 2,
        backupsKeep: 1,
        transcriptsDays: 1,
        auditDays: 1,
      },
      realtimeCount: 3,
    });
    const service = new BackupRetentionService({
      storage,
      config: createConfig(rootDir),
    });

    // Backups are written as directories in production (createBackup → `<id>.backup` dir), so
    // the test must use directories too — otherwise it silently exercises a representation the
    // prune path never sees (which is exactly how the retention bug went unnoticed).
    const oldBackup = path.join(backupDir, "old.backup");
    const newBackup = path.join(backupDir, "new.backup");
    await fs.mkdir(oldBackup, { recursive: true });
    await fs.mkdir(newBackup, { recursive: true });
    await fs.writeFile(path.join(oldBackup, "manifest.json"), "old", "utf8");
    await fs.writeFile(path.join(newBackup, "manifest.json"), "new", "utf8");
    await setAge(oldBackup, 20);
    await setAge(newBackup, 0);
    const upgradeBackups = ["pre-upgrade-first-install.backup", "pre-upgrade-second-install.backup"];
    for (const name of upgradeBackups) {
      const backup = path.join(backupDir, name);
      await fs.mkdir(backup);
      await setAge(backup, 30);
    }
    const oldTranscript = path.join(rootDir, "data", "transcripts", "old.jsonl");
    const oldAudit = path.join(rootDir, "data", "audit", "old.jsonl");
    await fs.writeFile(oldTranscript, "old transcript", "utf8");
    await fs.writeFile(oldAudit, "old audit", "utf8");
    await setAge(oldTranscript, 20);
    await setAge(oldAudit, 20);

    await expect(
      service.updateRetentionPolicy({ realtimeEventsDays: 9999, backupsKeep: -5, transcriptsDays: 0 }),
    ).resolves.toEqual({
      realtimeEventsDays: 365,
      backupsKeep: 1,
      transcriptsDays: 1,
      auditDays: 1,
    });

    const dryRun = await service.pruneRetention({ dryRun: true });
    expect(dryRun).toMatchObject({
      applied: false,
      removedRealtimeEvents: 3,
      removedBackupFiles: 1,
      removedTranscriptFiles: 1,
      removedAuditFiles: 1,
    });
    await expect(fs.stat(oldBackup)).resolves.toBeDefined();
    expect(storage.realtimeEvents.pruneOlderThan).not.toHaveBeenCalled();

    const applied = await service.pruneRetention({ dryRun: false });
    expect(applied).toMatchObject({
      applied: true,
      removedRealtimeEvents: 3,
      removedBackupFiles: 1,
      removedTranscriptFiles: 1,
      removedAuditFiles: 1,
    });
    await expect(fs.stat(oldBackup)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readdir(backupDir)).sort()).toEqual(["new.backup", ...upgradeBackups]);
    await expect(fs.stat(oldTranscript)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(oldAudit)).rejects.toMatchObject({ code: "ENOENT" });
    expect(storage.realtimeEvents.pruneOlderThan).toHaveBeenCalledTimes(1);
  });

  it("uses the active transcript backend for retention when available", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const transcriptBackend = {
      pruneOlderThan: vi.fn(async () => ({ removedFiles: 0, removedEvents: 4, reclaimedBytes: 0 })),
    };
    const storage = createStorageMock({
      dialect: "postgres",
      transcripts: transcriptBackend,
      systemSetting: {
        realtimeEventsDays: 2,
        backupsKeep: 5,
        transcriptsDays: 1,
      },
    });
    const service = new BackupRetentionService({
      storage,
      config: createConfig(rootDir),
    });

    const result = await service.pruneRetention({ dryRun: false });

    expect(result).toMatchObject({
      applied: true,
      removedTranscriptFiles: 4,
    });
    expect(transcriptBackend.pruneOlderThan).toHaveBeenCalledWith(expect.any(String), { dryRun: false });
  });

  it.each([true, false])("routes PostgreSQL audit retention to storage (dry run: %s)", async (dryRun) => {
    const rootDir = await createRuntimeFixture();
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", await makeTempDir("gc-backups-audit-retention-"));
    const pruneOlderThan = vi.fn(async () => 3);
    const storage = createStorageMock({
      dialect: "postgres",
      audit: new Proxy(
        {},
        { get: (_target, property) => (property === "pruneOlderThan" ? pruneOlderThan : undefined) },
      ),
      systemSetting: { realtimeEventsDays: 2, backupsKeep: 5, auditDays: 1 },
    });
    const service = new BackupRetentionService({ storage, config: createConfig(rootDir) });

    await expect(service.pruneRetention({ dryRun })).resolves.toMatchObject({
      applied: !dryRun,
      removedAuditFiles: 0,
      removedAuditEvents: 3,
    });
    expect(pruneOlderThan).toHaveBeenCalledWith(expect.any(String), { dryRun });
  });

  it("keeps backup paths jailed and reports manifest failures through offline verification", async () => {
    const backupDir = await makeTempDir("gc-backups-");
    const brokenBackup = path.join(backupDir, "broken.backup");
    await fs.mkdir(brokenBackup, { recursive: true });

    await expect(verifyBackupOffline({ filePath: "../outside.backup", backupDir })).rejects.toThrow(
      "Backup file path must stay within the GoatCitadel backup directory.",
    );
    await expect(
      restoreBackupOffline({ rootDir: backupDir, filePath: brokenBackup, backupDir, confirm: false }),
    ).rejects.toThrow("Backup restore requires explicit confirm=true");
    await expect(
      restoreBackupOffline({ rootDir: backupDir, filePath: brokenBackup, backupDir, confirm: true }),
    ).rejects.toThrow("manifest_missing");
  });

  for (const scenario of ["corrupt", "foreign-key-violation"] as const) {
    it(`refuses to restore a checksum-valid SQLite backup with ${scenario} before mutating the runtime`, async () => {
      const rootDir = await createRuntimeFixture();
      const backupDir = await makeTempDir("gc-backups-invalid-sqlite-");
      vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
      if (scenario === "foreign-key-violation") {
        await replaceWithForeignKeyViolation(path.join(rootDir, "data", "index.db"));
      }
      const service = new BackupRetentionService({
        storage: createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") }),
        config: createConfig(rootDir),
      });
      const created = await service.createBackup({ name: `invalid-${scenario}` });
      if (scenario === "corrupt") {
        await replaceBackupDatabaseWithChecksumValidCorruption(created.outputPath);
      }

      const restoreRoot = await makeTempDir("gc-restore-invalid-sqlite-");
      const existingDatabasePath = path.join(restoreRoot, "data", "index.db");
      await fs.mkdir(path.dirname(existingDatabasePath), { recursive: true });
      await fs.writeFile(existingDatabasePath, "existing runtime data\n", "utf8");

      await expect(
        restoreBackupOffline({
          rootDir: restoreRoot,
          filePath: created.outputPath,
          backupDir,
          confirm: true,
        }),
      ).rejects.toThrow(scenario === "corrupt" ? "sqlite_integrity_check_failed" : "sqlite_foreign_key_check_failed");
      await expect(fs.readFile(existingDatabasePath, "utf8")).resolves.toBe("existing runtime data\n");
    });
  }

  it("rejects a corrupt legacy SQLite payload using a Windows-equivalent target path before mutation", async () => {
    const backupDir = await makeTempDir("gc-backups-case-alias-");
    const backupPath = await createManualBackup(backupDir, "case-alias", [
      { payloadPath: "Data/index.db", bytes: Buffer.from("not sqlite\n") },
      { payloadPath: "data/transcripts/session.jsonl", bytes: Buffer.from("{}\n") },
      { payloadPath: "data/audit/events.jsonl", bytes: Buffer.from("{}\n") },
      { payloadPath: "config/assistant.config.json", bytes: Buffer.from("{}\n") },
    ]);
    const restoreRoot = await makeTempDir("gc-restore-case-alias-");
    const existingDatabasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(existingDatabasePath), { recursive: true });
    await fs.writeFile(existingDatabasePath, "existing runtime data\n");

    await expect(
      restoreBackupOffline({ rootDir: restoreRoot, filePath: backupPath, backupDir, confirm: true }),
    ).rejects.toThrow("manifest_invalid_path");
    await expect(fs.readFile(existingDatabasePath, "utf8")).resolves.toBe("existing runtime data\n");
  });

  it("never file-copies a Postgres dump whose manifest used Windows separators", async () => {
    const backupDir = await makeTempDir("gc-backups-postgres-alias-");
    const backupPath = await createManualBackup(
      backupDir,
      "postgres-alias",
      [
        {
          payloadPath: "database/postgres.dump",
          manifestPath: "database\\postgres.dump",
          bytes: Buffer.from("opaque pg dump\n"),
        },
        { payloadPath: "data/transcripts/session.jsonl", bytes: Buffer.from("{}\n") },
        { payloadPath: "data/audit/events.jsonl", bytes: Buffer.from("{}\n") },
        { payloadPath: "config/assistant.config.json", bytes: Buffer.from("{}\n") },
      ],
      {
        databasePaths: ["database\\postgres.dump"],
        transcriptPaths: ["data/transcripts/session.jsonl"],
        auditPaths: ["data/audit/events.jsonl"],
        configPaths: ["config/assistant.config.json"],
      },
    );
    const restoreRoot = await makeTempDir("gc-restore-postgres-alias-");
    const sentinelPath = path.join(restoreRoot, "sentinel.txt");
    await fs.writeFile(sentinelPath, "untouched\n");

    await expect(
      restoreBackupOffline({ rootDir: restoreRoot, filePath: backupPath, backupDir, confirm: true }),
    ).rejects.toThrow("Postgres backups must be restored with pg_restore");
    await expect(fs.readFile(sentinelPath, "utf8")).resolves.toBe("untouched\n");
    await expect(fs.access(path.join(restoreRoot, "database", "postgres.dump"))).rejects.toThrow();
  });

  it("restores from the verified staged bytes when the selected backup changes before target copy", async () => {
    const rootDir = await createRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-stage-binding-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const service = new BackupRetentionService({
      storage: createStorageMock({ sqliteSourcePath: path.join(rootDir, "data", "index.db") }),
      config: createConfig(rootDir),
    });
    const created = await service.createBackup({ name: "stage-binding" });
    const originalConfig = await fs.readFile(
      path.join(created.outputPath, "payload", "config", "assistant.config.json"),
      "utf8",
    );
    const originalCopyFile = fs.copyFile.bind(fs);
    let sourceMutated = false;
    vi.spyOn(fs, "copyFile").mockImplementation(async (...args: Parameters<typeof fs.copyFile>) => {
      if (!sourceMutated) {
        sourceMutated = true;
        await fs.writeFile(
          path.join(created.outputPath, "payload", "config", "assistant.config.json"),
          '{"mutatedAfterVerification":true}\n',
        );
      }
      await originalCopyFile(...args);
    });

    const restoreRoot = await makeTempDir("gc-restore-stage-binding-");
    await expect(
      restoreBackupOffline({ rootDir: restoreRoot, filePath: created.outputPath, backupDir, confirm: true }),
    ).resolves.toMatchObject({ restored: true });
    expect(sourceMutated).toBe(true);
    await expect(fs.readFile(path.join(restoreRoot, "config", "assistant.config.json"), "utf8")).resolves.toBe(
      originalConfig,
    );
  });

  it.each([
    ["data/index.db", true],
    ["custom/store/runtime.sqlite3", true],
    ["custom/store/runtime", true],
    ["custom/store/index.db", false],
  ] as const)(
    "restores a committed WAL snapshot over crash-retained destination journals: %s (contract: %s)",
    async (databaseRelativePath, hasContractCoverage) => {
      const backupDir = await makeTempDir("gc-backups-committed-wal-");
      const backupPath = await createCommittedWalBackup(backupDir, databaseRelativePath, hasContractCoverage);
      await expect(verifyBackupOffline({ filePath: backupPath, backupDir })).resolves.toMatchObject({
        verified: true,
        contractVerified: hasContractCoverage,
      });
      const restoreRoot = await makeTempDir("gc-restore-crashed-wal-");
      const databasePath = path.join(restoreRoot, databaseRelativePath);
      await fs.mkdir(path.dirname(databasePath), { recursive: true });
      await fs.copyFile(path.join(backupPath, "payload", databaseRelativePath), databasePath);
      await createCrashRetainedWal(databasePath, "newer target B");
      // Do not open the target here: SQLite could recover/checkpoint and hide the restore bug.
      const retainedWal = await fs.readFile(`${databasePath}-wal`);
      expect(retainedWal.length).toBeGreaterThan(32);
      const sourceWal = await fs.readFile(path.join(backupPath, "payload", `${databaseRelativePath}-wal`));
      expect(sourceWal.length).toBeGreaterThan(32);
      const beforeRuntimeWrite = vi.fn(async () => undefined);

      const result = await restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        beforeRuntimeWrite,
      });
      // The digest a clear accepts is the restored file's, with the WAL's committed rows in it, even
      // for a legacy archive's database outside data/.
      const restoredDigest = createHash("sha256")
        .update(await fs.readFile(databasePath))
        .digest("hex");
      expect(beforeRuntimeWrite).toHaveBeenCalledWith([databasePath], { [databasePath]: restoredDigest });
      // Capture journal presence before opening: a read-only SQLite open can itself recover/checkpoint it.
      const journalPresence = await Promise.all(
        ["-wal", "-shm"].map(async (suffix) =>
          fs.stat(`${databasePath}${suffix}`).then(
            () => true,
            (error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
              return false;
            },
          ),
        ),
      );
      const restored = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(restored.prepare("SELECT value FROM backup_fixture WHERE id = 1").get()).toMatchObject({
          value: "selected backup A",
        });
        expect(restored.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "delete" });
        expect(restored.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
        expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        restored.close();
      }
      expect(result).toMatchObject({ restored: true, filesRestored: 4 });
      expect(journalPresence).toEqual([false, false]);
      await expect(fs.readFile(path.join(backupPath, "payload", `${databaseRelativePath}-wal`))).resolves.toEqual(
        sourceWal,
      );
    },
  );
  it.each([".goatcitadel-sqlite-restore", ".GOATCITADEL-SQLITE-RESTORE"])(
    "refuses an ordinary archive entry in the reserved SQLite restore recovery namespace without mutation: %s",
    async (namespace) => {
      const sourceRoot = await createRuntimeFixture();
      const backupDir = await makeTempDir("gc-backups-reserved-recovery-");
      const backupPath = await createManualBackup(
        backupDir,
        "reserved-recovery",
        [
          { payloadPath: "data/index.db", bytes: await fs.readFile(path.join(sourceRoot, "data", "index.db")) },
          { payloadPath: "data/transcripts/session.jsonl", bytes: Buffer.from("{}\n") },
          { payloadPath: "data/audit/events.jsonl", bytes: Buffer.from("{}\n") },
          { payloadPath: "config/assistant.config.json", bytes: Buffer.from('{"database":{"driver":"sqlite"}}\n') },
          {
            payloadPath: `${namespace}/data/index.db`,
            bytes: Buffer.from("ordinary entry must not overwrite retained main"),
          },
          { payloadPath: `${namespace}/archive-extra.txt`, bytes: Buffer.from("must not be copied") },
        ],
        {
          databasePaths: ["data/index.db"],
          transcriptPaths: ["data/transcripts/session.jsonl"],
          auditPaths: ["data/audit/events.jsonl"],
          configPaths: ["config/assistant.config.json"],
        },
      );
      await expect(verifyBackupOffline({ filePath: backupPath, backupDir })).resolves.toMatchObject({
        verified: true,
        contractVerified: true,
      });
      const restoreRoot = await makeTempDir("gc-restore-reserved-recovery-");
      const retainedMain = path.join(restoreRoot, ".goatcitadel-sqlite-restore", "data", "index.db");
      await fs.mkdir(path.dirname(retainedMain), { recursive: true });
      await createCrashRetainedWal(retainedMain, "retained prior B");
      const suffixes = ["", "-wal", "-shm"];
      const retainedBefore = await Promise.all(
        suffixes.map(async (suffix) =>
          createHash("sha256")
            .update(await fs.readFile(retainedMain + suffix))
            .digest("hex"),
        ),
      );

      await expect(
        restoreBackupOffline({ rootDir: restoreRoot, filePath: backupPath, backupDir, confirm: true }),
      ).rejects.toThrow();

      await expect(
        Promise.all(
          suffixes.map(async (suffix) =>
            createHash("sha256")
              .update(await fs.readFile(retainedMain + suffix))
              .digest("hex"),
          ),
        ),
      ).resolves.toEqual(retainedBefore);
      await expect(fs.stat(path.join(restoreRoot, namespace, "archive-extra.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );
  it("leaves payload and bookkeeping untouched while SQLite recovery is outstanding", async () => {
    const backupDir = await makeTempDir("gc-backups-pending-recovery-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const rootDir = await createRuntimeFixture();
    const recoveryRoot = path.join(rootDir, ".goatcitadel-sqlite-restore");
    const configPath = path.join(rootDir, "config", "assistant.config.json");
    const transcriptPath = path.join(rootDir, "data", "transcripts", "session.jsonl");
    await fs.mkdir(recoveryRoot);
    await fs.writeFile(path.join(recoveryRoot, "retained"), "keep");
    const currentConfig = '{"database":{"driver":"sqlite"},"retained":true}\n';
    const currentTranscript = '{"event":"retained"}\n';
    await fs.writeFile(configPath, currentConfig);
    await fs.writeFile(transcriptPath, currentTranscript);
    const beforeRuntimeWrite = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({ rootDir, filePath: backupPath, backupDir, confirm: true, beforeRuntimeWrite }),
    ).rejects.toThrow(/earlier offline restore left its SQLite recovery folder/u);

    expect(beforeRuntimeWrite).not.toHaveBeenCalled();
    await expect(fs.readFile(configPath, "utf8")).resolves.toBe(currentConfig);
    await expect(fs.readFile(transcriptPath, "utf8")).resolves.toBe(currentTranscript);
    await expect(fs.readFile(path.join(recoveryRoot, "retained"), "utf8")).resolves.toBe("keep");
  });

  it.each([".goatcitadel-restore-lock", ".GOATCITADEL-RESTORE-LOCK"])(
    "refuses an archive entry in the restore lock folder without copying anything: %s",
    async (namespace) => {
      const sourceRoot = await createRuntimeFixture();
      const backupDir = await makeTempDir("gc-backups-reserved-lock-");
      const backupPath = await createManualBackup(
        backupDir,
        "reserved-lock",
        [
          { payloadPath: "data/index.db", bytes: await fs.readFile(path.join(sourceRoot, "data", "index.db")) },
          { payloadPath: "data/transcripts/session.jsonl", bytes: Buffer.from("{}\n") },
          { payloadPath: "data/audit/events.jsonl", bytes: Buffer.from("{}\n") },
          { payloadPath: "config/assistant.config.json", bytes: Buffer.from('{"database":{"driver":"sqlite"}}\n') },
          { payloadPath: `${namespace}/restore-1-0badc0de.lock`, bytes: Buffer.from("{}\n") },
        ],
        {
          databasePaths: ["data/index.db"],
          transcriptPaths: ["data/transcripts/session.jsonl"],
          auditPaths: ["data/audit/events.jsonl"],
          configPaths: ["config/assistant.config.json"],
        },
      );
      const restoreRoot = await makeTempDir("gc-restore-reserved-lock-");

      await expect(
        restoreBackupOffline({ rootDir: restoreRoot, filePath: backupPath, backupDir, confirm: true }),
      ).rejects.toThrow("Backup manifest conflicts with the reserved restore lock folder.");

      await expect(fs.readdir(restoreRoot)).resolves.toEqual([]);
    },
  );
  it.each([false, true])(
    "retains the old SQLite family when publication fails (rollback failure: %s)",
    async (failRollback) => {
      const backupDir = await makeTempDir("gc-backups-wal-rollback-");
      const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
      const restoreRoot = await makeTempDir("gc-restore-wal-rollback-");
      const databasePath = path.join(restoreRoot, "data", "index.db");
      const recoveryRoot = path.join(restoreRoot, ".goatcitadel-sqlite-restore");
      await fs.mkdir(path.dirname(databasePath), { recursive: true });
      await fs.copyFile(path.join(backupPath, "payload", "data", "index.db"), databasePath);
      await createCrashRetainedWal(databasePath, "newer target B");
      await fs.writeFile(`${databasePath}-journal`, Buffer.alloc(0));
      const suffixes = ["", "-wal", "-shm", "-journal"];
      const original = await Promise.all(suffixes.map((suffix) => fs.readFile(databasePath + suffix)));
      const copyFile = fs.copyFile.bind(fs);
      vi.spyOn(fs, "copyFile").mockImplementation(async (...args: Parameters<typeof fs.copyFile>) => {
        if (args[1] === databasePath) {
          await fs.writeFile(databasePath, "injected partial database");
          throw new Error("injected SQLite publication failure");
        }
        await copyFile(...args);
      });
      const rename = fs.rename.bind(fs);
      vi.spyOn(fs, "rename").mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
        if (failRollback && args[0] === path.join(recoveryRoot, "data", "index.db") && args[1] === databasePath) {
          throw new Error("injected SQLite rollback failure");
        }
        await rename(...args);
      });

      const afterDatabasesPublished = vi.fn(async () => undefined);
      const afterRuntimeUnchanged = vi.fn(async () => undefined);

      await expect(
        restoreBackupOffline({
          rootDir: restoreRoot,
          filePath: backupPath,
          backupDir,
          confirm: true,
          afterDatabasesPublished,
          afterRuntimeUnchanged,
        }),
      ).rejects.toThrow(
        failRollback ? "SQLite restore rollback needs operator recovery" : "injected SQLite publication failure",
      );
      expect(afterDatabasesPublished).not.toHaveBeenCalled();
      // A rollback that put every old file back keeps the database as it was, but this archive's
      // transcripts, audit and settings were copied first; one that failed leaves the database out of
      // place. Either way the data is partly restored, so the caller records neither outcome.
      expect(afterRuntimeUnchanged).not.toHaveBeenCalled();
      if (failRollback) {
        await expect(
          Promise.all(suffixes.map((suffix) => fs.readFile(path.join(recoveryRoot, "data", "index.db" + suffix)))),
        ).resolves.toEqual(original);
        await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.stat(recoveryRoot)).resolves.toBeDefined();
      } else {
        await expect(Promise.all(suffixes.map((suffix) => fs.readFile(databasePath + suffix)))).resolves.toEqual(
          original,
        );
        await expect(fs.stat(recoveryRoot)).rejects.toMatchObject({ code: "ENOENT" });
        const restored = new DatabaseSync(databasePath, { readOnly: true });
        try {
          expect(restored.prepare("SELECT value FROM backup_fixture WHERE id = 1").get()).toMatchObject({
            value: "newer target B",
          });
          expect(restored.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
        } finally {
          restored.close();
        }
      }
    },
  );
  it("verifies a WAL-mode backup repeatedly without mutating sidecars, then restores it", async () => {
    const backupDir = await makeTempDir("gc-backups-wal-sidecar-");
    const backupPath = await createWalSidecarBackup(backupDir);
    const shmPath = path.join(backupPath, "payload", "data", "index.db-shm");
    const shmBefore = await fs.readFile(shmPath);

    await expect(verifyBackupOffline({ filePath: backupPath, backupDir })).resolves.toMatchObject({
      verified: true,
      contractVerified: true,
    });
    await expect(verifyBackupOffline({ filePath: backupPath, backupDir })).resolves.toMatchObject({
      verified: true,
      contractVerified: true,
    });
    await expect(fs.readFile(shmPath)).resolves.toEqual(shmBefore);

    const restoreRoot = await makeTempDir("gc-restore-wal-sidecar-");
    await expect(
      restoreBackupOffline({ rootDir: restoreRoot, filePath: backupPath, backupDir, confirm: true }),
    ).resolves.toMatchObject({ restored: true });
    await expect(fs.readFile(shmPath)).resolves.toEqual(shmBefore);
    const restored = new DatabaseSync(path.join(restoreRoot, "data", "index.db"), { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM backup_fixture WHERE id = 1").get()).toMatchObject({
        value: "wal snapshot",
      });
    } finally {
      restored.close();
    }
  });

  it("runs beforeRuntimeWrite with the databases to replace, after checking them and before writing anything", async () => {
    const backupDir = await makeTempDir("gc-backups-before-write-");
    const backupPath = await createWalSidecarBackup(backupDir);
    const restoreRoot = await makeTempDir("gc-restore-before-write-");
    const seen: { databasePaths: readonly string[]; rootEntries: string[] }[] = [];

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        beforeRuntimeWrite: async (databasePaths) => {
          seen.push({ databasePaths, rootEntries: await fs.readdir(restoreRoot) });
        },
      }),
    ).resolves.toMatchObject({ restored: true });

    expect(seen).toEqual([{ databasePaths: [path.join(restoreRoot, "data", "index.db")], rootEntries: [] }]);
    await expect(fs.stat(path.join(restoreRoot, "data", "index.db"))).resolves.toBeTruthy();
  });

  it("changes nothing when beforeRuntimeWrite refuses", async () => {
    const backupDir = await makeTempDir("gc-backups-before-write-refused-");
    const backupPath = await createWalSidecarBackup(backupDir);
    const restoreRoot = await makeTempDir("gc-restore-before-write-refused-");
    const refusal = new Error("the restore lock was lost");

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        beforeRuntimeWrite: async () => {
          throw refusal;
        },
      }),
    ).rejects.toBe(refusal);
    await expect(fs.readdir(restoreRoot)).resolves.toEqual([]);
  });

  it("runs afterDatabasesPublished once the restored database is in place and its old files are gone", async () => {
    const backupDir = await makeTempDir("gc-backups-after-publish-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-after-publish-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await createCrashRetainedWal(databasePath, "older target");
    const seen: { databasePaths: readonly string[]; value: unknown; recoveryLeft: boolean }[] = [];
    const afterRuntimeUnchanged = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterDatabasesPublished: async (databasePaths) => {
          const restored = new DatabaseSync(databasePath, { readOnly: true });
          try {
            seen.push({
              databasePaths,
              value: restored.prepare("SELECT value FROM backup_fixture WHERE id = 1").get()?.value,
              recoveryLeft: await fs.stat(path.join(restoreRoot, ".goatcitadel-sqlite-restore")).then(
                () => true,
                (error: NodeJS.ErrnoException) => {
                  if (error.code === "ENOENT") return false;
                  throw error;
                },
              ),
            });
          } finally {
            restored.close();
          }
        },
        afterRuntimeUnchanged,
      }),
    ).resolves.toMatchObject({ restored: true });

    expect(seen).toEqual([{ databasePaths: [databasePath], value: "selected backup A", recoveryLeft: false }]);
    expect(afterRuntimeUnchanged).not.toHaveBeenCalled();
  });

  it("records the restore and marks the recovery folder when only removing the old database files fails", async () => {
    const backupDir = await makeTempDir("gc-backups-cleanup-fails-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-cleanup-fails-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await createCrashRetainedWal(databasePath, "older target");
    const recoveryRoot = path.join(restoreRoot, ".goatcitadel-sqlite-restore");
    const rm = fs.rm.bind(fs);
    // As when an antivirus scanner holds a retained file open.
    vi.spyOn(fs, "rm").mockImplementation(async (...args: Parameters<typeof fs.rm>) => {
      if (args[0] === path.join(recoveryRoot, "data")) throw new Error("EBUSY: resource busy or locked");
      await rm(...args);
    });
    const afterDatabasesPublished = vi.fn(async () => undefined);
    const afterRuntimeUnchanged = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterDatabasesPublished,
        afterRuntimeUnchanged,
      }),
    ).rejects.toThrow(`SQLite restore completed but retained recovery files need cleanup: ${recoveryRoot}`);

    expect(afterDatabasesPublished.mock.calls).toEqual([[[databasePath]]]);
    expect(afterRuntimeUnchanged).not.toHaveBeenCalled();
    await expect(findSqliteRestoreRecovery(restoreRoot)).resolves.toEqual({ path: recoveryRoot, state: "published" });
    const restored = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM backup_fixture WHERE id = 1").get()).toMatchObject({
        value: "selected backup A",
      });
    } finally {
      restored.close();
    }
  });

  it("reports the cleanup failure first when recording the restore fails too", async () => {
    const backupDir = await makeTempDir("gc-backups-cleanup-and-record-fail-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-cleanup-and-record-fail-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await createCrashRetainedWal(databasePath, "older target");
    const recoveryRoot = path.join(restoreRoot, ".goatcitadel-sqlite-restore");
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (...args: Parameters<typeof fs.rm>) => {
      if (args[0] === path.join(recoveryRoot, "data")) throw new Error("EBUSY: resource busy or locked");
      await rm(...args);
    });

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterDatabasesPublished: async () => {
          throw new Error("ENOSPC: the restore could not be recorded.");
        },
      }),
    ).rejects.toThrow(
      `SQLite restore completed but retained recovery files need cleanup: ${recoveryRoot} ENOSPC: the restore could not be recorded.`,
    );
  });

  it.each([
    ["opening the recovery folder's marker", "marker"],
    ["flushing the marker after it opened", "marker-sync"],
    ["flushing a restored database to disk", "sync"],
  ])("puts the old database back when %s fails", async (_label, failing) => {
    const backupDir = await makeTempDir("gc-backups-publish-step-fails-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-publish-step-fails-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await createCrashRetainedWal(databasePath, "older target");
    const suffixes = ["", "-wal", "-shm"];
    const original = await Promise.all(suffixes.map((suffix) => fs.readFile(databasePath + suffix)));
    const recoveryRoot = path.join(restoreRoot, ".goatcitadel-sqlite-restore");
    const markerTemp = path.join(recoveryRoot, "restored-databases-in-place.json.tmp");
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (failing === "marker" && args[0] === markerTemp) throw new Error("ENOSPC: no space left on device");
      if (failing === "sync" && args[0] === databasePath && args[1] === "r+") throw new Error("EIO: i/o error");
      const handle = await open(...args);
      if (failing === "marker-sync" && args[0] === markerTemp) {
        // The marker file is created and written, and then flushing it fails.
        handle.sync = async () => Promise.reject(new Error("EIO: i/o error"));
      }
      return handle;
    });
    const afterDatabasesPublished = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterDatabasesPublished,
      }),
    ).rejects.toThrow(failing === "marker" ? "ENOSPC: no space left on device" : "EIO: i/o error");

    // The publish is undone whole, so nothing reads as restored and no folder is left to explain.
    expect(afterDatabasesPublished).not.toHaveBeenCalled();
    await expect(Promise.all(suffixes.map((suffix) => fs.readFile(databasePath + suffix)))).resolves.toEqual(original);
    await expect(findSqliteRestoreRecovery(restoreRoot)).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "puts the old database back when flushing its folder is refused",
    async () => {
      const backupDir = await makeTempDir("gc-backups-folder-sync-refused-");
      const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
      const restoreRoot = await makeTempDir("gc-restore-folder-sync-refused-");
      const databasePath = path.join(restoreRoot, "data", "index.db");
      await fs.mkdir(path.dirname(databasePath), { recursive: true });
      await createCrashRetainedWal(databasePath, "older target");
      const suffixes = ["", "-wal", "-shm"];
      const original = await Promise.all(suffixes.map((suffix) => fs.readFile(databasePath + suffix)));
      const open = fs.open.bind(fs);
      // A folder that takes new files but refuses to be opened for its flush.
      vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        if (args[0] === path.dirname(databasePath) && args[1] === "r") {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        }
        return await open(...args);
      });
      const afterDatabasesPublished = vi.fn(async () => undefined);
      await expect(
        restoreBackupOffline({
          rootDir: restoreRoot,
          filePath: backupPath,
          backupDir,
          confirm: true,
          afterDatabasesPublished,
        }),
      ).rejects.toThrow("EACCES: permission denied");

      expect(afterDatabasesPublished).not.toHaveBeenCalled();
      await expect(Promise.all(suffixes.map((suffix) => fs.readFile(databasePath + suffix)))).resolves.toEqual(
        original,
      );
      await expect(findSqliteRestoreRecovery(restoreRoot)).resolves.toBeUndefined();
    },
  );

  it("leaves no mark on the recovery folder when the marker fails and the rollback cannot finish", async () => {
    const backupDir = await makeTempDir("gc-backups-marker-and-rollback-fail-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-marker-and-rollback-fail-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await createCrashRetainedWal(databasePath, "older target");
    const recoveryRoot = path.join(restoreRoot, ".goatcitadel-sqlite-restore");
    const markerTemp = path.join(recoveryRoot, "restored-databases-in-place.json.tmp");
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (args[0] === markerTemp) handle.sync = async () => Promise.reject(new Error("EIO: i/o error"));
      return handle;
    });
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
      if (args[0] === path.join(recoveryRoot, "data", "index.db") && args[1] === databasePath) {
        throw new Error("injected SQLite rollback failure");
      }
      await rename(...args);
    });
    const afterDatabasesPublished = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterDatabasesPublished,
      }),
    ).rejects.toThrow(`SQLite restore rollback needs operator recovery: ${recoveryRoot}`);

    // The old main file is still in the folder, and the folder does not claim the restore finished.
    expect(afterDatabasesPublished).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(recoveryRoot, "data", "index.db"))).resolves.toBeTruthy();
    await expect(findSqliteRestoreRecovery(restoreRoot)).resolves.toEqual({ path: recoveryRoot, state: "holds_files" });
  });

  it("keeps the publish failure first when the folder cannot be removed after a full rollback", async () => {
    const backupDir = await makeTempDir("gc-backups-rollback-cleanup-fails-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-rollback-cleanup-fails-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await createCrashRetainedWal(databasePath, "older target");
    const recoveryRoot = path.join(restoreRoot, ".goatcitadel-sqlite-restore");
    const copyFile = fs.copyFile.bind(fs);
    vi.spyOn(fs, "copyFile").mockImplementation(async (...args: Parameters<typeof fs.copyFile>) => {
      if (args[1] === databasePath) throw new Error("injected SQLite publication failure.");
      await copyFile(...args);
    });
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (...args: Parameters<typeof fs.rm>) => {
      if (args[0] === recoveryRoot) throw new Error("EBUSY: resource busy or locked");
      await rm(...args);
    });

    await expect(
      restoreBackupOffline({ rootDir: restoreRoot, filePath: backupPath, backupDir, confirm: true }),
    ).rejects.toThrow(
      `injected SQLite publication failure. Every database file from before the restore was put back, but its recovery folder ${recoveryRoot} could not be removed: EBUSY: resource busy or locked`,
    );
    await expect(findSqliteRestoreRecovery(restoreRoot)).resolves.toEqual({ path: recoveryRoot, state: "empty" });
  });

  it("gives beforeRuntimeWrite the SHA-256 each database has once its restored copy is complete", async () => {
    const backupDir = await makeTempDir("gc-backups-restored-digests-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-restored-digests-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    const seen: Readonly<Record<string, string>>[] = [];

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        beforeRuntimeWrite: async (_databasePaths, restoredDigests) => {
          seen.push(restoredDigests);
        },
      }),
    ).resolves.toMatchObject({ restored: true });

    const published = createHash("sha256")
      .update(await fs.readFile(databasePath))
      .digest("hex");
    expect(seen).toEqual([{ [databasePath]: published }]);
    // The archive's own copy still has its WAL pages, so only the normalized copy matches.
    expect(published).not.toBe(
      createHash("sha256")
        .update(await fs.readFile(path.join(backupPath, "payload", "data", "index.db")))
        .digest("hex"),
    );
  });

  it("fails a restore whose afterDatabasesPublished throws, with the restored database left in place", async () => {
    const backupDir = await makeTempDir("gc-backups-after-publish-fails-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-after-publish-fails-");
    const refusal = new Error("could not record the restore");

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterDatabasesPublished: async () => {
          throw refusal;
        },
      }),
    ).rejects.toBe(refusal);
    const restored = new DatabaseSync(path.join(restoreRoot, "data", "index.db"), { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM backup_fixture WHERE id = 1").get()).toMatchObject({
        value: "selected backup A",
      });
    } finally {
      restored.close();
    }
  });

  it("runs afterRuntimeUnchanged when the restore fails before its first copy", async () => {
    const backupDir = await makeTempDir("gc-backups-fails-before-copy-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-fails-before-copy-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await createCrashRetainedWal(databasePath, "kept target");
    const original = await fs.readFile(databasePath);
    // The archive's first ordinary file is its transcript, whose folder cannot be made.
    const transcriptFolder = path.join(restoreRoot, "data", "transcripts");
    const mkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, "mkdir").mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
      if (args[0] === transcriptFolder) throw new Error("injected mkdir failure");
      return await mkdir(...args);
    });
    const copyFile = vi.spyOn(fs, "copyFile");
    const afterDatabasesPublished = vi.fn(async () => undefined);
    const afterRuntimeUnchanged = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterDatabasesPublished,
        afterRuntimeUnchanged,
      }),
    ).rejects.toThrow("injected mkdir failure");

    expect(copyFile.mock.calls.filter(([, target]) => String(target).startsWith(restoreRoot))).toEqual([]);
    expect(afterRuntimeUnchanged.mock.calls).toEqual([[[databasePath]]]);
    expect(afterDatabasesPublished).not.toHaveBeenCalled();
    await expect(fs.readFile(databasePath)).resolves.toEqual(original);
  });

  it("runs neither hook when publication fails after settings or transcripts were restored", async () => {
    const backupDir = await makeTempDir("gc-backups-copy-fails-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-copy-fails-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await createCrashRetainedWal(databasePath, "kept target");
    const original = await fs.readFile(databasePath);
    const auditTarget = path.join(restoreRoot, "data", "audit", "events.jsonl");
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
      if (args[1] === auditTarget) throw new Error("injected publication failure");
      await rename(...args);
    });
    const afterDatabasesPublished = vi.fn(async () => undefined);
    const afterRuntimeUnchanged = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterDatabasesPublished,
        afterRuntimeUnchanged,
      }),
    ).rejects.toThrow("injected publication failure");

    // The archive's transcript is already in place next to the database it did not replace.
    await expect(fs.readFile(path.join(restoreRoot, "data", "transcripts", "session.jsonl"), "utf8")).resolves.toBe(
      "{}\n",
    );
    await expect(fs.readFile(databasePath)).resolves.toEqual(original);
    expect(afterRuntimeUnchanged).not.toHaveBeenCalled();
    expect(afterDatabasesPublished).not.toHaveBeenCalled();
  });

  it("runs afterRuntimeUnchanged when its only change was a database publish that it rolled back", async () => {
    const backupDir = await makeTempDir("gc-backups-db-only-rollback-");
    const sourceDatabase = path.join(await makeTempDir("gc-db-only-source-"), "index.db");
    const db = new DatabaseSync(sourceDatabase);
    try {
      db.exec("CREATE TABLE backup_fixture (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
    } finally {
      db.close();
    }
    // An archive that holds only its database, so the publish is the restore's first change.
    const backupPath = await createManualBackup(backupDir, "db-only", [
      { payloadPath: "data/index.db", bytes: await fs.readFile(sourceDatabase) },
    ]);
    const restoreRoot = await makeTempDir("gc-restore-db-only-rollback-");
    const databasePath = path.join(restoreRoot, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await createCrashRetainedWal(databasePath, "kept target");
    const original = await Promise.all(["", "-wal", "-shm"].map((suffix) => fs.readFile(databasePath + suffix)));
    const copyFile = fs.copyFile.bind(fs);
    vi.spyOn(fs, "copyFile").mockImplementation(async (...args: Parameters<typeof fs.copyFile>) => {
      if (args[1] === databasePath) throw new Error("injected SQLite publication failure");
      await copyFile(...args);
    });
    const afterRuntimeUnchanged = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterRuntimeUnchanged,
      }),
    ).rejects.toThrow("injected SQLite publication failure");

    expect(afterRuntimeUnchanged.mock.calls).toEqual([[[databasePath]]]);
    await expect(
      Promise.all(["", "-wal", "-shm"].map((suffix) => fs.readFile(databasePath + suffix))),
    ).resolves.toEqual(original);
  });

  it("reports both failures when afterRuntimeUnchanged also fails", async () => {
    const backupDir = await makeTempDir("gc-backups-kept-hook-fails-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-kept-hook-fails-");
    const transcriptFolder = path.join(restoreRoot, "data", "transcripts");
    const mkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, "mkdir").mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
      if (args[0] === transcriptFolder) throw new Error("injected mkdir failure.");
      return await mkdir(...args);
    });

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterRuntimeUnchanged: async () => {
          throw new Error("the record could not be removed.");
        },
      }),
    ).rejects.toThrow("injected mkdir failure. the record could not be removed.");
  });

  it("reports the runtime unchanged when the first legacy file cannot be published", async () => {
    const backupDir = await makeTempDir("gc-backups-legacy-copy-fails-");
    const sourceRoot = await makeTempDir("gc-legacy-copy-fails-source-");
    const sourceDatabase = path.join(sourceRoot, "index.db");
    const db = new DatabaseSync(sourceDatabase);
    try {
      db.exec("CREATE TABLE backup_fixture (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
    } finally {
      db.close();
    }
    // No contract coverage, so this archive's index.db is published like data/index.db: only once
    // every other file is copied.
    const backupPath = await createManualBackup(backupDir, "legacy-copy-fails", [
      { payloadPath: "custom-data/index.db", bytes: await fs.readFile(sourceDatabase) },
      { payloadPath: "custom-data/notes.txt", bytes: Buffer.from("notes\n") },
    ]);
    const restoreRoot = await makeTempDir("gc-restore-legacy-copy-fails-");
    const databaseTarget = path.join(restoreRoot, "custom-data", "index.db");
    await fs.mkdir(path.dirname(databaseTarget), { recursive: true });
    await fs.writeFile(databaseTarget, "database from before the restore");
    const notesTarget = path.join(restoreRoot, "custom-data", "notes.txt");
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
      if (args[1] === notesTarget) throw new Error("injected publication failure");
      await rename(...args);
    });
    const afterDatabasesPublished = vi.fn(async () => undefined);
    const afterRuntimeUnchanged = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        afterDatabasesPublished,
        afterRuntimeUnchanged,
      }),
    ).rejects.toThrow("injected publication failure");

    await expect(fs.readFile(databaseTarget, "utf8")).resolves.toBe("database from before the restore");
    expect(afterRuntimeUnchanged.mock.calls).toEqual([[[databaseTarget]]]);
    expect(afterDatabasesPublished).not.toHaveBeenCalled();
  });

  it("refuses before changing anything while an earlier restore's SQLite recovery folder is left behind", async () => {
    const backupDir = await makeTempDir("gc-backups-recovery-left-");
    const backupPath = await createCommittedWalBackup(backupDir, "data/index.db");
    const restoreRoot = await makeTempDir("gc-restore-recovery-left-");
    const recoveryRoot = path.join(restoreRoot, ".goatcitadel-sqlite-restore");
    await fs.mkdir(path.join(recoveryRoot, "data"), { recursive: true });
    await fs.writeFile(path.join(recoveryRoot, "data", "index.db"), "database from before the earlier restore");
    const beforeRuntimeWrite = vi.fn(async () => undefined);

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        beforeRuntimeWrite,
      }),
    ).rejects.toThrow(
      "An earlier offline restore left its SQLite recovery folder behind, so this restore stopped before changing any data. " +
        `It left ${recoveryRoot}, which holds the database files from before it. ` +
        `Move the files in it back to the same places under ${restoreRoot}, replacing any there, then delete the folder. Then restore again.`,
    );
    expect(beforeRuntimeWrite).not.toHaveBeenCalled();
    await expect(fs.readdir(restoreRoot)).resolves.toEqual([".goatcitadel-sqlite-restore"]);
    await expect(fs.readFile(path.join(recoveryRoot, "data", "index.db"), "utf8")).resolves.toBe(
      "database from before the earlier restore",
    );
  });

  it("reports a legacy archive's database in another data folder as replaced, and keeps the runtime's upgrade-backup files", async () => {
    const backupDir = await makeTempDir("gc-backups-legacy-custom-data-");
    const sourceRoot = await makeTempDir("gc-legacy-custom-data-source-");
    const sourceDatabase = path.join(sourceRoot, "index.db");
    const db = new DatabaseSync(sourceDatabase);
    try {
      db.exec("CREATE TABLE backup_fixture (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
    } finally {
      db.close();
    }
    // No contract coverage, as in archives from before it was recorded.
    const backupPath = await createManualBackup(backupDir, "legacy-custom-data", [
      { payloadPath: "custom-data/index.db", bytes: await fs.readFile(sourceDatabase) },
      { payloadPath: "custom-data/last-started-build.json", bytes: Buffer.from('{"build":"1.0.0-abc"}\n') },
      { payloadPath: "custom-data/pre-upgrade-backups.json", bytes: Buffer.from('{"backups":[]}\n') },
    ]);
    const restoreRoot = await makeTempDir("gc-restore-legacy-custom-data-");
    // The runtime's own record, which the archive's copy must not replace.
    const runtimeMarker = path.join(restoreRoot, "custom-data", "last-started-build.json");
    await fs.mkdir(path.dirname(runtimeMarker), { recursive: true });
    await fs.writeFile(runtimeMarker, '{"restoredAt":"2026-12-01T00:00:00.000Z"}\n');
    const seen: (readonly string[])[] = [];
    const published: (readonly string[])[] = [];

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: backupPath,
        backupDir,
        confirm: true,
        beforeRuntimeWrite: async (databasePaths) => {
          seen.push(databasePaths);
        },
        afterDatabasesPublished: async (databasePaths) => {
          published.push(databasePaths);
        },
      }),
    ).resolves.toMatchObject({ restored: true });

    expect(seen).toEqual([[path.join(restoreRoot, "custom-data", "index.db")]]);
    expect(published).toEqual(seen);
    await expect(fs.readFile(runtimeMarker, "utf8")).resolves.toBe('{"restoredAt":"2026-12-01T00:00:00.000Z"}\n');
    await expect(fs.stat(path.join(restoreRoot, "custom-data", "pre-upgrade-backups.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.stat(path.join(restoreRoot, "custom-data", "index.db"))).resolves.toBeTruthy();
  });
});

async function createRuntimeFixture(): Promise<string> {
  const rootDir = await makeTempDir("gc-runtime-");
  await fs.mkdir(path.join(rootDir, "data", "transcripts"), { recursive: true });
  await fs.mkdir(path.join(rootDir, "data", "audit"), { recursive: true });
  await fs.mkdir(path.join(rootDir, "config"), { recursive: true });
  const db = new DatabaseSync(path.join(rootDir, "data", "index.db"));
  try {
    db.exec("CREATE TABLE backup_fixture (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
    db.exec("INSERT INTO backup_fixture (value) VALUES ('sqlite');");
  } finally {
    db.close();
  }
  await fs.writeFile(path.join(rootDir, "data", "transcripts", "session.jsonl"), '{"event":"hello"}\n', "utf8");
  await fs.writeFile(path.join(rootDir, "data", "audit", "events.jsonl"), '{"event":"audit"}\n', "utf8");
  await fs.writeFile(
    path.join(rootDir, "config", "assistant.config.json"),
    '{"database":{"driver":"sqlite"}}\n',
    "utf8",
  );
  return rootDir;
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function replaceWithForeignKeyViolation(databasePath: string): Promise<void> {
  await fs.rm(databasePath, { force: true });
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE parents (parent_id INTEGER PRIMARY KEY);
      CREATE TABLE children (
        child_id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parents(parent_id)
      );
      INSERT INTO children (child_id, parent_id) VALUES (1, 999);
    `);
  } finally {
    db.close();
  }
}

async function replaceBackupDatabaseWithChecksumValidCorruption(backupPath: string): Promise<void> {
  const databasePath = path.join(backupPath, "payload", "data", "index.db");
  const corruptBytes = Buffer.from("checksum-valid but not sqlite\n", "utf8");
  await fs.writeFile(databasePath, corruptBytes);
  const manifestPath = path.join(backupPath, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
    files: Array<{ path: string; sizeBytes: number; sha256: string }>;
  };
  const databaseEntry = manifest.files.find((file) => file.path === "data/index.db");
  if (!databaseEntry) {
    throw new Error("backup fixture is missing data/index.db");
  }
  databaseEntry.sizeBytes = corruptBytes.length;
  databaseEntry.sha256 = createHash("sha256").update(corruptBytes).digest("hex");
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function createManualBackup(
  backupDir: string,
  name: string,
  entries: Array<{ payloadPath: string; manifestPath?: string; bytes: Buffer }>,
  minimumSet?: {
    databasePaths: string[];
    transcriptPaths: string[];
    auditPaths: string[];
    configPaths: string[];
  },
): Promise<string> {
  const backupPath = path.join(backupDir, `${name}.backup`);
  for (const entry of entries) {
    const target = path.join(backupPath, "payload", entry.payloadPath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, entry.bytes);
  }
  const manifest = {
    backupId: name,
    createdAt: "2026-07-12T00:00:00.000Z",
    appVersion: "1.0.0",
    rootDir: "F:/code/personal-ai",
    files: entries.map((entry) => ({
      path: entry.manifestPath ?? entry.payloadPath,
      sizeBytes: entry.bytes.length,
      sha256: createHash("sha256").update(entry.bytes).digest("hex"),
    })),
    ...(minimumSet
      ? {
          contractCoverage: {
            contractVersion: "1.0",
            minimumSet,
          },
        }
      : {}),
  };
  await fs.writeFile(path.join(backupPath, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return backupPath;
}

/** An owned child exits without closing SQLite, retaining a real committed WAL rather than fabricated journal bytes. */
async function createCrashRetainedWal(databasePath: string, value: string): Promise<void> {
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("CREATE TABLE IF NOT EXISTS backup_fixture (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
    db.prepare("INSERT OR IGNORE INTO backup_fixture (id, value) VALUES (1, 'checkpoint base')").run();
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE);");
    db.prepare("UPDATE backup_fixture SET value = ? WHERE id = 1").run(process.argv[2]);
    process.exit(0);
  `,
      databasePath,
      value,
    ],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 },
  );
  expect(child.error, child.stderr).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  expect((await fs.stat(`${databasePath}-wal`)).size).toBeGreaterThan(32);
}

async function createCommittedWalBackup(
  backupDir: string,
  databaseRelativePath: string,
  hasContractCoverage = true,
): Promise<string> {
  const sourceRoot = await makeTempDir("gc-committed-wal-source-");
  const databasePath = path.join(sourceRoot, databaseRelativePath);
  await fs.mkdir(path.dirname(databasePath), { recursive: true });
  await createCrashRetainedWal(databasePath, "selected backup A");
  const entries = await Promise.all(
    [databaseRelativePath, `${databaseRelativePath}-wal`, `${databaseRelativePath}-shm`].map(async (payloadPath) => ({
      payloadPath,
      bytes: await fs.readFile(path.join(sourceRoot, payloadPath)),
    })),
  );
  entries.push(
    { payloadPath: "data/transcripts/session.jsonl", bytes: Buffer.from("{}\n") },
    { payloadPath: "data/audit/events.jsonl", bytes: Buffer.from("{}\n") },
    { payloadPath: "config/assistant.config.json", bytes: Buffer.from('{"database":{"driver":"sqlite"}}\n') },
  );
  const minimumSet = {
    databasePaths: [databaseRelativePath],
    transcriptPaths: ["data/transcripts/session.jsonl"],
    auditPaths: ["data/audit/events.jsonl"],
    configPaths: ["config/assistant.config.json"],
  };
  return createManualBackup(backupDir, "committed-wal", entries, hasContractCoverage ? minimumSet : undefined);
}
async function createWalSidecarBackup(backupDir: string): Promise<string> {
  const sourceRoot = await makeTempDir("gc-wal-source-");
  const databasePath = path.join(sourceRoot, "index.db");
  const db = new DatabaseSync(databasePath);
  let entries: Array<{ payloadPath: string; bytes: Buffer }>;
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE backup_fixture (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO backup_fixture (id, value) VALUES (1, 'wal snapshot');
      PRAGMA wal_checkpoint(TRUNCATE);
    `);
    entries = [
      { payloadPath: "data/index.db", bytes: await fs.readFile(databasePath) },
      { payloadPath: "data/index.db-shm", bytes: await fs.readFile(`${databasePath}-shm`) },
      { payloadPath: "data/index.db-wal", bytes: await fs.readFile(`${databasePath}-wal`) },
      { payloadPath: "data/transcripts/session.jsonl", bytes: Buffer.from("{}\n") },
      { payloadPath: "data/audit/events.jsonl", bytes: Buffer.from("{}\n") },
      {
        payloadPath: "config/assistant.config.json",
        bytes: Buffer.from('{"database":{"driver":"sqlite"}}\n'),
      },
    ];
  } finally {
    db.close();
  }
  return createManualBackup(backupDir, "wal-sidecar", entries, {
    databasePaths: ["data/index.db"],
    transcriptPaths: ["data/transcripts/session.jsonl"],
    auditPaths: ["data/audit/events.jsonl"],
    configPaths: ["config/assistant.config.json"],
  });
}

function createConfig(rootDir: string): GatewayRuntimeConfig {
  return {
    rootDir,
    dbPath: path.join(rootDir, "data", "index.db"),
    assistant: {
      dataDir: "data",
      transcriptsDir: "data/transcripts",
      auditDir: "data/audit",
      database: {
        driver: "sqlite",
        postgres: {
          mode: "external",
        },
        bundledPostgres: {},
      },
    },
  } as GatewayRuntimeConfig;
}

function createStorageMock(options?: {
  systemSetting?: unknown;
  realtimeCount?: number;
  dialect?: "sqlite" | "postgres";
  transcripts?: unknown;
  audit?: unknown;
  sqliteSourcePath?: string;
  snapshotImpl?: (destinationPath: string) => Promise<void>;
  backupJob?: { enabled: boolean; updatedAt?: string };
}) {
  let stored = options?.systemSetting;
  const createSqliteSnapshot = vi.fn(async (destinationPath: string) => {
    if (options?.snapshotImpl) {
      await options.snapshotImpl(destinationPath);
      return;
    }
    if (!options?.sqliteSourcePath) {
      throw new Error("SQLite snapshot test fixture is missing sqliteSourcePath");
    }
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.copyFile(options.sqliteSourcePath, destinationPath);
  });
  return {
    db: {
      dialect: options?.dialect ?? "sqlite",
    },
    transcripts: options?.transcripts,
    audit: options?.audit,
    gatewaySql: {
      dialect: options?.dialect ?? "sqlite",
      exec: vi.fn(),
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ count: options?.realtimeCount ?? 0 })),
      })),
    },
    systemSettings: {
      get: vi.fn(() => (stored === undefined ? undefined : { value: stored })),
      set: vi.fn((_key: string, value: unknown) => {
        stored = value;
      }),
    },
    realtimeEvents: {
      pruneOlderThan: vi.fn(),
    },
    cronJobs: {
      get: vi.fn(async () => options?.backupJob),
    },
    createSqliteSnapshot,
  } as never;
}

async function setAge(filePath: string, daysAgo: number): Promise<void> {
  const epochSeconds = (Date.now() - daysAgo * 24 * 60 * 60 * 1000) / 1000;
  await fs.utimes(filePath, epochSeconds, epochSeconds);
}
