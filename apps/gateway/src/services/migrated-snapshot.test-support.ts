import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "@goatcitadel/storage";

const SCHEMA_TEMPLATE_ENV = "GOATCITADEL_SQLITE_SCHEMA_TEMPLATE";

/**
 * The budget for a `beforeAll` that opens a test file's first migrated database. That database replays every
 * migration twice (once for the database, once for the reference shape it is checked against) and snapshots the
 * result: 4-7 s locally and more than twice that on a slow CI runner under coverage, too close to the 15 s default to
 * leave inside a test.
 */
export const MIGRATED_SNAPSHOT_WARMUP_TIMEOUT_MS = 60_000;

/**
 * Fixtures that own their database paths use Storage's opt-in empty schema instead
 * of openOnMigratedFile. Pay the first migration in setup, outside the case deadline.
 * With reuse disabled the actual fixture still runs all migrations itself.
 */
export function warmSqliteSchemaTemplate(): void {
  if (process.env[SCHEMA_TEMPLATE_ENV] !== "1") return;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-test-schema-"));
  try {
    createDatabase({ dbPath: path.join(directory, "seed.sqlite") }).close();
  } finally {
    removeTempDirectory(directory);
  }
}

/**
 * This test file's migrated database, kept in memory so no snapshot file outlives the file's tests. Every helper that
 * imports this module shares it, so a test file that uses more than one of them still migrates only once.
 */
let migratedSnapshot: Buffer | undefined;

/** Deletes a test's temp folder, retrying briefly while Windows still holds the SQLite files open. */
export function removeTempDirectory(directory: string): void {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function readMigratedSnapshot(): Buffer {
  if (migratedSnapshot) return migratedSnapshot;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-test-snapshot-"));
  try {
    const snapshotPath = path.join(directory, "snapshot.db");
    const database = createDatabase({ dbPath: snapshotPath });
    try {
      // Fold the WAL into the main file so the bytes read below are the whole database.
      database.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      database.close();
    }
    migratedSnapshot = fs.readFileSync(snapshotPath);
    return migratedSnapshot;
  } finally {
    removeTempDirectory(directory);
  }
}

/**
 * Writes a fresh migrated database to `dbPath`, which must not exist yet, then runs `open` on it. `open` still runs
 * `createDatabase`, which checks the migration ledger and the schema shape, and the storage owner's own template never
 * touches a file that already exists. A run that turns the template off on purpose
 * (`GOATCITADEL_SQLITE_SCHEMA_TEMPLATE=0`) gets a full migration instead.
 */
export function openOnMigratedFile<T>(dbPath: string, open: () => T): T {
  if (process.env[SCHEMA_TEMPLATE_ENV] !== "0") fs.writeFileSync(dbPath, readMigratedSnapshot(), { flag: "wx" });
  return open();
}
