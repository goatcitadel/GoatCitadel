import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import fs, { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyBackupAtPath } from "./backup-verify.js";

const TEMP_ROOTS: string[] = [];

afterEach(async () => {
  while (TEMP_ROOTS.length > 0) {
    const next = TEMP_ROOTS.pop();
    if (next) {
      await rm(next, { recursive: true, force: true });
    }
  }
});

describe("verifyBackupAtPath", () => {
  it("rejects an archive whose payload is a linked directory", async () => {
    const backupPath = await createDatabaseBackedCoverageFixture("postgres");
    const payload = path.join(backupPath, "payload");
    const detachedPayload = path.join(path.dirname(backupPath), "detached-payload");
    await rename(payload, detachedPayload);
    await symlink(detachedPayload, payload, "junction");
    const inspect = vi.fn(async () => undefined);

    await expect(verifyBackupAtPath(backupPath, inspect)).resolves.toMatchObject({
      verified: false,
      issues: [{ code: "backup_materialization_failed" }],
    });
    expect(inspect).not.toHaveBeenCalled();
  });

  it("fails closed when a path disappears while creating the private snapshot", async () => {
    const backupPath = await createDatabaseBackedCoverageFixture("postgres");
    const inspect = vi.fn(async () => undefined);
    const copy = vi.spyOn(fs, "cp").mockRejectedValueOnce(Object.assign(new Error("Path disappeared"), { code: "ENOENT" }));
    try {
      await expect(verifyBackupAtPath(backupPath, inspect)).resolves.toMatchObject({
        verified: false,
        issues: [{ code: "backup_materialization_failed" }],
      });
      expect(inspect).not.toHaveBeenCalled();
    } finally {
      copy.mockRestore();
    }
  });

  it("uses the declared Postgres dump for database-backed transcript and audit coverage", async () => {
    const backupPath = await createDatabaseBackedCoverageFixture("postgres");
    const result = await verifyBackupAtPath(backupPath, async () => undefined);

    expect(result).toMatchObject({ verified: true, contractVerified: true, filesVerified: 2, issues: [] });
    expect(result.contractCoverage.reasons).toEqual([]);
    for (const section of ["transcripts", "audit"] as const) {
      expect(result.contractCoverage.minimumSet[section]).toEqual({
        expectedPaths: ["database/postgres.dump"],
        verifiedPaths: ["database/postgres.dump"],
        missingPaths: [],
        verified: true,
      });
    }
  });

  it.each(["missing", "corrupt", "undeclared"] as const)(
    "rejects %s Postgres dumps as transcript and audit coverage",
    async (mode) => {
      const backupPath = await createDatabaseBackedCoverageFixture("postgres");
      if (mode === "missing") {
        await rm(path.join(backupPath, "payload", "database", "postgres.dump"));
      } else if (mode === "corrupt") {
        await writeFile(path.join(backupPath, "payload", "database", "postgres.dump"), "damaged");
      } else {
        const manifestPath = path.join(backupPath, "manifest.json");
        const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
        manifest.contractCoverage.minimumSet.databasePaths = [];
        await writeFile(manifestPath, JSON.stringify(manifest));
      }

      const result = await verifyBackupAtPath(backupPath, async () => undefined);
      expect(result.contractVerified).toBe(false);
      expect(result.contractCoverage.minimumSet.transcripts.verified).toBe(false);
      expect(result.contractCoverage.minimumSet.audit.verified).toBe(false);
    },
  );

  it("still requires explicitly declared external audit files for Postgres backups", async () => {
    const backupPath = await createDatabaseBackedCoverageFixture("postgres");
    const manifestPath = path.join(backupPath, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.contractCoverage.minimumSet.auditPaths = ["data/audit/missing.jsonl"];
    await writeFile(manifestPath, JSON.stringify(manifest));

    const result = await verifyBackupAtPath(backupPath);
    expect(result.contractVerified).toBe(false);
    expect(result.contractCoverage.reasons).toContain("minimum_set_audit_incomplete");
  });

  it("does not treat SQLite databases as file-backed transcript or audit coverage", async () => {
    const backupPath = await createDatabaseBackedCoverageFixture("valid");
    const result = await verifyBackupAtPath(backupPath);

    expect(result.verified).toBe(true);
    expect(result.contractVerified).toBe(false);
    expect(result.contractCoverage.reasons).toEqual(
      expect.arrayContaining(["minimum_set_transcripts_missing", "minimum_set_audit_missing"]),
    );
  });

  it("verifies a valid backup directory", async () => {
    const backupPath = await createBackupFixture("valid");
    const result = await verifyBackupAtPath(backupPath);
    expect(result.verified).toBe(true);
    expect(result.contractVerified).toBe(true);
    expect(result.filesVerified).toBe(4);
    expect(result.issues).toEqual([]);
    expect(result.contractCoverage.minimumSet.config.verified).toBe(true);
  });

  it("flags missing and unexpected payload files", async () => {
    const backupPath = await createBackupFixture("extra-file");
    const result = await verifyBackupAtPath(backupPath);
    expect(result.verified).toBe(false);
    expect(result.contractVerified).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("payload_untracked_file");
  });

  it("returns a failed verification if the payload path is a file", async () => {
    const backupPath = await createBackupFixture("valid");
    const payload = path.join(backupPath, "payload");
    await rename(payload, path.join(backupPath, "detached-payload"));
    await writeFile(payload, "not a directory");

    const result = await verifyBackupAtPath(backupPath);

    expect(result.verified).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "payload_missing" }));
  });

  it("keeps PostgreSQL coverage unverified when earlier issues prevented inspection", async () => {
    const backupPath = await createBackupFixture("postgres");
    const inspect = vi.fn(async () => undefined);
    await writeFile(path.join(backupPath, "payload", "config", "llm-providers.json"), "bad");

    const result = await verifyBackupAtPath(backupPath, inspect);

    expect(inspect).not.toHaveBeenCalled();
    expect(result.contractCoverage.minimumSet.database.verified).toBe(false);
  });

  it.each([false, true])("rejects Windows file/directory conflicts in either order (parent first: %s)", async (parentFirst) => {
    const backupPath = await createBackupFixture("valid");
    const manifestPath = path.join(backupPath, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const entries = [ "config/Foo", "config/foo/settings.json" ];
    if (!parentFirst) entries.reverse();
    manifest.files.push(...entries.map((member) => ({ ...manifest.files[0], path: member })));
    await writeFile(manifestPath, JSON.stringify(manifest));

    const result = await verifyBackupAtPath(backupPath);

    expect(result.issues).toContainEqual(expect.objectContaining({ code: "manifest_conflicting_path", path: entries[1] }));
  });

  it("rejects manifest traversal paths", async () => {
    const backupPath = await createBackupFixture("traversal");
    const result = await verifyBackupAtPath(backupPath);
    expect(result.verified).toBe(false);
    expect(result.contractVerified).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("manifest_invalid_path");
  });

  it.each(["config/settings.json.", "config/settings.json ", "config/settings.json:extra", "config/AUX.json"])(
    "rejects ambiguous Windows manifest path %s",
    async (manifestMember) => {
      const backupPath = await createBackupFixture("valid");
      const manifestPath = path.join(backupPath, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.files.push({ ...manifest.files[0], path: manifestMember });
      await writeFile(manifestPath, JSON.stringify(manifest));

      const result = await verifyBackupAtPath(backupPath);

      expect(result.issues).toContainEqual(expect.objectContaining({
        code: "manifest_invalid_path",
        path: manifestMember,
      }));
    },
  );

  it("accepts a declared descendant whose directory begins with two dots", async () => {
    const backupPath = await createBackupFixture("valid");
    const manifestPath = path.join(backupPath, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const bytes = Buffer.from("retained fixture");
    await mkdir(path.join(backupPath, "payload", "..settings"));
    await writeFile(path.join(backupPath, "payload", "..settings", "state.json"), bytes);
    manifest.files.push({
      path: "..settings/state.json",
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    await writeFile(manifestPath, JSON.stringify(manifest));

    await expect(verifyBackupAtPath(backupPath)).resolves.toMatchObject({ verified: true, contractVerified: true });
  });

  it("reports a changed declared file as mismatched only", async () => {
    const backupPath = await createBackupFixture("valid");
    const member = "config/llm-providers.json";
    await writeFile(path.join(backupPath, "payload", member), "short");

    const result = await verifyBackupAtPath(backupPath);

    expect(result.issues.filter((issue) => issue.path === member).map((issue) => issue.code)).toEqual([
      "payload_size_mismatch",
    ]);
  });

  it.skipIf(process.platform === "win32")("rejects a literal backslash in a POSIX payload name", async () => {
    const backupPath = await createBackupFixture("valid");
    const payload = path.join(backupPath, "payload");
    const bytes = await readFile(path.join(payload, "config", "llm-providers.json"));
    await writeFile(path.join(payload, "config\\llm-providers.json"), bytes);

    const result = await verifyBackupAtPath(backupPath);

    expect(result.verified).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: "payload_invalid_path", path: "config\\llm-providers.json" }),
    );
  });

  it("reports legacy manifests as integrity-verified but contract-incomplete", async () => {
    const backupPath = await createBackupFixture("legacy");
    const result = await verifyBackupAtPath(backupPath);
    expect(result.verified).toBe(true);
    expect(result.contractVerified).toBe(false);
    expect(result.contractCoverage.legacyManifest).toBe(true);
    expect(result.contractCoverage.reasons).toContain("legacy_manifest_missing_contract_coverage");
  });

  it("fails contract verification for manifest-valid backups that miss part of the minimum set", async () => {
    const backupPath = await createBackupFixture("contract-incomplete");
    const result = await verifyBackupAtPath(backupPath);
    expect(result.verified).toBe(true);
    expect(result.contractVerified).toBe(false);
    expect(result.contractCoverage.minimumSet.audit.verified).toBe(false);
    expect(result.contractCoverage.minimumSet.audit.expectedPaths).toEqual(["data/audit/missing.jsonl"]);
    expect(result.contractCoverage.minimumSet.audit.missingPaths).toEqual(["data/audit/missing.jsonl"]);
    expect(result.contractCoverage.reasons).toContain("minimum_set_audit_incomplete");
  });

  it("rejects a checksum-valid payload whose SQLite database is corrupt", async () => {
    const backupPath = await createBackupFixture("corrupt-sqlite");

    const result = await verifyBackupAtPath(backupPath);

    expect(result.verified).toBe(false);
    expect(result.contractVerified).toBe(false);
    expect(result.filesVerified).toBe(4);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "sqlite_integrity_check_failed",
        path: "data/index.db",
      }),
    );
    expect(result.contractCoverage.minimumSet.database).toMatchObject({
      verified: false,
      missingPaths: ["data/index.db"],
    });
  });

  it("rejects a checksum-valid SQLite payload with foreign key violations", async () => {
    const backupPath = await createBackupFixture("foreign-key-violation");

    const result = await verifyBackupAtPath(backupPath);

    expect(result.verified).toBe(false);
    expect(result.contractVerified).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "sqlite_foreign_key_check_failed",
        path: "data/index.db",
      }),
    );
    expect(result.contractCoverage.minimumSet.database.verified).toBe(false);
  });

  it("requires semantic inspection even when Postgres dump checksums match", async () => {
    const backupPath = await createBackupFixture("postgres");

    const result = await verifyBackupAtPath(backupPath);

    expect(result).toMatchObject({
      verified: false,
      contractVerified: false,
      filesVerified: 4,
      issues: [{ code: "postgres_archive_unreadable" }],
    });
    expect(result.contractCoverage.minimumSet.database).toMatchObject({
      expectedPaths: ["database/postgres.dump"],
      verified: false,
    });
  });

  it("rejects a legacy SQLite payload using a noncanonical Windows-equivalent path spelling", async () => {
    const backupPath = await createBackupFixture("legacy-case-corrupt");

    const result = await verifyBackupAtPath(backupPath);

    expect(result.verified).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "manifest_invalid_path",
        path: "Data/index.db",
      }),
    );
  });

  it("returns canonical manifest paths when raw records use Windows separators", async () => {
    const backupPath = await createBackupFixture("postgres-backslash");

    const result = await verifyBackupAtPath(backupPath, async () => undefined);

    expect(result.verified).toBe(true);
    expect(result.manifest?.files[0]?.path).toBe("database/postgres.dump");
    expect(result.contractCoverage.minimumSet.database.expectedPaths).toEqual(["database/postgres.dump"]);
  });

  it("checks the integrity of an extensionless SQLite database declared in the contract", async () => {
    const backupPath = await createBackupFixture("extensionless-corrupt");

    const result = await verifyBackupAtPath(backupPath);

    expect(result.verified).toBe(false);
    expect(result.issues.some((issue) => issue.path === "data/runtime")).toBe(true);
  });
});

async function createBackupFixture(
  mode:
    | "valid"
    | "extra-file"
    | "traversal"
    | "legacy"
    | "contract-incomplete"
    | "corrupt-sqlite"
    | "extensionless-corrupt"
    | "foreign-key-violation"
    | "postgres"
    | "legacy-case-corrupt"
    | "postgres-backslash",
): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "goatcitadel-backup-verify-"));
  TEMP_ROOTS.push(root);
  const backupPath = path.join(root, "fixture.backup");
  await mkdir(path.join(backupPath, "payload", "data", "transcripts"), { recursive: true });
  await mkdir(path.join(backupPath, "payload", "data", "audit"), { recursive: true });
  await mkdir(path.join(backupPath, "payload", "config"), { recursive: true });

  const sqliteBytes =
    mode === "corrupt-sqlite" || mode === "legacy-case-corrupt" || mode === "extensionless-corrupt"
      ? Buffer.from("this is not a sqlite database\n", "utf8")
      : await createSqliteDatabaseBytes(root, mode === "foreign-key-violation");
  const databaseFile =
    mode === "postgres" || mode === "postgres-backslash"
      ? {
          path: "database/postgres.dump",
          bytes: Buffer.from("opaque postgres custom dump bytes\n", "utf8"),
        }
      : {
          path: mode === "legacy-case-corrupt" ? "Data/index.db" : mode === "extensionless-corrupt" ? "data/runtime" : "data/index.db",
          bytes: sqliteBytes,
        };
  const manifestDatabasePath = mode === "postgres-backslash" ? "database\\postgres.dump" : databaseFile.path;

  const payloadFiles = [
    databaseFile,
    {
      path: "data/transcripts/session.jsonl",
      bytes: Buffer.from('{"event":"transcript"}\n', "utf8"),
    },
    {
      path: "data/audit/audit.jsonl",
      bytes: Buffer.from('{"event":"audit"}\n', "utf8"),
    },
    {
      path: "config/llm-providers.json",
      bytes: Buffer.from('{"providers":[]}\n', "utf8"),
    },
  ];

  for (const entry of payloadFiles) {
    const fullPath = path.join(backupPath, "payload", entry.path);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, entry.bytes);
  }

  const manifest = {
    backupId: "fixture-1",
    createdAt: "2026-03-12T12:00:00.000Z",
    appVersion: "1.0.0",
    rootDir: "F:/code/personal-ai",
    files: payloadFiles.map((entry) => ({
      path:
        mode === "traversal" && entry.path === "data/index.db"
          ? "../outside.txt"
          : entry === databaseFile
            ? manifestDatabasePath
            : entry.path,
      sizeBytes: entry.bytes.length,
      sha256: createHash("sha256").update(entry.bytes).digest("hex"),
    })),
    ...(mode === "legacy" || mode === "legacy-case-corrupt"
      ? {}
      : {
          contractCoverage: {
            contractVersion: "1.0",
            minimumSet: {
              databasePaths: [manifestDatabasePath],
              transcriptPaths: ["data/transcripts/session.jsonl"],
              auditPaths: mode === "contract-incomplete" ? ["data/audit/missing.jsonl"] : ["data/audit/audit.jsonl"],
              configPaths: ["config/llm-providers.json"],
            },
          },
        }),
  };

  if (mode === "extra-file") {
    await writeFile(path.join(backupPath, "payload", "unexpected.txt"), "hello\n", "utf8");
  }

  await writeFile(path.join(backupPath, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return backupPath;
}

async function createDatabaseBackedCoverageFixture(mode: "postgres" | "valid"): Promise<string> {
  const backupPath = await createBackupFixture(mode);
  const manifestPath = path.join(backupPath, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const minimumSet = manifest.contractCoverage.minimumSet;
  for (const filePath of [...minimumSet.transcriptPaths, ...minimumSet.auditPaths]) {
    await rm(path.join(backupPath, "payload", filePath));
  }
  manifest.files = manifest.files.filter(
    (file: { path: string }) => ![...minimumSet.transcriptPaths, ...minimumSet.auditPaths].includes(file.path),
  );
  minimumSet.transcriptPaths = [];
  minimumSet.auditPaths = [];
  await writeFile(manifestPath, JSON.stringify(manifest));
  return backupPath;
}

async function createSqliteDatabaseBytes(root: string, includeForeignKeyViolation: boolean): Promise<Buffer> {
  const databasePath = path.join(root, "source.db");
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE parents (parent_id INTEGER PRIMARY KEY);
      CREATE TABLE children (
        child_id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parents(parent_id)
      );
      INSERT INTO parents (parent_id) VALUES (1);
      INSERT INTO children (child_id, parent_id) VALUES (1, ${includeForeignKeyViolation ? 999 : 1});
    `);
  } finally {
    db.close();
  }
  return readFile(databasePath);
}
