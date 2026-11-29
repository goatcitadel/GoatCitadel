import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase, type DatabaseClient } from "@goatcitadel/storage";

const SCHEMA_TEMPLATE_ENV = "GOATCITADEL_SQLITE_SCHEMA_TEMPLATE";

/**
 * The budget for `warmMigratedLedger`. The first ledger in a test file replays every migration twice (once for the
 * database, once for the reference shape it is checked against) and snapshots the result: about 4 s locally and more
 * than twice that on a slow CI runner under coverage, too close to the 15 s default to leave inside a test.
 */
export const MIGRATED_LEDGER_WARMUP_TIMEOUT_MS = 60_000;

export interface MigratedLedger {
  database: DatabaseClient;
  /** Closes the database and deletes its folder. Safe to call more than once. */
  close(): void;
}

/**
 * A fresh, fully migrated SQLite database in its own temp folder, for tests that run the real Change Plan repository.
 *
 * Replaying the migration registry costs about 2 s per database here and about twice that on CI under coverage, and a
 * `:memory:` database pays it every time, because the storage owner's schema template serves only file-backed
 * databases. This opts into that template the way CI's Gateway shards already do: the first ledger in a test file
 * migrates and is snapshotted, and later ones start from a copy of the snapshot. Every test still gets its own database,
 * and `createDatabase` still checks the migration ledger and the schema shape on each one. A run that turns the
 * template off on purpose (`GOATCITADEL_SQLITE_SCHEMA_TEMPLATE=0`) keeps it off.
 */
export function openMigratedLedger(): MigratedLedger {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-ledger-"));
  const removeDirectory = () => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  const previous = process.env[SCHEMA_TEMPLATE_ENV];
  let database: DatabaseClient;
  try {
    if (previous === undefined) process.env[SCHEMA_TEMPLATE_ENV] = "1";
    database = createDatabase({ dbPath: path.join(directory, "ledger.db") });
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
 * Pays the one-time migration and snapshot in a `beforeAll`, so no single test carries it:
 * `beforeAll(warmMigratedLedger, MIGRATED_LEDGER_WARMUP_TIMEOUT_MS)`.
 */
export function warmMigratedLedger(): void {
  openMigratedLedger().close();
}
