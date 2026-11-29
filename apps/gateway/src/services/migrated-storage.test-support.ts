import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase, Storage, type StorageOptions } from "@goatcitadel/storage";

const SCHEMA_TEMPLATE_ENV = "GOATCITADEL_SQLITE_SCHEMA_TEMPLATE";

/**
 * The budget for `warmMigratedStorage`. The first database in a test file replays every migration twice (once for
 * the database, once for the reference shape it is checked against) and snapshots the result: about 4 s locally and
 * more than twice that on a slow CI runner under coverage, too close to the 15 s default to leave inside a test.
 */
export const MIGRATED_STORAGE_WARMUP_TIMEOUT_MS = 60_000;

/** `StorageOptions` without the database: the helper owns it. The transcript and audit folders default to its temp folder. */
export type MigratedStorageOptions = Omit<StorageOptions, "dbPath" | "db" | "transcriptsDir" | "auditDir"> &
  Partial<Pick<StorageOptions, "transcriptsDir" | "auditDir">>;

/** A Storage whose `close()` also deletes its temp folder, and is safe to call more than once. */
class TempMigratedStorage extends Storage {
  #closed = false;

  public constructor(
    options: StorageOptions,
    private readonly removeDirectory: () => void,
  ) {
    super(options);
  }

  public override close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      super.close();
    } finally {
      this.removeDirectory();
    }
  }
}

function makeTempDirectory(): { directory: string; removeDirectory: () => void } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-test-storage-"));
  return {
    directory,
    removeDirectory: () => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

/** Runs `open` with the storage owner's schema template switched on, unless the run already chose a setting. */
function withSchemaTemplate<T>(open: () => T): T {
  const previous = process.env[SCHEMA_TEMPLATE_ENV];
  try {
    if (previous === undefined) process.env[SCHEMA_TEMPLATE_ENV] = "1";
    return open();
  } finally {
    if (previous === undefined) delete process.env[SCHEMA_TEMPLATE_ENV];
  }
}

/**
 * A fresh, fully migrated Storage over its own SQLite file in a temp folder, in place of
 * `new Storage({ dbPath: ":memory:", ... })`.
 *
 * Replaying the migration registry costs about 2 s per database here and about twice that on CI under coverage, and a
 * `:memory:` database pays it every time, because the storage owner's schema template serves only file-backed
 * databases. This opts into that template the way CI's Gateway shards already do: the first database in a test file
 * migrates and is snapshotted, and later ones start from a copy of the snapshot (about 0.1 s). Every Storage still gets
 * its own empty database, and `createDatabase` still checks the migration ledger and the schema shape on each one. A run
 * that turns the template off on purpose (`GOATCITADEL_SQLITE_SCHEMA_TEMPLATE=0`) keeps it off.
 *
 * `close()` closes the database and deletes the folder, and does nothing the second time.
 */
export function openMigratedStorage(options: MigratedStorageOptions = {}): Storage {
  const { directory, removeDirectory } = makeTempDirectory();
  try {
    return withSchemaTemplate(
      () =>
        new TempMigratedStorage(
          {
            transcriptsDir: path.join(directory, "transcripts"),
            auditDir: path.join(directory, "audit"),
            ...options,
            dbPath: path.join(directory, "test.db"),
          },
          removeDirectory,
        ),
    );
  } catch (error) {
    removeDirectory();
    throw error;
  }
}

/**
 * The migrated Storages one test file opens, closed and deleted together. Clean up after each test when every Storage
 * is opened inside a test or a `beforeEach`, or after all of them when one is opened in a `beforeAll` or shared across
 * tests:
 * `const storages = new TempMigratedStorages(); afterEach(() => storages.cleanup());`
 */
export class TempMigratedStorages {
  private readonly opened: Storage[] = [];

  /** A fresh migrated Storage, closed by the next `cleanup()` unless the test closes it first. */
  public open(options: MigratedStorageOptions = {}): Storage {
    const storage = openMigratedStorage(options);
    this.opened.push(storage);
    return storage;
  }

  /** Closes and deletes every Storage opened since the last cleanup, and reports any that couldn't be. */
  public cleanup(): void {
    const failures: unknown[] = [];
    for (const storage of this.opened.splice(0).reverse()) {
      try {
        storage.close();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Some migrated test Storages couldn't be removed.");
  }
}

/**
 * Pays the one-time migration and snapshot in a `beforeAll`, so no single test carries it:
 * `beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS)`.
 */
export function warmMigratedStorage(): void {
  const { directory, removeDirectory } = makeTempDirectory();
  try {
    withSchemaTemplate(() => createDatabase({ dbPath: path.join(directory, "warm.db") })).close();
  } finally {
    removeDirectory();
  }
}
