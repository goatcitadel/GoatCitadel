import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase, type DatabaseClient } from "@goatcitadel/storage";

const SCHEMA_TEMPLATE_ENV = "GOATCITADEL_SQLITE_SCHEMA_TEMPLATE";

/**
 * The budget for `warmMigratedDatabase`. The first database in a test file replays every migration twice (once for
 * the database, once for the reference shape it is checked against) and snapshots the result: 4-7 s locally and more
 * than twice that on a slow CI runner under coverage, too close to the 15 s default to leave inside a test.
 */
export const MIGRATED_DATABASE_WARMUP_TIMEOUT_MS = 60_000;

export interface MigratedDatabase {
  database: DatabaseClient;
  /** Closes the database and deletes its folder. Safe to call more than once. */
  close(): void;
}

/** This test file's migrated database, kept in memory so no snapshot file outlives the file's tests. */
let migratedSnapshot: Buffer | undefined;

function removeTempDirectory(directory: string): void {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/**
 * Runs `open` with the storage owner's own schema template off. That template snapshots into a folder it deletes on
 * process exit, which vitest's workers never reach, so each test file would leave about 8 MB in the temp folder.
 */
function withoutStorageTemplate<T>(open: () => T): T {
  const previous = process.env[SCHEMA_TEMPLATE_ENV];
  delete process.env[SCHEMA_TEMPLATE_ENV];
  try {
    return open();
  } finally {
    if (previous !== undefined) process.env[SCHEMA_TEMPLATE_ENV] = previous;
  }
}

function readMigratedSnapshot(): Buffer {
  if (migratedSnapshot) return migratedSnapshot;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-test-snapshot-"));
  try {
    const snapshotPath = path.join(directory, "snapshot.db");
    const database = withoutStorageTemplate(() => createDatabase({ dbPath: snapshotPath }));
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
 * Writes a fresh migrated database to `dbPath`, which must not exist yet, then runs `open` on it with the storage
 * owner's own template off. `open` still runs `createDatabase`, which checks the migration ledger and the schema shape.
 * A run that turns the template off on purpose (`GOATCITADEL_SQLITE_SCHEMA_TEMPLATE=0`) gets a full migration instead.
 */
export function openOnMigratedFile<T>(dbPath: string, open: () => T): T {
  if (process.env[SCHEMA_TEMPLATE_ENV] !== "0") fs.writeFileSync(dbPath, readMigratedSnapshot(), { flag: "wx" });
  return withoutStorageTemplate(open);
}

/**
 * A fresh, fully migrated SQLite database in its own temp folder, for a test that needs real repositories.
 *
 * Replaying the migration registry costs 2-4 s per database here and about twice that on CI under coverage, and a
 * `:memory:` database pays it every time. Instead, the first database in a test file migrates once and is kept in
 * memory, and each later one starts from a copy of it on disk. Every test still gets its own database, and
 * `createDatabase` still checks the migration ledger and the schema shape on each one.
 */
export function openMigratedDatabase(): MigratedDatabase {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-test-db-"));
  const removeDirectory = () => removeTempDirectory(directory);
  let database: DatabaseClient;
  try {
    const dbPath = path.join(directory, "test.db");
    database = openOnMigratedFile(dbPath, () => createDatabase({ dbPath }));
  } catch (error) {
    removeDirectory();
    throw error;
  }
  let closed = false;
  return {
    database,
    close: () => {
      if (closed) return;
      closed = true;
      try {
        database.close();
      } finally {
        removeDirectory();
      }
    },
  };
}

/**
 * The migrated databases one test file opens, closed and deleted together:
 * `const databases = new TempMigratedDatabases(); afterEach(() => databases.cleanup());`
 */
export class TempMigratedDatabases {
  private readonly opened: MigratedDatabase[] = [];

  /** A fresh migrated database, closed by the next `cleanup()`. */
  public open(): DatabaseClient {
    const opened = openMigratedDatabase();
    this.opened.push(opened);
    return opened.database;
  }

  /** Closes and deletes every database opened since the last cleanup, and reports any that couldn't be. */
  public cleanup(): void {
    const failures: unknown[] = [];
    for (const opened of this.opened.splice(0).reverse()) {
      try {
        opened.close();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Some migrated test databases couldn't be removed.");
  }
}

/**
 * Pays the one-time migration and snapshot in a `beforeAll`, so no single test carries it:
 * `beforeAll(warmMigratedDatabase, MIGRATED_DATABASE_WARMUP_TIMEOUT_MS)`.
 */
export function warmMigratedDatabase(): void {
  openMigratedDatabase().close();
}
