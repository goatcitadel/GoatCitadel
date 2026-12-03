import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __backupRetentionInternals,
  BackupRetentionService,
  restoreBackupOffline,
} from "./backup-retention-service.js";
import type { GatewayRuntimeConfig } from "../config.js";
import { publishRestoredFile } from "./backup-restore-destination.js";

// Regression coverage for SECURITY_AUDIT_2026-05-15 — S8 (restored credential
// files locked to 0600 owner-only perms instead of inheriting the archive's
// default umask). World-readable .env / config/*.json on restore would leak
// OAuth tokens, API keys, signing secrets to any other user on the host.

const tempRoots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function createSensitiveRuntimeFixture(): Promise<string> {
  const rootDir = await makeTempDir("gc-runtime-sec-");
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
  // Write a sensitive credential file with overly permissive perms to mimic a
  // tarball-style restore that inherited 0644 from the archive.
  await fs.writeFile(path.join(rootDir, "config", "auth.json"), '{"token":"deadbeef"}\n', "utf8");
  if (process.platform !== "win32") {
    await fs.chmod(path.join(rootDir, "config", "auth.json"), 0o644);
  }
  return rootDir;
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
        postgres: { mode: "external" },
        bundledPostgres: {},
      },
    },
  } as GatewayRuntimeConfig;
}

function createStorageMock(databasePath: string) {
  return {
    gatewaySql: {
      exec: vi.fn(),
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ count: 0 })),
      })),
    },
    systemSettings: {
      get: vi.fn(() => undefined),
      set: vi.fn(),
    },
    realtimeEvents: {
      pruneOlderThan: vi.fn(),
    },
    createSqliteSnapshot: vi.fn(async (destinationPath: string) => {
      await fs.mkdir(path.dirname(destinationPath), { recursive: true });
      await fs.copyFile(databasePath, destinationPath);
    }),
  } as never;
}

describe("pg_dump failure redaction", () => {
  const connectionString = "postgresql://goat:fixture-pw@127.0.0.1:45432/goatcitadel";

  it("strips the credentialed connection string from execFileSync's argv echo", () => {
    const error = new Error(`Command failed: pg_dump --format=custom --file out.dump ${connectionString}`);

    const redacted = __backupRetentionInternals.redactPgDumpFailure(error, connectionString);

    expect(redacted).not.toContain("fixture-pw");
    expect(redacted).toContain("[redacted connection string]");
  });

  it("prefers stderr and still masks credentials in any other postgres URL", () => {
    const error = Object.assign(new Error("Command failed"), {
      stderr: "pg_dump: error: connection to postgres://other:fixture-pw-two@db/x failed\n",
    });

    const redacted = __backupRetentionInternals.redactPgDumpFailure(error, connectionString);

    expect(redacted).not.toContain("fixture-pw-two");
    expect(redacted).toContain("postgres://[redacted]@db/x");
  });
});

describe("restoreBackupOffline — credential perms (S8)", () => {
  it("rejects an archive output whose parent is a directory link", async () => {
    const sourceRoot = await createSensitiveRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-jail-");
    const external = await makeTempDir("gc-external-jail-");
    await fs.symlink(external, path.join(backupDir, "linked"), "junction");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const service = new BackupRetentionService({
      storage: createStorageMock(path.join(sourceRoot, "data", "index.db")),
      config: createConfig(sourceRoot),
    });

    await expect(service.createBackup({ outputPath: "linked/test.backup" })).rejects.toThrow(
      "Backup destination must use regular files and directories",
    );
    expect(await fs.readdir(external)).toEqual([]);
  });

  it("keeps the existing credential file when staging permissions cannot be restricted", async () => {
    const runtime = await makeTempDir("gc-restore-permission-");
    const source = path.join(runtime, "staged-auth.json");
    const target = path.join(runtime, "config", "auth.json");
    await fs.mkdir(path.dirname(target));
    await fs.writeFile(source, "new fixture");
    await fs.writeFile(target, "original fixture");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    const chmod = vi.spyOn(fs, "chmod").mockRejectedValueOnce(new Error("permission denied"));
    try {
      await expect(publishRestoredFile(runtime, target, source, "config/auth.json")).rejects.toThrow("permission denied");
    } finally {
      chmod.mockRestore();
      Object.defineProperty(process, "platform", platform);
    }
    await expect(fs.readFile(target, "utf8")).resolves.toBe("original fixture");
    await expect(fs.readdir(path.dirname(target))).resolves.toEqual(["auth.json"]);
  });

  it("rejects a linked destination directory before calling the restore bookkeeping hook", async () => {
    const sourceRoot = await createSensitiveRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-sec-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);
    const service = new BackupRetentionService({
      storage: createStorageMock(path.join(sourceRoot, "data", "index.db")),
      config: createConfig(sourceRoot),
    });
    const created = await service.createBackup({ name: "restore-destination" });
    const restoreRoot = await makeTempDir("gc-restore-sec-");
    const external = await makeTempDir("gc-external-sec-");
    await fs.symlink(external, path.join(restoreRoot, "config"), "junction");
    const beforeRuntimeWrite = vi.fn();

    await expect(
      restoreBackupOffline({
        rootDir: restoreRoot,
        filePath: created.outputPath,
        confirm: true,
        backupDir,
        beforeRuntimeWrite,
      }),
    ).rejects.toThrow("Backup destination must use regular files and directories");
    expect(beforeRuntimeWrite).not.toHaveBeenCalled();
    expect(await fs.readdir(external)).toEqual([]);
  });

  it("locks restored config/*.json files to 0600 on POSIX even when the archive contained 0644", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sourceRoot = await createSensitiveRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-sec-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);

    const service = new BackupRetentionService({
      storage: createStorageMock(path.join(sourceRoot, "data", "index.db")),
      config: createConfig(sourceRoot),
    });
    const created = await service.createBackup({ name: "sec-suite" });

    // Tamper with backup payload to leave perms world-readable, then restore.
    const payloadAuth = path.join(created.outputPath, "payload", "config", "auth.json");
    await fs.chmod(payloadAuth, 0o644);

    const restoreRoot = await makeTempDir("gc-restore-sec-");
    await restoreBackupOffline({
      rootDir: restoreRoot,
      filePath: created.outputPath,
      confirm: true,
      backupDir,
    });

    const restoredAuth = path.join(restoreRoot, "config", "auth.json");
    const info = await fs.stat(restoredAuth);
    expect(info.mode & 0o777).toBe(0o600);

    // Non-sensitive contract files are restored with default perms — no
    // need to lock them down.
    const transcriptInfo = await fs.stat(path.join(restoreRoot, "data", "transcripts", "session.jsonl"));
    expect(transcriptInfo.mode & 0o777).not.toBe(0o600);
  });

  it("leaves non-sensitive contract paths (data/*) untouched on restore", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sourceRoot = await createSensitiveRuntimeFixture();
    const backupDir = await makeTempDir("gc-backups-sec2-");
    vi.stubEnv("GOATCITADEL_BACKUP_DIR", backupDir);

    const service = new BackupRetentionService({
      storage: createStorageMock(path.join(sourceRoot, "data", "index.db")),
      config: createConfig(sourceRoot),
    });
    const created = await service.createBackup({ name: "sec-2" });
    const restoreRoot = await makeTempDir("gc-restore-sec2-");
    await restoreBackupOffline({
      rootDir: restoreRoot,
      filePath: created.outputPath,
      confirm: true,
      backupDir,
    });

    const audit = await fs.stat(path.join(restoreRoot, "data", "audit", "events.jsonl"));
    // Default umask leaves audit/transcript readable; that's correct — those
    // are operational logs, not credentials.
    expect(audit.mode & 0o777).not.toBe(0o600);
  });
});
