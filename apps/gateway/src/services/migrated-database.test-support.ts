import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase, type DatabaseClient } from "@goatcitadel/storage";
import {
  MIGRATED_SNAPSHOT_WARMUP_TIMEOUT_MS,
  openOnMigratedFile,
  removeTempDirectory,
} from "./migrated-snapshot.test-support.js";

/** The budget for `warmMigratedDatabase`; see `MIGRATED_SNAPSHOT_WARMUP_TIMEOUT_MS`. */
export const MIGRATED_DATABASE_WARMUP_TIMEOUT_MS = MIGRATED_SNAPSHOT_WARMUP_TIMEOUT_MS;

export interface MigratedDatabase {
  database: DatabaseClient;
  /** Closes the database and deletes its folder. Safe to call more than once. */
  close(): void;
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
