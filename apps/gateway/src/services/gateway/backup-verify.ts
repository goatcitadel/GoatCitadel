import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  BackupManifestContractCoverageRecord,
  BackupManifestRecord,
  BackupVerifyContractCoverageRecord,
  BackupVerifyContractSection,
  BackupVerifyIssue,
  BackupVerifyResponse,
} from "@goatcitadel/contracts";
import { digestBackupFile } from "../backup-file-digest.js";
import { ensurePathWithinRoot, materializeBackupArchive } from "../backup-published-identity.js";

export const POSTGRES_DUMP_PATH = "database/postgres.dump";
type InspectPostgresDump = (filePath: string | undefined) => Promise<void>;

export async function verifyBackupAtPath(
  backupPath: string,
  inspectPostgresDump?: InspectPostgresDump,
): Promise<BackupVerifyResponse> {
  const resolvedBackupPath = path.resolve(backupPath);
  const materializationRoot = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-backup-verify-"));
  const materializedBackupPath = path.join(materializationRoot, "backup");
  try {
    await materializeBackupArchive(resolvedBackupPath, materializedBackupPath);
  } catch (error) {
    await fs.rm(materializationRoot, { recursive: true, force: true }).catch(() => undefined);
    const issues: BackupVerifyIssue[] = [
      {
        code: "backup_materialization_failed",
        message: `Backup could not be copied into a private verification snapshot: ${(error as Error).message}`,
        path: resolvedBackupPath,
      },
    ];
    return {
      backupPath: resolvedBackupPath,
      verified: false,
      contractVerified: false,
      filesVerified: 0,
      issues,
      contractCoverage: buildBackupVerifyContractCoverage(undefined, new Set(), issues),
    };
  }

  try {
    return await verifyMaterializedBackupAtPath(materializedBackupPath, resolvedBackupPath, inspectPostgresDump);
  } finally {
    await fs.rm(materializationRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Verify a private snapshot already created by the caller. */
export async function verifyMaterializedBackupAtPath(
  backupPath: string,
  reportedBackupPath: string,
  inspectPostgresDump?: InspectPostgresDump,
): Promise<BackupVerifyResponse> {
  const resolvedBackupPath = path.resolve(backupPath);
  const issues: BackupVerifyIssue[] = [];
  const manifestPath = path.join(resolvedBackupPath, "manifest.json");
  const payloadDir = path.join(resolvedBackupPath, "payload");

  let manifest: BackupManifestRecord | undefined;
  try {
    const raw = await fs.readFile(manifestPath, "utf8");
    manifest = parseBackupManifest(raw, issues);
  } catch (error) {
    issues.push({
      code: "manifest_missing",
      message: `Backup manifest is missing or unreadable: ${(error as Error).message}`,
      path: "manifest.json",
    });
  }

  const payloadFiles = await collectPayloadFiles(payloadDir, issues);
  const payloadVerifiedPaths = new Set<string>();
  let filesVerified = 0;

  if (manifest) {
    const seenPaths = new Set<string>();
    const seenWindowsPaths = new Set<string>();
    const seenWindowsDirectories = new Set<string>();
    for (const file of manifest.files) {
      const normalizedPath = normalizeBackupRelativePath(file.path);
      if (!normalizedPath) {
        issues.push({
          code: "manifest_invalid_path",
          message: `Manifest file path is invalid: ${file.path}`,
          path: file.path,
        });
        continue;
      }
      if (seenPaths.has(normalizedPath)) {
        issues.push({
          code: "manifest_duplicate_path",
          message: `Manifest contains duplicate file path: ${normalizedPath}`,
          path: normalizedPath,
        });
        continue;
      }
      seenPaths.add(normalizedPath);
      const windowsPathKey = toWindowsBackupPathKey(normalizedPath);
      if (seenWindowsPaths.has(windowsPathKey)) {
        issues.push({
          code: "manifest_duplicate_path",
          message: `Manifest contains paths that resolve to the same target on Windows: ${normalizedPath}`,
          path: normalizedPath,
        });
        continue;
      }
      seenWindowsPaths.add(windowsPathKey);
      if (registerWindowsParentPaths(windowsPathKey, seenWindowsPaths, seenWindowsDirectories)) {
        issues.push({
          code: "manifest_conflicting_path",
          message: `Windows would resolve a file and directory to the same path: ${normalizedPath}.`,
          path: normalizedPath,
        });
        continue;
      }

      const fullPath = path.join(payloadDir, normalizedPath);
      ensurePathWithinRoot(fullPath, payloadDir);
      if (!payloadFiles.delete(normalizedPath)) {
        issues.push({
          code: "payload_missing_file",
          message: `Payload file is missing: ${normalizedPath}`,
          path: normalizedPath,
        });
        continue;
      }

      const { sizeBytes, sha256 } = await digestBackupFile(fullPath);
      if (sizeBytes !== file.sizeBytes) {
        issues.push({
          code: "payload_size_mismatch",
          message: `Payload file size does not match manifest for ${normalizedPath}.`,
          path: normalizedPath,
        });
        continue;
      }
      if (sha256 !== file.sha256) {
        issues.push({
          code: "payload_sha256_mismatch",
          message: `Payload file checksum does not match manifest for ${normalizedPath}.`,
          path: normalizedPath,
        });
        continue;
      }
      filesVerified += 1;
      payloadVerifiedPaths.add(normalizedPath);
    }

    for (const extraPath of payloadFiles.keys()) {
      issues.push({
        code: "payload_untracked_file",
        message: `Payload contains a file not declared in the manifest: ${extraPath}`,
        path: extraPath,
      });
    }

    verifySqlitePayloads(payloadDir, manifest, payloadVerifiedPaths, issues);
    const dumpMatched = payloadVerifiedPaths.delete(POSTGRES_DUMP_PATH);
    if (issues.length === 0) {
      try {
        const dumpPath = dumpMatched ? path.join(payloadDir, POSTGRES_DUMP_PATH) : undefined;
        if (dumpPath && !inspectPostgresDump) {
          throw new Error("PostgreSQL archive contents require verification through the configured Gateway.");
        }
        await inspectPostgresDump?.(dumpPath);
        if (dumpPath) payloadVerifiedPaths.add(POSTGRES_DUMP_PATH);
      } catch (error) {
        issues.push({
          code: "postgres_archive_unreadable",
          message: error instanceof Error ? error.message : "The PostgreSQL archive could not be read.",
          path: POSTGRES_DUMP_PATH,
        });
      }
    }
  }

  const contractCoverage = buildBackupVerifyContractCoverage(manifest, payloadVerifiedPaths, issues);
  const verified = issues.length === 0;
  const contractVerified =
    verified && allContractSectionsVerified(contractCoverage) && !contractCoverage.legacyManifest;

  return {
    backupPath: reportedBackupPath,
    backupId: manifest?.backupId,
    verified,
    contractVerified,
    filesVerified,
    issues,
    manifest,
    contractCoverage,
  };
}

function verifySqlitePayloads(
  payloadDir: string,
  manifest: BackupManifestRecord,
  payloadVerifiedPaths: Set<string>,
  issues: BackupVerifyIssue[],
): void {
  const sqlitePaths = new Set<string>();
  // `data/index.db` is the canonical pre-contract/legacy SQLite path. Newer
  // manifests declare database paths explicitly, which avoids treating an
  // unrelated *.db file under config as the runtime database.
  for (const file of manifest.files) {
    const normalizedPath = normalizeBackupRelativePath(file.path);
    if (normalizedPath && isWindowsEquivalentBackupPath(normalizedPath, "data/index.db")) {
      sqlitePaths.add(normalizedPath);
    }
  }
  for (const databasePath of manifest.contractCoverage?.minimumSet.databasePaths ?? []) {
    if (!isWindowsEquivalentBackupPath(databasePath, POSTGRES_DUMP_PATH)) {
      sqlitePaths.add(databasePath);
    }
  }

  for (const databasePath of sqlitePaths) {
    if (!payloadVerifiedPaths.has(databasePath)) {
      continue;
    }

    const fullPath = path.join(payloadDir, databasePath);
    ensurePathWithinRoot(fullPath, payloadDir);
    if (!verifySqliteDatabaseAtPath(fullPath, databasePath, issues)) {
      // Contract coverage must not describe a database as verified when only
      // its byte length/hash passed but SQLite itself rejected the snapshot.
      payloadVerifiedPaths.delete(databasePath);
    }
  }
}

function verifySqliteDatabaseAtPath(fullPath: string, relativePath: string, issues: BackupVerifyIssue[]): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(fullPath, { readOnly: true });
    const integrityRows = db.prepare("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>;
    const integrityMessages = integrityRows.map((row) => String(Object.values(row)[0] ?? ""));
    if (integrityMessages.length === 0 || integrityMessages.some((message) => message.toLowerCase() !== "ok")) {
      issues.push({
        code: "sqlite_integrity_check_failed",
        message: `SQLite integrity_check failed: ${summarizeSqliteMessages(integrityMessages)}`,
        path: relativePath,
      });
      return false;
    }

    const foreignKeyViolation = db.prepare("PRAGMA foreign_key_check;").get() as Record<string, unknown> | undefined;
    if (foreignKeyViolation) {
      const table = String(foreignKeyViolation.table ?? "unknown");
      const rowId = String(foreignKeyViolation.rowid ?? "unknown");
      issues.push({
        code: "sqlite_foreign_key_check_failed",
        message: `SQLite foreign_key_check found a violation in table ${table} at row ${rowId}.`,
        path: relativePath,
      });
      return false;
    }

    return true;
  } catch (error) {
    issues.push({
      code: "sqlite_integrity_check_failed",
      message: `SQLite integrity verification could not read the database: ${(error as Error).message}`,
      path: relativePath,
    });
    return false;
  } finally {
    db?.close();
  }
}

function summarizeSqliteMessages(messages: string[]): string {
  if (messages.length === 0) {
    return "no result returned";
  }
  return messages.slice(0, 3).join("; ");
}

function parseBackupManifest(raw: string, issues: BackupVerifyIssue[]): BackupManifestRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    issues.push({
      code: "manifest_invalid_json",
      message: `Backup manifest is not valid JSON: ${(error as Error).message}`,
      path: "manifest.json",
    });
    return undefined;
  }

  if (!parsed || typeof parsed !== "object") {
    issues.push({
      code: "manifest_invalid_shape",
      message: "Backup manifest must be a JSON object.",
      path: "manifest.json",
    });
    return undefined;
  }

  const record = parsed as Partial<BackupManifestRecord>;
  if (
    typeof record.backupId !== "string" ||
    typeof record.createdAt !== "string" ||
    typeof record.appVersion !== "string" ||
    typeof record.rootDir !== "string" ||
    !Array.isArray(record.files)
  ) {
    issues.push({
      code: "manifest_invalid_shape",
      message: "Backup manifest is missing required fields.",
      path: "manifest.json",
    });
    return undefined;
  }

  const files = [];
  for (const entry of record.files) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.path !== "string" ||
      typeof entry.sizeBytes !== "number" ||
      !Number.isFinite(entry.sizeBytes) ||
      typeof entry.sha256 !== "string"
    ) {
      issues.push({
        code: "manifest_invalid_file_record",
        message: "Backup manifest contains an invalid file record.",
        path: "manifest.json",
      });
      continue;
    }
    const normalizedPath = normalizeBackupRelativePath(entry.path);
    if (!normalizedPath) {
      issues.push({
        code: "manifest_invalid_path",
        message: `Manifest file path is invalid: ${entry.path}`,
        path: entry.path,
      });
      continue;
    }
    const reservedCanonicalPath = canonicalReservedBackupPath(normalizedPath);
    if (reservedCanonicalPath && normalizedPath !== reservedCanonicalPath) {
      issues.push({
        code: "manifest_invalid_path",
        message: `Manifest file path must use canonical spelling ${reservedCanonicalPath}: ${entry.path}`,
        path: entry.path,
      });
      continue;
    }
    files.push({
      // Return the exact canonical path that verification used. Restore must
      // never reinterpret raw separators differently from the verifier.
      path: normalizedPath,
      sizeBytes: Math.max(0, Math.floor(entry.sizeBytes)),
      sha256: entry.sha256,
    });
  }

  return {
    backupId: record.backupId,
    createdAt: record.createdAt,
    appVersion: record.appVersion,
    gitRef: typeof record.gitRef === "string" ? record.gitRef : undefined,
    rootDir: record.rootDir,
    files,
    contractCoverage: parseManifestContractCoverage(record.contractCoverage, issues),
  };
}

function parseManifestContractCoverage(
  input: unknown,
  issues: BackupVerifyIssue[],
): BackupManifestContractCoverageRecord | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!input || typeof input !== "object") {
    issues.push({
      code: "manifest_invalid_contract_coverage",
      message: "Backup manifest contractCoverage must be an object when present.",
      path: "manifest.json",
    });
    return undefined;
  }
  const record = input as Partial<BackupManifestContractCoverageRecord>;
  const minimumSet = record.minimumSet as Partial<BackupManifestContractCoverageRecord["minimumSet"]> | undefined;
  if (
    record.contractVersion !== "1.0" ||
    !minimumSet ||
    !Array.isArray(minimumSet.databasePaths) ||
    !Array.isArray(minimumSet.transcriptPaths) ||
    !Array.isArray(minimumSet.auditPaths) ||
    !Array.isArray(minimumSet.configPaths)
  ) {
    issues.push({
      code: "manifest_invalid_contract_coverage",
      message: "Backup manifest contractCoverage is missing required minimum-set metadata.",
      path: "manifest.json",
    });
    return undefined;
  }
  const emptySqliteLogDirectories = parseEmptySqliteLogDirectories(record.emptySqliteLogDirectories, issues);
  return {
    contractVersion: "1.0",
    minimumSet: {
      databasePaths: normalizeContractPaths(minimumSet.databasePaths, issues),
      transcriptPaths: normalizeContractPaths(minimumSet.transcriptPaths, issues),
      auditPaths: normalizeContractPaths(minimumSet.auditPaths, issues),
      configPaths: normalizeContractPaths(minimumSet.configPaths, issues),
    },
    ...(emptySqliteLogDirectories ? { emptySqliteLogDirectories } : {}),
  };
}

function parseEmptySqliteLogDirectories(
  input: unknown,
  issues: BackupVerifyIssue[],
): BackupManifestContractCoverageRecord["emptySqliteLogDirectories"] {
  if (input === undefined) return undefined;
  const parsed: NonNullable<BackupManifestContractCoverageRecord["emptySqliteLogDirectories"]> = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const entries = Object.entries(input);
    if (entries.length > 0 && entries.every(([key, value]) => {
      if ((key !== "transcripts" && key !== "audit") || typeof value !== "string") return false;
      const directory = normalizeBackupRelativePath(value);
      if (!directory) return false;
      parsed[key] = directory;
      return true;
    })) return parsed;
  }
  issues.push({
    code: "manifest_invalid_contract_coverage",
    message: "Backup manifest contains invalid empty SQLite log directory metadata.",
    path: "manifest.json",
  });
  return undefined;
}

function normalizeContractPaths(input: unknown[], issues: BackupVerifyIssue[]): string[] {
  const normalized = new Set<string>();
  for (const value of input) {
    if (typeof value !== "string") {
      issues.push({
        code: "manifest_invalid_contract_coverage",
        message: "Backup manifest contractCoverage paths must be strings.",
        path: "manifest.json",
      });
      continue;
    }
    const normalizedPath = normalizeBackupRelativePath(value);
    if (!normalizedPath) {
      issues.push({
        code: "manifest_invalid_contract_coverage",
        message: `Backup manifest contractCoverage contains an invalid path: ${value}`,
        path: "manifest.json",
      });
      continue;
    }
    normalized.add(normalizedPath);
  }
  return [...normalized].sort((left, right) => left.localeCompare(right));
}

async function collectPayloadFiles(payloadDir: string, issues: BackupVerifyIssue[]): Promise<Map<string, string>> {
  const files = new Map<string, string>();

  const walk = async (current: string): Promise<void> => {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const relativePath = path.relative(payloadDir, fullPath).split(path.sep).join("/");
      // On POSIX a backslash is a literal filename character, not a separator.
      const normalizedPath = relativePath.includes("\\") ? undefined : normalizeBackupRelativePath(relativePath);
      if (!normalizedPath) {
        issues.push({
          code: "payload_invalid_path",
          message: `Payload contains an invalid file path: ${relativePath}`,
          path: relativePath,
        });
        continue;
      }
      if (files.has(normalizedPath)) {
        issues.push({
          code: "payload_invalid_path",
          message: `Payload contains multiple files with the same normalized path: ${normalizedPath}.`,
          path: relativePath,
        });
        continue;
      }
      ensurePathWithinRoot(fullPath, payloadDir);
      files.set(normalizedPath, fullPath);
    }
  };

  try {
    if (!(await fs.lstat(payloadDir)).isDirectory()) throw new Error("Expected a regular directory.");
    await walk(payloadDir);
  } catch (error) {
    issues.push({
      code: "payload_missing",
      message: `Backup payload directory is missing or unreadable: ${(error as Error).message}`,
      path: "payload",
    });
    files.clear();
  }
  return files;
}

function buildBackupVerifyContractCoverage(
  manifest: BackupManifestRecord | undefined,
  payloadVerifiedPaths: Set<string>,
  issues: BackupVerifyIssue[],
): BackupVerifyContractCoverageRecord {
  const reasons = new Set<string>();
  if (!manifest) {
    reasons.add("manifest_missing_or_invalid");
    return {
      contractVersion: "1.0",
      legacyManifest: false,
      reasons: [...reasons],
      minimumSet: {
        database: buildContractSection([], payloadVerifiedPaths),
        transcripts: buildContractSection([], payloadVerifiedPaths),
        audit: buildContractSection([], payloadVerifiedPaths),
        config: buildContractSection([], payloadVerifiedPaths),
      },
    };
  }

  const legacyManifest = !manifest.contractCoverage;
  if (legacyManifest) {
    reasons.add("legacy_manifest_missing_contract_coverage");
  }
  const database = buildContractSection(
    manifest.contractCoverage?.minimumSet.databasePaths ?? [],
    payloadVerifiedPaths,
  );
  // Postgres stores transcript and audit events in the database, so its full
  // dump covers those sections when no separate files are declared. Keep the
  // dump as explicit coverage evidence: missing or hash-invalid bytes must fail.
  const postgresDatabasePaths = database.expectedPaths.filter((item) => item === POSTGRES_DUMP_PATH);
  const transcriptPaths = manifest.contractCoverage?.minimumSet.transcriptPaths ?? [];
  const auditPaths = manifest.contractCoverage?.minimumSet.auditPaths ?? [];
  const emptyLogs = manifest.contractCoverage?.emptySqliteLogDirectories;
  const isSqlite = database.expectedPaths.length > 0 && postgresDatabasePaths.length === 0;
  const wasEmpty = (directory: string | undefined, expectedPaths: string[]): boolean => {
    if (!directory) return false;
    const prefix = `${toWindowsBackupPathKey(directory)}/`;
    const containsLogs = manifest.files.some(({ path: filePath }) => {
      const key = toWindowsBackupPathKey(filePath);
      return key.startsWith(prefix) && key.endsWith(".jsonl");
    });
    if (isSqlite && expectedPaths.length === 0 && !containsLogs) return true;
    issues.push({
      code: "manifest_invalid_contract_coverage",
      message: `Backup manifest claims an empty SQLite log directory that conflicts with its coverage: ${directory}`,
      path: "manifest.json",
    });
    return false;
  };
  const transcriptDirectoryWasEmpty = wasEmpty(emptyLogs?.transcripts, transcriptPaths);
  const auditDirectoryWasEmpty = wasEmpty(emptyLogs?.audit, auditPaths);
  const transcripts = buildContractSection(
    transcriptPaths.length > 0 ? transcriptPaths : postgresDatabasePaths,
    payloadVerifiedPaths,
    transcriptDirectoryWasEmpty,
  );
  const audit = buildContractSection(
    auditPaths.length > 0 ? auditPaths : postgresDatabasePaths,
    payloadVerifiedPaths,
    auditDirectoryWasEmpty,
  );
  const config = buildContractSection(manifest.contractCoverage?.minimumSet.configPaths ?? [], payloadVerifiedPaths);

  appendContractReasons(reasons, "database", database);
  appendContractReasons(reasons, "transcripts", transcripts);
  appendContractReasons(reasons, "audit", audit);
  appendContractReasons(reasons, "config", config);
  if (issues.length > 0) reasons.add("payload_integrity_failed");

  return {
    contractVersion: "1.0",
    legacyManifest,
    reasons: [...reasons],
    minimumSet: {
      database,
      transcripts,
      audit,
      config,
    },
  };
}

function buildContractSection(
  expectedPaths: string[],
  payloadVerifiedPaths: Set<string>,
  observedEmpty = false,
): BackupVerifyContractSection {
  const normalizedExpected = [...new Set(expectedPaths)].sort((left, right) => left.localeCompare(right));
  const verifiedPaths = normalizedExpected.filter((item) => payloadVerifiedPaths.has(item));
  const missingPaths = normalizedExpected.filter((item) => !payloadVerifiedPaths.has(item));
  return {
    expectedPaths: normalizedExpected,
    verifiedPaths,
    missingPaths,
    verified: (normalizedExpected.length > 0 || observedEmpty) && missingPaths.length === 0,
  };
}

function appendContractReasons(
  reasons: Set<string>,
  sectionName: "database" | "transcripts" | "audit" | "config",
  section: BackupVerifyContractSection,
): void {
  if (section.verified) return;
  if (section.expectedPaths.length === 0) {
    reasons.add(`minimum_set_${sectionName}_missing`);
    return;
  }
  if (section.missingPaths.length > 0) {
    reasons.add(`minimum_set_${sectionName}_incomplete`);
  }
}

function allContractSectionsVerified(contractCoverage: BackupVerifyContractCoverageRecord): boolean {
  return (
    contractCoverage.minimumSet.database.verified &&
    contractCoverage.minimumSet.transcripts.verified &&
    contractCoverage.minimumSet.audit.verified &&
    contractCoverage.minimumSet.config.verified
  );
}

function normalizeBackupRelativePath(input: string): string | undefined {
  const normalized = input.replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/")) {
    return undefined;
  }
  if (path.isAbsolute(normalized)) {
    return undefined;
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || isAmbiguousWindowsComponent(segment))) {
    return undefined;
  }
  return segments.join("/");
}

function isAmbiguousWindowsComponent(segment: string): boolean {
  if (/[. ]$/u.test(segment) || /[<>:"|?*]/u.test(segment)) return true;
  if ([...segment].some((character) => character.charCodeAt(0) < 32)) return true;
  const stem = segment.split(".", 1)[0]?.trimEnd() ?? "";
  return /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(stem);
}

export function isWindowsEquivalentBackupPath(left: string, right: string): boolean {
  return toWindowsBackupPathKey(left) === toWindowsBackupPathKey(right);
}

function canonicalReservedBackupPath(input: string): string | undefined {
  for (const canonicalPath of ["data/index.db", POSTGRES_DUMP_PATH] as const) {
    if (isWindowsEquivalentBackupPath(input, canonicalPath)) {
      return canonicalPath;
    }
  }
  return undefined;
}

function toWindowsBackupPathKey(input: string): string {
  return input.replaceAll("\\", "/").toLocaleLowerCase("en-US");
}

function registerWindowsParentPaths(file: string, files: Set<string>, directories: Set<string>): boolean {
  if (directories.has(file)) return true;
  for (let parent = path.posix.dirname(file); parent !== "."; parent = path.posix.dirname(parent)) {
    if (files.has(parent)) return true;
    directories.add(parent);
  }
  return false;
}
