import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayRuntimeConfig } from "../config.js";
import { readOperatorSummary } from "../startup-errors.js";
import { verifyBackupOffline } from "./backup-retention-service.js";
import {
  PRE_UPGRADE_BACKUP_KEEP,
  PreUpgradeBackupError,
  backupBeforeUpgrade,
  recordStartedBuild,
} from "./pre-upgrade-backup.js";

const tempRoots: string[] = [];
const SHA = "0123456789abcdef0123456789abcdef01234567";

afterEach(async () => {
  vi.unstubAllEnvs();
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
  it("backs up the database before the first start of a new packaged build", async () => {
    const install = await createInstall();

    const outcome = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(outcome).toMatchObject({ status: "backed_up", build: "1.0.0-0123456789ab" });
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

  it("keeps the first backup when a start fails before it is recorded and is retried", async () => {
    const install = await createInstall();
    await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    const retried = await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    expect(retried).toMatchObject({ status: "already_backed_up" });
    expect(await listBackups(install.backupDir)).toHaveLength(1);
  });

  it("clears a half-written upgrade backup left by a start that was cut off", async () => {
    const install = await createInstall();
    const leftover = path.join(
      install.backupDir,
      "pre-upgrade-1.0.0-0123456789ab-20261130t000000z.backup.tmp-ab12cd34",
    );
    await fs.mkdir(path.join(leftover, "payload"), { recursive: true });
    const unrelated = path.join(install.backupDir, "nightly.backup.tmp-ab12cd34");
    await fs.mkdir(unrelated);

    await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    await expect(fs.stat(leftover)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.stat(unrelated)).isDirectory()).toBe(true);
    expect(await listBackups(install.backupDir)).toHaveLength(1);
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
      build: "1.0.1-f123456789ab",
      previousBuild: "1.0.0-0123456789ab",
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

    expect(outcome).toMatchObject({ status: "backed_up", previousBuild: "1.0.1-f123456789ab" });
    expect(await listBackups(install.backupDir)).toHaveLength(3);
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

  it("can be switched off", async () => {
    const install = await createInstall();
    vi.stubEnv("GOATCITADEL_PRE_UPGRADE_BACKUP", "off");

    expect(await backupBeforeUpgrade(install.config, { appDir: install.appDir })).toMatchObject({
      status: "disabled",
    });
    expect(await listBackups(install.backupDir)).toEqual([]);
  });

  it("stops before the database changes when the backup cannot be written", async () => {
    const install = await createInstall();
    const blocked = path.join(install.backupDir, "not-a-folder");
    await fs.writeFile(blocked, "a file where the backup folder should be\n");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", blocked);

    const attempt = backupBeforeUpgrade(install.config, { appDir: install.appDir });

    await expect(attempt).rejects.toBeInstanceOf(PreUpgradeBackupError);
    await expect(attempt).rejects.toThrow(/could not back up your data before starting 1\.0\.0-0123456789ab/u);
    await expect(attempt).rejects.toThrow(/GOATCITADEL_PRE_UPGRADE_BACKUP=off/u);
    const error = await attempt.catch((caught: unknown) => caught);
    expect(readOperatorSummary(error)).toBe(
      "GoatCitadel could not back up your data before upgrading, so it stopped before changing anything. Free some disk space and press Retry. Open Logs for details.",
    );
  });

  it("backs up a Postgres install, which has no database file to look for", async () => {
    const install = await createInstall({ withDatabase: false });
    const createBackup = vi.fn(async (name: string) => ({
      outputPath: path.join(install.backupDir, `${name}.backup`),
    }));

    const outcome = await backupBeforeUpgrade(createConfig(install.rootDir, "postgres"), {
      appDir: install.appDir,
      createBackup,
    });

    expect(outcome).toMatchObject({ status: "backed_up" });
    expect(createBackup).toHaveBeenCalledWith(expect.stringMatching(/^pre-upgrade-1\.0\.0-0123456789ab-/u));
  });

  it(`keeps only the newest ${PRE_UPGRADE_BACKUP_KEEP} upgrade backups and leaves other backups alone`, async () => {
    const install = await createInstall();
    for (const name of ["pre-upgrade-0.9.1-a", "pre-upgrade-0.9.2-b", "pre-upgrade-0.9.3-c", "nightly"]) {
      const dir = path.join(install.backupDir, `${name}.backup`);
      await fs.mkdir(dir);
      await fs.utimes(dir, new Date("2026-01-01"), new Date("2026-01-01"));
    }

    await backupBeforeUpgrade(install.config, { appDir: install.appDir });

    const remaining = await listBackups(install.backupDir);
    expect(remaining.filter((name) => name.startsWith("pre-upgrade-"))).toHaveLength(PRE_UPGRADE_BACKUP_KEEP);
    expect(remaining).toContain("nightly.backup");
    expect(remaining.some((name) => name.startsWith("pre-upgrade-1.0.0-"))).toBe(true);
  });
});
