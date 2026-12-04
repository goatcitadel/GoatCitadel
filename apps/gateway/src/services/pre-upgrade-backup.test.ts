import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayRuntimeConfig } from "../config.js";
import { readOperatorSummary } from "../startup-errors.js";
import { assertNoUnfinishedRestore, beginRestore, findPendingRestore } from "../unfinished-restore.js";
import { BackupRetentionService, verifyBackupOffline } from "./backup-retention-service.js";
import * as postgresBackup from "./postgres-backup-connection.js";
import * as nativePostgres from "../native-postgres-discovery.js";
import {
  PRE_UPGRADE_BACKUP_KEEP,
  PreUpgradeBackupError,
  ReleaseManifestError,
  StartedBuildRecordError,
  backupBeforeUpgrade,
  checkRestoreCanBeRecorded,
  recordDataRestored,
  recordStartedBuild,
  listRollbackBackupPairs,
  verifyRollbackBackupPair,
} from "./pre-upgrade-backup.js";

const tempRoots: string[] = [];
const SHA = "0123456789abcdef0123456789abcdef01234567";

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/** A packaged install: an app folder with its release manifest and a runtime root with real data. */
async function createInstall(options: { withDatabase?: boolean; version?: string } = {}) {
  const appDir = await makeTempDir("gc-pre-upgrade-app-");
  await fs.writeFile(
    path.join(appDir, "release-manifest.json"),
    JSON.stringify({ schemaVersion: 2, version: options.version ?? "1.0.0", sourceCommit: SHA }),
  );
  const rootDir = await makeTempDir("gc-pre-upgrade-root-");
  await fs.mkdir(path.join(rootDir, "data", "transcripts"), { recursive: true });
  await fs.mkdir(path.join(rootDir, "data", "audit"), { recursive: true });
  await fs.mkdir(path.join(rootDir, "config"), { recursive: true });
  await fs.writeFile(path.join(rootDir, "data", "transcripts", "session.jsonl"), '{"role":"user"}\n');
  await fs.writeFile(path.join(rootDir, "data", "audit", "events.jsonl"), '{"event":"start"}\n');
  await fs.writeFile(path.join(rootDir, "config", "assistant.config.json"), "{}\n");
  if (options.withDatabase !== false) {
    const db = new DatabaseSync(path.join(rootDir, "data", "index.db"));
    db.exec("CREATE TABLE conversations (title TEXT); INSERT INTO conversations VALUES ('kept across upgrades');");
    db.close();
  }
  const backupDir = await makeTempDir("gc-pre-upgrade-backups-");
  vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
  return { appDir, rootDir, backupDir, config: createConfig(rootDir) };
}

async function createStagedApp(version: string): Promise<string> {
  const stagingRoot = await makeTempDir("gc-pre-upgrade-stage-");
  const appDir = path.join(stagingRoot, "app");
  await fs.mkdir(appDir);
  await fs.writeFile(path.join(appDir, "release-manifest.json"), JSON.stringify({ version, sourceCommit: SHA }));
  return appDir;
}

function createConfig(rootDir: string, driver: "sqlite" | "postgres" = "sqlite"): GatewayRuntimeConfig {
  return {
    rootDir,
    dbPath: path.join(rootDir, "data", "index.db"),
    assistant: {
      dataDir: "data",
      transcriptsDir: "data/transcripts",
      auditDir: "data/audit",
      database: { driver, postgres: { mode: "external" }, bundledPostgres: {} },
    },
  } as GatewayRuntimeConfig;
}

async function listBackups(backupDir: string): Promise<string[]> {
  return (await fs.readdir(backupDir)).filter((name) => name.endsWith(".backup")).sort();
}

describe("backupBeforeUpgrade", () => {
  it("reuses a verified safety snapshot on retry and permits only the reviewed digest after restore", async () => {
    const install = await createInstall();
    const stagedApp = await createStagedApp("1.0.1");
    const previous = await backupBeforeUpgrade(install.config, { appDir: install.appDir });
    await recordStartedBuild(install.config, previous);
    const name = "pre-upgrade-rollback-" + "a".repeat(24);
    const options = { appDir: stagedApp, outgoingAppDir: install.appDir, rollbackBackupName: name };
    const first = await backupBeforeUpgrade(install.config, options);
    await expect(backupBeforeUpgrade(install.config, options)).resolves.toMatchObject({
      backupPath: path.join(install.backupDir, name + ".backup"),
    });

    const targetBuild = `1.0.0-${SHA}`;
    const verified = await verifyRollbackBackupPair(install.config, targetBuild, name);
    expect(first).toHaveProperty("backupPath", verified.filePath);
    expect((await listRollbackBackupPairs(install.config)).backups).toEqual([
      expect.objectContaining({ targetBuild, successorBuild: `1.0.1-${SHA}`, backupName: name }),
    ]);
    await recordDataRestored(install.config.dbPath);
    expect((await listRollbackBackupPairs(install.config)).backups).toEqual([]);
    await expect(verifyRollbackBackupPair(install.config, targetBuild, name)).rejects.toThrow("No verified backup");
    await expect(verifyRollbackBackupPair(install.config, targetBuild, name, "f".repeat(64))).rejects.toThrow(
      "The reviewed backup changed.",
    );
    await expect(verifyRollbackBackupPair(install.config, targetBuild, name, verified.manifestSha256)).resolves.toEqual(
      verified,
    );

    await fs.appendFile(path.join(verified.filePath, "manifest.json"), "\n");
    await expect(verifyRollbackBackupPair(install.config, targetBuild, name, verified.manifestSha256)).rejects.toThrow(
      "recorded rollback backup manifest changed",
    );
  });

  it("backs up the database before the first start of a new packaged build", async () => {
    const install = await createInstall();

    const outcome = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(outcome).toMatchObject({ status: "backed_up", build: `1.0.0-${SHA}` });
    const [backup] = await listBackups(install.backupDir);
    expect(backup).toMatch(/^pre-upgrade-1\.0\.0-0123456789ab-.+\.backup$/u);
    const verified = await verifyBackupOffline({ filePath: path.join(install.backupDir, backup!) });
    expect(verified).toMatchObject({ verified: true, contractVerified: true });
    const copy = new DatabaseSync(path.join(install.backupDir, backup!, "payload", "data", "index.db"), {
      readOnly: true,
    });
    try {
      expect(copy.prepare("SELECT title FROM conversations").get()).toEqual({ title: "kept across upgrades" });
    } finally {
      copy.close();
    }
  });

  it("does not back up again once that build has started", async () => {
    const install = await createInstall();
    const first = await backupBeforeUpgrade(install.config, { appDir: install.appDir });
    await recordStartedBuild(install.config, first);

    const again = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(again).toMatchObject({ status: "same_build" });
    expect(await listBackups(install.backupDir)).toHaveLength(1);
  });

  it("takes a new installer backup when the old launchable build may have written since a previous attempt", async () => {
    const install = await createInstall();
    const stage = await makeTempDir("gc-pre-upgrade-stage-");
    const appDir = path.join(stage, "app");
    await fs.mkdir(appDir);
    await fs.writeFile(
      path.join(appDir, "release-manifest.json"),
      JSON.stringify({ version: "1.0.1", sourceCommit: SHA }),
    );
    const options = { appDir, outgoingAppDir: install.appDir };
    const first = await backupBeforeUpgrade(install.config, options);
    const database = new DatabaseSync(install.config.dbPath);
    try {
      database.exec("INSERT INTO conversations VALUES ('added after setup stopped');");
    } finally {
      database.close();
    }

    const second = await backupBeforeUpgrade(install.config, options);

    expect(first.status).toBe("backed_up");
    if (second.status !== "backed_up") throw new Error("Expected a fresh installer backup");
    const snapshot = new DatabaseSync(path.join(second.backupPath, "payload", "data", "index.db"), { readOnly: true });
    try {
      expect(snapshot.prepare("SELECT title FROM conversations ORDER BY rowid").all()).toEqual([
        { title: "kept across upgrades" },
        { title: "added after setup stopped" },
      ]);
    } finally {
      snapshot.close();
    }
    await expect(backupBeforeUpgrade(install.config, { appDir })).resolves.toMatchObject({
      status: "already_backed_up",
      backupPath: second.backupPath,
    });
  });

  it("records the confirmed outgoing build with its verified pre-upgrade backup", async () => {
    const install = await createInstall();
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    const appDir = await createStagedApp("1.0.1");

    await backupBeforeUpgrade(install.config, { appDir, outgoingAppDir: install.appDir });

    const record = JSON.parse(
      await fs.readFile(path.join(install.rootDir, "data", "pre-upgrade-backups.json"), "utf8"),
    );
    expect(record.backups[0]).toMatchObject({ build: `1.0.1-${SHA}`, fromBuild: `1.0.0-${SHA}` });
    expect(record.backups[1]).not.toHaveProperty("fromBuild");
  });

  it("does not pair a backup with an outgoing installer that never started cleanly", async () => {
    const install = await createInstall();
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    const outgoingAppDir = await createStagedApp("1.0.1");
    const appDir = await createStagedApp("1.0.2");

    await backupBeforeUpgrade(install.config, { appDir, outgoingAppDir });

    const record = JSON.parse(
      await fs.readFile(path.join(install.rootDir, "data", "pre-upgrade-backups.json"), "utf8"),
    );
    expect(record.backups[0]).toMatchObject({ build: `1.0.2-${SHA}` });
    expect(record.backups[0]).not.toHaveProperty("fromBuild");
  });

  it("keeps a verified backup associated with a retained Windows build past ordinary pruning", async () => {
    const install = await createInstall({ version: "1.0.0" });
    const outgoingAppDir = await createStagedApp("1.0.0");
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: outgoingAppDir }));
    const sourceBuild = `1.0.0-${SHA}`;
    const retained = path.join(path.dirname(outgoingAppDir), "runtime", "updates", "installed", sourceBuild);
    await fs.mkdir(retained, { recursive: true });
    await fs.writeFile(path.join(retained, "evidence.json"), JSON.stringify({ schemaVersion: 1, build: sourceBuild }));

    const firstUpgrade = await backupBeforeUpgrade(install.config, {
      appDir: await createStagedApp("1.0.1"),
      outgoingAppDir,
    });
    if (firstUpgrade.status !== "backed_up") throw new Error("Expected the paired backup");
    await recordStartedBuild(install.config, firstUpgrade);
    for (const version of ["1.0.2", "1.0.3", "1.0.4"]) {
      const appDir = await createStagedApp(version);
      await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir, outgoingAppDir }));
    }

    await expect(verifyBackupOffline({ filePath: firstUpgrade.backupPath })).resolves.toMatchObject({
      verified: true,
      contractVerified: true,
    });
    expect(await listBackups(install.backupDir)).toHaveLength(PRE_UPGRADE_BACKUP_KEEP + 1);
  });

  it("requires integrity and contract verification before recording a backup as reusable", async () => {
    const install = await createInstall();
    const originalCreate = BackupRetentionService.prototype.createBackup;
    const damaged = vi.spyOn(BackupRetentionService.prototype, "createBackup").mockImplementationOnce(async function (
      this: BackupRetentionService,
      input,
    ) {
      const archive = await originalCreate.call(this, input);
      await fs.appendFile(path.join(archive.outputPath, "payload", "config", "assistant.config.json"), "damage");
      return archive;
    });
    vi.stubEnv("GOATCITADEL_PRE_UPGRADE_BACKUP", "off");

    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir })).rejects.toThrow(
      "The backup did not verify",
    );
    expect(damaged).toHaveBeenCalledOnce();
    const recordFile = path.join(install.rootDir, "data", "pre-upgrade-backups.json");
    expect(JSON.parse(await fs.readFile(recordFile, "utf8"))).toMatchObject({
      backups: [],
      pending: expect.any(String),
    });
    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir })).resolves.toMatchObject({
      status: "backed_up",
    });
  });

  it("backs up configured SQLite log paths and records a log directory observed empty", async () => {
    const install = await createInstall();
    const transcriptsDir = path.join(install.rootDir, "custom", "conversations");
    await fs.mkdir(transcriptsDir, { recursive: true });
    await fs.writeFile(path.join(transcriptsDir, "sentinel.jsonl"), "{}\n");
    install.config.assistant.transcriptsDir = transcriptsDir;
    install.config.assistant.auditDir = "custom/audit";

    const outcome = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    if (outcome.status !== "backed_up") throw new Error("Expected a verified SQLite upgrade backup");
    await expect(verifyBackupOffline({ filePath: outcome.backupPath })).resolves.toMatchObject({
      verified: true,
      contractVerified: true,
      manifest: {
        contractCoverage: {
          minimumSet: { transcriptPaths: ["custom/conversations/sentinel.jsonl"], auditPaths: [] },
          emptySqliteLogDirectories: { audit: "custom/audit" },
        },
      },
    });
  });

  it("keeps the first backup when a start fails before it is recorded and is retried", async () => {
    const install = await createInstall();
    await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    const retried = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(retried).toMatchObject({ status: "already_backed_up" });
    expect(await listBackups(install.backupDir)).toHaveLength(1);
  });

  it.each(["missing directory", "missing manifest", "corrupt database"] as const)(
    "stops before a retry when the recorded backup has a %s",
    async (damage) => {
      const install = await createInstall();
      const first = await backupBeforeUpgrade(install.config, { appDir: install.appDir });
      if (first.status !== "backed_up") throw new Error("Expected an upgrade backup");
      if (damage === "missing directory") {
        await fs.rm(first.backupPath, { recursive: true });
      } else if (damage === "missing manifest") {
        await fs.unlink(path.join(first.backupPath, "manifest.json"));
      } else {
        await fs.writeFile(path.join(first.backupPath, "payload", "data", "index.db"), "corrupted test fixture");
      }
      const createBackup = vi.fn();

      await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir, createBackup })).rejects.toThrow(
        /Recover the original backup before retrying this upgrade/u,
      );
      expect(createBackup).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["last-started-build.json", "{ damaged"],
    ["last-started-build.json", '{"build":"1.0.0","startedAt":"2030-01-01T00:00:00Z","dataGeneration":42}'],
    ["pre-upgrade-backups.json", "{ damaged"],
    ["pre-upgrade-backups.json", '{"backups":[{}]}'],
  ])("protects the original backup when %s is unreadable (%s)", async (filename, invalidRecord) => {
    const install = await createInstall();
    const options = { appDir: install.appDir };
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, options));
    await fs.writeFile(
      path.join(install.appDir, "release-manifest.json"),
      JSON.stringify({ version: "1.0.1", sourceCommit: SHA }),
    );
    const first = await backupBeforeUpgrade(install.config, options);
    if (first.status !== "backed_up") throw new Error("Expected a pre-upgrade recovery copy");
    const statePath = path.join(install.rootDir, "data", filename);
    await fs.writeFile(statePath, invalidRecord);
    const createBackup = vi.fn();

    await expect(backupBeforeUpgrade(install.config, { ...options, createBackup })).rejects.toThrow(
      /could not be read/u,
    );
    expect(createBackup).not.toHaveBeenCalled();
    await expect(fs.readFile(statePath, "utf8")).resolves.toBe(invalidRecord);
    await expect(verifyBackupOffline({ filePath: first.backupPath })).resolves.toMatchObject({ verified: true });
  });

  it.each(["1.0.0", "release..candidate"])("clears the interrupted upgrade backup for build %s", async (version) => {
    const install = await createInstall({ version });
    // The process stops partway through writing the backup, leaving its staging folder behind.
    const cutOff = backupBeforeUpgrade(install.config, {
      appDir: install.appDir,
      createBackup: async (name) => {
        expect(name).not.toContain("..");
        await fs.mkdir(path.join(install.backupDir, `${name}.backup.tmp-ab12cd34`, "payload"), { recursive: true });
        throw new Error("the process was stopped");
      },
    });
    await expect(cutOff).rejects.toBeInstanceOf(PreUpgradeBackupError);
    const [leftover] = (await fs.readdir(install.backupDir)).filter((name) => name.includes(".backup.tmp-"));
    // Another install sharing the backup folder may be writing its own upgrade backup right now.
    const otherInstall = path.join(
      install.backupDir,
      "pre-upgrade-1.0.0-0123456789ab-20250101t000000000z.backup.tmp-ffff0000",
    );
    await fs.mkdir(otherInstall);
    const unrelated = path.join(install.backupDir, "nightly.backup.tmp-ab12cd34");
    await fs.mkdir(unrelated);

    await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    await expect(fs.stat(path.join(install.backupDir, leftover!))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.stat(otherInstall)).isDirectory()).toBe(true);
    expect((await fs.stat(unrelated)).isDirectory()).toBe(true);
    expect(await listBackups(install.backupDir)).toHaveLength(1);
  });

  it("keeps each install's own backup when two share a backup folder and back up in the same millisecond", async () => {
    const first = await createInstall();
    const second = await createInstall();
    const secondDb = new DatabaseSync(second.config.dbPath);
    secondDb.exec("UPDATE conversations SET title = 'second install'");
    secondDb.close();
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", first.backupDir);
    const sameMoment = () => new Date("2026-11-30T00:00:00.000Z");

    const firstOutcome = await backupBeforeUpgrade(first.config, { appDir: first.appDir, now: sameMoment });
    const secondOutcome = await backupBeforeUpgrade(second.config, { appDir: second.appDir, now: sameMoment });

    expect(firstOutcome).toMatchObject({ status: "backed_up" });
    expect(secondOutcome).toMatchObject({ status: "backed_up" });
    expect(await listBackups(first.backupDir)).toHaveLength(2);
    const titleIn = (outcome: typeof firstOutcome) => {
      const backupPath = (outcome as { backupPath: string }).backupPath;
      const copy = new DatabaseSync(path.join(backupPath, "payload", "data", "index.db"), { readOnly: true });
      try {
        return copy.prepare("SELECT title FROM conversations").get();
      } finally {
        copy.close();
      }
    };
    expect(titleIn(firstOutcome)).toEqual({ title: "kept across upgrades" });
    expect(titleIn(secondOutcome)).toEqual({ title: "second install" });
    // A retry of each install reuses its own backup.
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", first.backupDir);
    expect(await backupBeforeUpgrade(first.config, { appDir: first.appDir })).toMatchObject({
      status: "already_backed_up",
      backupPath: (firstOutcome as { backupPath: string }).backupPath,
    });
    expect(await backupBeforeUpgrade(second.config, { appDir: second.appDir })).toMatchObject({
      status: "already_backed_up",
      backupPath: (secondOutcome as { backupPath: string }).backupPath,
    });
  });

  it("tells two builds apart by commit even when their long version names match", async () => {
    const version = `1.0.0-${"x".repeat(40)}`;
    const install = await createInstall({ version });
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    await fs.writeFile(
      path.join(install.appDir, "release-manifest.json"),
      JSON.stringify({ schemaVersion: 2, version, sourceCommit: SHA.replace("0", "f") }),
    );

    const outcome = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(outcome).toMatchObject({ status: "backed_up", build: `${version}-${SHA.replace("0", "f")}` });
    const names = await listBackups(install.backupDir);
    expect(names).toHaveLength(2);
    // The shortened folder name still carries the commit.
    expect(names.some((name) => name.includes("-f123456789ab-"))).toBe(true);
  });

  it("tells two builds of one version apart by their full commit", async () => {
    const install = await createInstall({ version: "1.0.0" });
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    // Same version, and the commits share their first 12 characters.
    const nextCommit = `${SHA.slice(0, -1)}8`;
    await fs.writeFile(
      path.join(install.appDir, "release-manifest.json"),
      JSON.stringify({ schemaVersion: 2, version: "1.0.0", sourceCommit: nextCommit }),
    );

    const outcome = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(outcome).toMatchObject({ status: "backed_up", build: `1.0.0-${nextCommit}` });
    expect(await listBackups(install.backupDir)).toHaveLength(2);
  });

  it("reuses its backup after a failed start even when the version name is long", async () => {
    const install = await createInstall({ version: "a".repeat(60) });
    const first = await backupBeforeUpgrade(install.config, { appDir: install.appDir });
    expect(first).toMatchObject({ status: "backed_up" });

    const retried = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(retried).toMatchObject({
      status: "already_backed_up",
      backupPath: (first as { backupPath: string }).backupPath,
    });
    expect(await listBackups(install.backupDir)).toHaveLength(1);
  });

  it("does not reuse a backup of data that has since been replaced", async () => {
    const install = await createInstall();
    await backupBeforeUpgrade(install.config, {
      appDir: install.appDir,
      now: () => new Date("2026-11-30T00:00:00.000Z"),
    });
    // Before this build ever starts cleanly, the data folder is replaced with different data.
    await fs.rm(path.join(install.rootDir, "data"), { recursive: true, force: true });
    await fs.mkdir(path.join(install.rootDir, "data"), { recursive: true });
    const db = new DatabaseSync(install.config.dbPath);
    db.exec("CREATE TABLE conversations (title TEXT); INSERT INTO conversations VALUES ('different data');");
    db.close();

    const outcome = await backupBeforeUpgrade(install.config, {
      appDir: install.appDir,
      now: () => new Date("2026-11-30T00:00:00.001Z"),
    });

    expect(outcome).toMatchObject({ status: "backed_up" });
    expect(await listBackups(install.backupDir)).toHaveLength(2);
  });

  it("backs up again when the next build is installed", async () => {
    const install = await createInstall({ version: "1.0.0" });
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    await fs.writeFile(
      path.join(install.appDir, "release-manifest.json"),
      JSON.stringify({ schemaVersion: 2, version: "1.0.1", sourceCommit: SHA.replace("0", "f") }),
    );

    const outcome = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(outcome).toMatchObject({
      status: "backed_up",
      build: `1.0.1-${SHA.replace("0", "f")}`,
      previousBuild: `1.0.0-${SHA}`,
    });
    expect(await listBackups(install.backupDir)).toHaveLength(2);
  });

  it("backs up again when an older build is reinstalled after a newer one ran", async () => {
    const install = await createInstall({ version: "1.0.0" });
    const writeManifest = (version: string, commit: string) =>
      fs.writeFile(
        path.join(install.appDir, "release-manifest.json"),
        JSON.stringify({ schemaVersion: 2, version, sourceCommit: commit }),
      );
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    await writeManifest("1.0.1", SHA.replace("0", "f"));
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    await writeManifest("1.0.0", SHA);

    // The first 1.0.0 backup predates everything 1.0.1 wrote, so it can't stand in for this start.
    const outcome = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(outcome).toMatchObject({ status: "backed_up", previousBuild: `1.0.1-${SHA.replace("0", "f")}` });
    expect(await listBackups(install.backupDir)).toHaveLength(3);
  });

  it.each([2, 0])("does not reuse a backup from before a clean start recorded at hour %s", async (restartHour) => {
    const install = await createInstall({ version: "1.0.0" });
    const writeManifest = (version: string) =>
      fs.writeFile(
        path.join(install.appDir, "release-manifest.json"),
        JSON.stringify({ schemaVersion: 2, version, sourceCommit: SHA }),
      );
    // Fixed times after today, so a start recorded at the wall clock would sort before them.
    const at = (hour: number) => new Date(Date.UTC(2030, 0, 1, hour));
    await recordStartedBuild(
      install.config,
      await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(0) }),
      at(0),
    );
    // 1.0.1 backs up 1.0.0's data, then fails to start before changing the database.
    await writeManifest("1.0.1");
    await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(1) });
    // 1.0.0 is put back, starts cleanly and writes more data.
    await writeManifest("1.0.0");
    const restarted = await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(restartHour) });
    expect(restarted).toMatchObject({ status: "same_build" });
    await recordStartedBuild(install.config, restarted, at(restartHour));
    await writeManifest("1.0.1");

    const outcome = await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(3) });

    expect(outcome).toMatchObject({ status: "backed_up", build: `1.0.1-${SHA}` });
  });

  it("does not reuse an upgrade backup taken before an offline restore replaced the data", async () => {
    const install = await createInstall({ version: "1.0.0" });
    const at = (hour: number) => new Date(Date.UTC(2030, 0, 1, hour));
    await recordStartedBuild(
      install.config,
      await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(0) }),
      at(0),
    );
    // 1.0.1 backs up 1.0.0's data, then fails to start. The operator restores a different archive.
    await fs.writeFile(
      path.join(install.appDir, "release-manifest.json"),
      JSON.stringify({ schemaVersion: 2, version: "1.0.1", sourceCommit: SHA }),
    );
    await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(1) });
    await recordDataRestored(install.config.dbPath, at(2));

    const retried = await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(3) });

    expect(retried).toEqual({ status: "backed_up", build: `1.0.1-${SHA}`, backupPath: expect.any(String) });
    expect(await listBackups(install.backupDir)).toHaveLength(3);
    // A retry after that backup reuses it: it was taken of the restored data.
    const { backupPath } = retried as { backupPath: string };
    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(4) })).resolves.toEqual({
      status: "already_backed_up",
      build: `1.0.1-${SHA}`,
      backupPath,
    });
  });

  it("never reuses an upgrade backup taken before a restore, even when the clock was set back since", async () => {
    const install = await createInstall({ version: "1.0.0" });
    const at = (hour: number) => new Date(Date.UTC(2030, 0, 1, hour));
    await recordStartedBuild(
      install.config,
      await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(0) }),
      at(0),
    );
    await fs.writeFile(
      path.join(install.appDir, "release-manifest.json"),
      JSON.stringify({ schemaVersion: 2, version: "1.0.1", sourceCommit: SHA }),
    );
    // 1.0.1 backs up at 05:00 and fails to start. The clock is then set back, and the restore runs at 02:00.
    await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(5) });
    await recordDataRestored(install.config.dbPath, at(2));

    const retried = await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(3) });

    expect(retried).toEqual({ status: "backed_up", build: `1.0.1-${SHA}`, backupPath: expect.any(String) });
    // The next retry reuses the backup of the restored data.
    const { backupPath } = retried as { backupPath: string };
    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(4) })).resolves.toEqual({
      status: "already_backed_up",
      build: `1.0.1-${SHA}`,
      backupPath,
    });
    // The superseded backups stay listed, so they are still kept and pruned like the others.
    const record = JSON.parse(
      await fs.readFile(path.join(install.rootDir, "data", "pre-upgrade-backups.json"), "utf8"),
    ) as { backups: unknown[] };
    expect(record.backups).toEqual([
      {
        build: `1.0.1-${SHA}`,
        name: expect.any(String),
        createdAt: at(3).toISOString(),
        manifestSha256: expect.any(String),
      },
      {
        build: `1.0.1-${SHA}`,
        name: expect.any(String),
        createdAt: at(5).toISOString(),
        dataGeneration: expect.any(String),
        manifestSha256: expect.any(String),
        superseded: true,
      },
      {
        build: `1.0.0-${SHA}`,
        name: expect.any(String),
        createdAt: at(0).toISOString(),
        superseded: true,
        manifestSha256: expect.any(String),
      },
    ]);
  });

  it("backs up even the build that last started once a restore replaced the data, until it starts again", async () => {
    const install = await createInstall();
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    // The restored archive may come from an older build, whose data this build would migrate.
    await recordDataRestored(install.config.dbPath);

    const afterRestore = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(afterRestore).toMatchObject({ status: "backed_up" });
    expect(afterRestore).not.toHaveProperty("previousBuild");
    await recordStartedBuild(install.config, afterRestore);
    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir })).resolves.toMatchObject({
      status: "same_build",
    });
  });

  it("treats a restore record as a restore even when its time cannot be read", async () => {
    const install = await createInstall();
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    await recordDataRestored(install.config.dbPath);
    await fs.writeFile(path.join(install.rootDir, "data", "last-started-build.json"), '{"restoredAt":"not a time"}\n');

    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir })).resolves.toMatchObject({
      status: "backed_up",
    });
  });

  it("reuses the backup of the restored data even when the clock was set back after the restore", async () => {
    const install = await createInstall();
    const at = (hour: number) => new Date(Date.UTC(2030, 0, 1, hour));
    await recordDataRestored(install.config.dbPath, at(5));
    // The clock is set back. The first start after the restore backs up the restored data at 03:00
    // and fails partway through its migrations.
    const first = await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(3) });
    expect(first).toMatchObject({ status: "backed_up" });

    // The retry must not back up the half-migrated data in place of the good copy.
    const { backupPath } = first as { backupPath: string };
    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(4) })).resolves.toEqual({
      status: "already_backed_up",
      build: `1.0.0-${SHA}`,
      backupPath,
    });
    expect(await listBackups(install.backupDir)).toHaveLength(1);
  });

  it("stops a restore whose upgrade backup record is there but cannot be read, and changes nothing", async () => {
    const install = await createInstall();
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    const recordPath = path.join(install.rootDir, "data", "pre-upgrade-backups.json");
    const markerPath = path.join(install.rootDir, "data", "last-started-build.json");
    // Its backups could not be marked, and would be reused for the restored data once it reads again.
    await fs.writeFile(recordPath, "{ damaged");
    const markerBefore = await fs.readFile(markerPath, "utf8");

    await expect(checkRestoreCanBeRecorded(install.config.dbPath)).rejects.toThrow(
      `Could not read the restore's records in ${path.dirname(recordPath)}, so the restore stopped before changing any data. ` +
        `The upgrade backup record ${recordPath} could not be read (`,
    );
    // Recording the restore after it reads the same way, rather than leaving those backups unmarked.
    await expect(recordDataRestored(install.config.dbPath)).rejects.toThrow(
      `Could not record the restore in ${path.dirname(recordPath)}. The upgrade backup record ${recordPath} could not be read (`,
    );
    await expect(fs.readFile(markerPath, "utf8")).resolves.toBe(markerBefore);
    await expect(fs.readFile(recordPath, "utf8")).resolves.toBe("{ damaged");
  });

  it("lets a restore go ahead when its upgrade backup record reads or is not there yet, and changes nothing", async () => {
    const install = await createInstall();
    await expect(checkRestoreCanBeRecorded(install.config.dbPath)).resolves.toBeUndefined();
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    const recordPath = path.join(install.rootDir, "data", "pre-upgrade-backups.json");
    const recordBefore = await fs.readFile(recordPath, "utf8");

    await expect(checkRestoreCanBeRecorded(install.config.dbPath)).resolves.toBeUndefined();
    await expect(fs.readFile(recordPath, "utf8")).resolves.toBe(recordBefore);
  });

  describe("an offline restore after a failed upgrade", () => {
    /** 1.0.0 started cleanly, then 1.0.1 backed up its data and failed partway through migrating it. */
    async function failedUpgrade() {
      const install = await createInstall({ version: "1.0.0" });
      const at = (hour: number) => new Date(Date.UTC(2030, 0, 1, hour));
      await recordStartedBuild(
        install.config,
        await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(0) }),
        at(0),
      );
      await fs.writeFile(
        path.join(install.appDir, "release-manifest.json"),
        JSON.stringify({ schemaVersion: 2, version: "1.0.1", sourceCommit: SHA }),
      );
      const upgrade = (await backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => at(1) })) as {
        backupPath: string;
      };
      return { ...install, at, upgradeBackup: upgrade.backupPath };
    }

    /** What the restore command records before it copies anything. */
    async function beginRecordedRestore(install: { rootDir: string; config: GatewayRuntimeConfig }) {
      await checkRestoreCanBeRecorded(install.config.dbPath);
      return await beginRestore(install.rootDir, { backup: "older.backup", databasePaths: [install.config.dbPath] });
    }

    it("keeps reusing the upgrade backup, and lets the Gateway start, when the restore fails before its first copy", async () => {
      const install = await failedUpgrade();
      const started = await beginRecordedRestore(install);
      // A folder cannot be made before the first copy, so the half-migrated database and everything else are as they were.
      await started.revert();

      await expect(assertNoUnfinishedRestore(install.rootDir)).resolves.toBeUndefined();
      await expect(
        backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => install.at(2) }),
      ).resolves.toEqual({ status: "already_backed_up", build: `1.0.1-${SHA}`, backupPath: install.upgradeBackup });
    });

    it("backs up the restored data instead once the restored database is in place", async () => {
      const install = await failedUpgrade();
      const started = await beginRecordedRestore(install);
      for (const databasePath of started.databasePaths) await recordDataRestored(databasePath, install.at(2));
      await started.finish();

      await expect(assertNoUnfinishedRestore(install.rootDir)).resolves.toBeUndefined();
      const afterRestore = await backupBeforeUpgrade(install.config, {
        appDir: install.appDir,
        now: () => install.at(3),
      });
      expect(afterRestore).toEqual({ status: "backed_up", build: `1.0.1-${SHA}`, backupPath: expect.any(String) });
      expect((afterRestore as { backupPath: string }).backupPath).not.toBe(install.upgradeBackup);
    });

    /** What `--clear-pending` records before it removes the unfinished-restore record. */
    async function clearPendingRestore(install: { rootDir: string; at: (hour: number) => Date }) {
      const pending = await findPendingRestore(install.rootDir);
      const replaced = await pending!.findReplacedDatabases();
      for (const databasePath of replaced) await recordDataRestored(databasePath, install.at(2));
      await pending!.finish();
      return replaced;
    }

    it("keeps the Gateway from starting after a restore that copied other files but not the database, and clearing it keeps the upgrade backup", async () => {
      const install = await failedUpgrade();
      const recordPath = path.join(install.rootDir, "data", "pre-upgrade-backups.json");
      await beginRecordedRestore(install);
      const recordBefore = await fs.readFile(recordPath, "utf8");
      // The restore is killed, or fails, after copying settings or transcripts and before the database is published.

      await expect(assertNoUnfinishedRestore(install.rootDir)).rejects.toThrow(
        "An offline restore of older.backup, started ",
      );
      await expect(fs.readFile(recordPath, "utf8")).resolves.toBe(recordBefore);

      // The half-migrated database is still the file the restore found, so its backup stays reusable.
      await expect(clearPendingRestore(install)).resolves.toEqual([]);
      await expect(assertNoUnfinishedRestore(install.rootDir)).resolves.toBeUndefined();
      await expect(
        backupBeforeUpgrade(install.config, { appDir: install.appDir, now: () => install.at(3) }),
      ).resolves.toEqual({ status: "already_backed_up", build: `1.0.1-${SHA}`, backupPath: install.upgradeBackup });
    });

    it("keeps the Gateway from starting after a restore cut off once the database was replaced, and clearing it reuses no backup", async () => {
      const install = await failedUpgrade();
      await beginRecordedRestore(install);
      // The restore is killed after publishing the database and before recording it: the old file was
      // moved aside and the archive's copied into place.
      const restored = path.join(install.rootDir, "restored.db");
      const db = new DatabaseSync(restored);
      db.exec("CREATE TABLE conversations (title TEXT); INSERT INTO conversations VALUES ('from the archive');");
      db.close();
      await fs.rename(install.config.dbPath, path.join(install.rootDir, "old-index.db"));
      await fs.copyFile(restored, install.config.dbPath);

      await expect(assertNoUnfinishedRestore(install.rootDir)).rejects.toThrow(
        "An offline restore of older.backup, started ",
      );
      await expect(clearPendingRestore(install)).resolves.toEqual([install.config.dbPath]);

      await expect(assertNoUnfinishedRestore(install.rootDir)).resolves.toBeUndefined();
      const afterClear = await backupBeforeUpgrade(install.config, {
        appDir: install.appDir,
        now: () => install.at(3),
      });
      expect(afterClear).toMatchObject({ status: "backed_up" });
      expect((afterClear as { backupPath: string }).backupPath).not.toBe(install.upgradeBackup);
    });
  });

  it("records a restore when there is no upgrade backup record yet", async () => {
    const install = await createInstall();

    await recordDataRestored(install.config.dbPath, new Date(Date.UTC(2030, 0, 1)));

    await expect(fs.readFile(path.join(install.rootDir, "data", "last-started-build.json"), "utf8")).resolves.toBe(
      '{"restoredAt":"2030-01-01T00:00:00.000Z"}\n',
    );
  });

  it("explains a restore that cannot be recorded beside its database", async () => {
    const install = await createInstall();
    const markerPath = path.join(install.rootDir, "data", "last-started-build.json");
    await fs.mkdir(markerPath);

    await expect(recordDataRestored(install.config.dbPath)).rejects.toThrow(
      `Could not record the restore in ${path.dirname(markerPath)}. `,
    );
  });

  it("explains a started-build record that cannot be written", async () => {
    const install = await createInstall();
    const outcome = await backupBeforeUpgrade(install.config, { appDir: install.appDir });
    // A folder where the record file belongs makes the write fail.
    await fs.mkdir(path.join(install.rootDir, "data", "last-started-build.json"));

    const attempt = recordStartedBuild(install.config, outcome);

    await expect(attempt).rejects.toBeInstanceOf(StartedBuildRecordError);
    const error = await attempt.catch((caught: unknown) => caught);
    expect(readOperatorSummary(error)).toMatch(/could not save a file in its data folder/u);
  });

  it("skips a fresh install that has no database yet", async () => {
    const install = await createInstall({ withDatabase: false });

    expect(await backupBeforeUpgrade(install.config, { appDir: install.appDir })).toMatchObject({
      status: "fresh_install",
    });
    expect(await listBackups(install.backupDir)).toEqual([]);
  });

  it("does nothing outside a packaged install", async () => {
    const install = await createInstall();
    const sourceCheckout = await makeTempDir("gc-pre-upgrade-source-");

    expect(await backupBeforeUpgrade(install.config, { appDir: sourceCheckout })).toEqual({ status: "not_packaged" });
    expect(await listBackups(install.backupDir)).toEqual([]);
  });

  it("backs up a build whose release manifest lists its whole payload", async () => {
    const install = await createInstall();
    // A real manifest lists every payload file, so it runs to megabytes (0.9.11's is about 4 MiB).
    const files = Array.from({ length: 20_000 }, (_, index) => ({
      path: `app/node_modules/package-${index}/index.js`,
      sha256: SHA,
    }));
    await fs.writeFile(
      path.join(install.appDir, "release-manifest.json"),
      JSON.stringify({ schemaVersion: 2, version: "1.0.0", sourceCommit: SHA, payload: { files } }),
    );

    expect(await backupBeforeUpgrade(install.config, { appDir: install.appDir })).toMatchObject({
      status: "backed_up",
      build: `1.0.0-${SHA}`,
    });
    expect(await listBackups(install.backupDir)).toHaveLength(1);
  });

  it("stops before the database changes when the release manifest cannot be read", async () => {
    const install = await createInstall();
    await fs.writeFile(path.join(install.appDir, "release-manifest.json"), '{"version": "1.0.0", "sourceCommit": ');

    const attempt = backupBeforeUpgrade(install.config, { appDir: install.appDir });

    await expect(attempt).rejects.toBeInstanceOf(ReleaseManifestError);
    await expect(attempt).rejects.toThrow(/could not read its release manifest/u);
    await expect(attempt).rejects.toThrow(/Reinstall GoatCitadel and try again/u);
    const error = await attempt.catch((caught: unknown) => caught);
    expect(readOperatorSummary(error)).toBe(
      "GoatCitadel's installed files look damaged, so it stopped before changing anything. Reinstall GoatCitadel, then start it again. Open Logs for details.",
    );
    expect(await listBackups(install.backupDir)).toEqual([]);
  });

  it.each([
    {},
    { version: "1.0.0" },
    { version: " ", sourceCommit: SHA },
    { version: "1.0.0", source: { commit: " " } },
  ])("stops before backup or migration when the release identity is incomplete (%j)", async (manifest) => {
    const install = await createInstall();
    await fs.writeFile(path.join(install.appDir, "release-manifest.json"), JSON.stringify(manifest));

    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir })).rejects.toBeInstanceOf(
      ReleaseManifestError,
    );
    expect(await listBackups(install.backupDir)).toEqual([]);
  });

  it("still refuses a damaged release manifest when the former opt-out is set", async () => {
    const install = await createInstall();
    await fs.writeFile(path.join(install.appDir, "release-manifest.json"), "not json\n");
    vi.stubEnv("GOATCITADEL_PRE_UPGRADE_BACKUP", "off");

    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir })).rejects.toBeInstanceOf(
      ReleaseManifestError,
    );
    expect(await listBackups(install.backupDir)).toEqual([]);
  });

  it("backs up and verifies a database too large to read in one piece", async () => {
    const install = await createInstall();
    const readWhole = fs.readFile.bind(fs);
    // Node refuses to read a file over 2 GiB whole; stand in for one with the payload's database copy.
    vi.spyOn(fs, "readFile").mockImplementation((async (file: Parameters<typeof fs.readFile>[0], options?: never) => {
      if (String(file).replaceAll("\\", "/").endsWith("/payload/data/index.db")) {
        throw Object.assign(new RangeError("File size is greater than 2 GiB"), { code: "ERR_FS_FILE_TOO_LARGE" });
      }
      return await readWhole(file, options);
    }) as typeof fs.readFile);

    expect(await backupBeforeUpgrade(install.config, { appDir: install.appDir })).toMatchObject({
      status: "backed_up",
    });
    const [backup] = await listBackups(install.backupDir);
    expect(await verifyBackupOffline({ filePath: path.join(install.backupDir, backup!) })).toMatchObject({
      verified: true,
      contractVerified: true,
    });
  });

  it("writes a verified backup even when the former opt-out is set", async () => {
    const install = await createInstall();
    vi.stubEnv("GOATCITADEL_PRE_UPGRADE_BACKUP", "off");

    expect(await backupBeforeUpgrade(install.config, { appDir: install.appDir })).toMatchObject({
      status: "backed_up",
    });
    expect(await listBackups(install.backupDir)).toHaveLength(1);
  });

  it("still refuses a damaged started-build marker when the former opt-out is set", async () => {
    const install = await createInstall();
    const marker = path.join(install.rootDir, "data", "last-started-build.json");
    await fs.writeFile(marker, "{ damaged");
    vi.stubEnv("GOATCITADEL_PRE_UPGRADE_BACKUP", "off");
    const createBackup = vi.fn();

    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir, createBackup })).rejects.toThrow(
      /started.build/i,
    );
    expect(createBackup).not.toHaveBeenCalled();
    await expect(fs.readFile(marker, "utf8")).resolves.toBe("{ damaged");
  });

  it("stops before the database changes when the backup cannot be written", async () => {
    const install = await createInstall();
    const blocked = path.join(install.backupDir, "not-a-folder");
    await fs.writeFile(blocked, "a file where the backup folder should be\n");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", blocked);

    const attempt = backupBeforeUpgrade(install.config, { appDir: install.appDir });

    await expect(attempt).rejects.toBeInstanceOf(PreUpgradeBackupError);
    await expect(attempt).rejects.toThrow(/could not create and verify an upgrade backup for 1\.0\.0-0123456789ab/u);
    const error = await attempt.catch((caught: unknown) => caught);
    expect(readOperatorSummary(error)).toBe(
      "GoatCitadel could not back up your data before upgrading, so it stopped before changing anything. Free some disk space and press Retry. Open Logs for details.",
    );
  });

  it("stops when SQLite cannot be accessed instead of treating it as a fresh install", async () => {
    const install = await createInstall();
    const access = fs.access.bind(fs);
    const denied = Object.assign(new Error("Cannot access the configured database"), { code: "EACCES" });
    vi.spyOn(fs, "access").mockImplementation(async (filePath, mode) => {
      if (filePath === install.config.dbPath) throw denied;
      return access(filePath, mode);
    });
    const createBackup = vi.fn();

    await expect(backupBeforeUpgrade(install.config, { appDir: install.appDir, createBackup })).rejects.toBe(denied);
    expect(createBackup).not.toHaveBeenCalled();
    expect(await listBackups(install.backupDir)).toEqual([]);
  });

  it("publishes and verifies the Postgres dump through the default backup service", async () => {
    const install = await createInstall({ withDatabase: false });
    const config = createConfig(install.rootDir, "postgres");
    config.assistant.database.postgres = {
      ...config.assistant.database.postgres,
      connectionString: "postgresql://fixture@127.0.0.1/upgrade_fixture",
      pool: { min: 0, max: 1, idleTimeoutMs: 1000, connectionTimeoutMs: 1000 },
    };
    vi.stubEnv("GOATCITADEL_PG_DUMP_PATH", "fixture-pg-dump");
    const dumpBytes = Buffer.from("PGDMP\0mock database dump bytes");
    const dump = vi.spyOn(postgresBackup, "runNativePostgresDump").mockImplementation(async (_command, outputPath) => {
      await fs.writeFile(outputPath, dumpBytes);
    });
    vi.spyOn(nativePostgres, "discoverNativePostgresTool").mockReturnValue("fixture-pg-restore");
    const inspect = vi.spyOn(postgresBackup, "readPostgresDumpOffline").mockResolvedValue(undefined);

    const outcome = await backupBeforeUpgrade(config, { appDir: install.appDir });

    if (outcome.status !== "backed_up") throw new Error("Expected a published Postgres upgrade backup");
    expect(dump).toHaveBeenCalledExactlyOnceWith(
      "fixture-pg-dump",
      expect.stringMatching(/[\\/]database[\\/]postgres\.dump$/u),
      expect.objectContaining({ uri: expect.stringContaining("/upgrade_fixture") }),
      expect.any(Object),
    );
    expect(inspect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        filePath: expect.stringMatching(/[\\/]database[\\/]postgres\.dump$/u),
        command: expect.stringMatching(/pg_restore|fixture-pg-restore/u),
      }),
    );
    inspect.mockRejectedValueOnce(new Error("truncated fixture"));
    await expect(backupBeforeUpgrade(config, { appDir: install.appDir })).rejects.toThrow("could not be verified");
    const dumpPath = path.join(outcome.backupPath, "payload", "database", "postgres.dump");
    await expect(fs.readFile(dumpPath)).resolves.toEqual(dumpBytes);
    if (process.platform !== "win32") expect((await fs.stat(dumpPath)).mode & 0o777).toBe(0o600);
    await expect(verifyBackupOffline({ filePath: outcome.backupPath, upgradeConfig: config })).resolves.toMatchObject({
      verified: true,
      contractVerified: true,
      manifest: { contractCoverage: { minimumSet: { databasePaths: ["database/postgres.dump"] } } },
    });
  });

  it("retains the pre-migration copy across consecutive failed starts of different builds", async () => {
    const install = await createInstall();
    const options = { appDir: install.appDir };
    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, options));
    const writeVersion = (version: string) =>
      fs.writeFile(path.join(install.appDir, "release-manifest.json"), JSON.stringify({ version, sourceCommit: SHA }));
    await writeVersion("1.0.1");
    const first = await backupBeforeUpgrade(install.config, options);
    if (first.status !== "backed_up") throw new Error("Expected the original recovery copy");
    const db = new DatabaseSync(install.config.dbPath);
    try {
      db.exec("UPDATE conversations SET title = 'partially migrated'");
    } finally {
      db.close();
    }

    for (const version of ["1.0.2", "1.0.3", "1.0.4", "1.0.5"]) {
      await writeVersion(version);
      await expect(backupBeforeUpgrade(install.config, options)).resolves.toMatchObject({ status: "backed_up" });
    }

    expect(await listBackups(install.backupDir)).toHaveLength(PRE_UPGRADE_BACKUP_KEEP);
    const original = new DatabaseSync(path.join(first.backupPath, "payload", "data", "index.db"), { readOnly: true });
    try {
      expect(original.prepare("SELECT title FROM conversations").get()).toEqual({ title: "kept across upgrades" });
    } finally {
      original.close();
    }

    await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, options));
    await writeVersion("1.0.6");
    await backupBeforeUpgrade(install.config, options);
    await expect(fs.stat(first.backupPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it(`keeps only its own newest ${PRE_UPGRADE_BACKUP_KEEP} upgrade backups and leaves other backups alone`, async () => {
    const install = await createInstall({ version: "1.0.0" });
    // Another install's upgrade backups and an ordinary backup share the folder.
    for (const name of ["pre-upgrade-0.9.1-a", "nightly"]) {
      const dir = path.join(install.backupDir, `${name}.backup`);
      await fs.mkdir(dir);
      await fs.utimes(dir, new Date("2026-01-01"), new Date("2026-01-01"));
    }
    for (const version of ["1.0.0", "1.0.1", "1.0.2", "1.0.3"]) {
      await fs.writeFile(
        path.join(install.appDir, "release-manifest.json"),
        JSON.stringify({ schemaVersion: 2, version, sourceCommit: SHA }),
      );
      await recordStartedBuild(install.config, await backupBeforeUpgrade(install.config, { appDir: install.appDir }));
    }

    const remaining = await listBackups(install.backupDir);
    const own = remaining.filter((name) => name.startsWith("pre-upgrade-1.0."));
    expect(own).toHaveLength(PRE_UPGRADE_BACKUP_KEEP);
    expect(own.some((name) => name.startsWith("pre-upgrade-1.0.0-"))).toBe(false);
    expect(remaining).toContain("pre-upgrade-0.9.1-a.backup");
    expect(remaining).toContain("nightly.backup");
  });
});
