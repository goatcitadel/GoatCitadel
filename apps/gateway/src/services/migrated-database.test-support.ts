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

/**
 * A fresh, fully migrated SQLite database in its own temp folder, for a test that needs real repositories.
 *
 * Replaying the migration registry costs 2-4 s per database here and about twice that on CI under coverage, and a
 * `:memory:` database pays it every time, because the storage owner's schema template serves only file-backed
 * databases. This opts into that template the way CI's Gateway shards already do: the first database in a test file
 * migrates and is snapshotted, and later ones start from a copy of the snapshot. Every test still gets its own
 * database, and `createDatabase` still checks the migration ledger and the schema shape on each one. A run that turns
 * the template off on purpose (`GOATCITADEL_SQLITE_SCHEMA_TEMPLATE=0`) keeps it off.
 */
export function openMigratedDatabase(): MigratedDatabase {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-test-db-"));
  const removeDirectory = () => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  const previous = process.env[SCHEMA_TEMPLATE_ENV];
  let database: DatabaseClient;
  try {
    if (previous === undefined) process.env[SCHEMA_TEMPLATE_ENV] = "1";
    database = createDatabase({ dbPath: path.join(directory, "test.db") });
  } catch (error) {
    removeDirectory();
    throw error;
  } finally {
    if (previous === undefined) delete process.env[SCHEMA_TEMPLATE_ENV];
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
