import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readOperatorSummary } from "./startup-errors.js";
import {
  assertNoUnfinishedRestore,
  beginRestore,
  CLEAR_PENDING_RESTORE_COMMAND,
  findPendingRestore,
  findSqliteRestoreRecovery,
  syncDirectory,
  UnfinishedRestoreError,
} from "./unfinished-restore.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-unfinished-restore-"));
  tempDirs.push(dir);
  return dir;
}

function recordPath(rootDir: string): string {
  return path.join(rootDir, ".goatcitadel-restore-lock", "unfinished-restore.json");
}

describe("unfinished restore record", () => {
  it("lets the Gateway start when no restore is unfinished", async () => {
    const rootDir = await makeRoot();

    await expect(assertNoUnfinishedRestore(rootDir)).resolves.toBeUndefined();
    await expect(findPendingRestore(rootDir)).resolves.toBeUndefined();
  });

  it("keeps the Gateway from starting until the restore finishes", async () => {
    const rootDir = await makeRoot();
    const databasePath = path.join(rootDir, "data", "index.db");
    const started = await beginRestore(rootDir, {
      backup: "nightly.backup",
      databasePaths: [databasePath],
      now: new Date(Date.UTC(2030, 0, 1)),
    });

    expect(started.databasePaths).toEqual([databasePath]);
    // No database is there yet, so there is nothing to fingerprint.
    await expect(fs.readFile(recordPath(rootDir), "utf8")).resolves.toBe(
      '{"startedAt":"2030-01-01T00:00:00.000Z","backup":"nightly.backup","databases":["data/index.db"],"before":{},"restored":{}}\n',
    );
    const refusal = await assertNoUnfinishedRestore(rootDir).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(UnfinishedRestoreError);
    expect((refusal as Error).message).toBe(
      "An offline restore of nightly.backup, started 2030-01-01T00:00:00.000Z, did not finish, so GoatCitadel stopped before opening data the restore may have changed only partly. " +
        `Run the restore again to finish it (goatcitadel admin backup restore --file "nightly.backup" --confirm), or run ${CLEAR_PENDING_RESTORE_COMMAND} to keep the data as it is now. ` +
        "Either way, the next start of a packaged build backs up any database the restore replaced before changing it.",
    );
    expect(readOperatorSummary(refusal)).toContain("A backup restore did not finish, so GoatCitadel did not start.");

    await started.finish();
    await expect(assertNoUnfinishedRestore(rootDir)).resolves.toBeUndefined();
  });

  it("removes its record when the restore stops with every database as it was", async () => {
    const rootDir = await makeRoot();
    const started = await beginRestore(rootDir, {
      backup: "nightly.backup",
      databasePaths: [path.join(rootDir, "data", "index.db")],
    });

    await started.revert();

    await expect(fs.stat(recordPath(rootDir))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(assertNoUnfinishedRestore(rootDir)).resolves.toBeUndefined();
  });

  it("keeps an earlier unfinished restore's databases, and puts its record back when the next restore stops", async () => {
    const rootDir = await makeRoot();
    await beginRestore(rootDir, {
      backup: "older.backup",
      databasePaths: [path.join(rootDir, "custom-data", "index.db")],
    });
    const earlier = await fs.readFile(recordPath(rootDir), "utf8");

    const started = await beginRestore(rootDir, {
      backup: "nightly.backup",
      databasePaths: [path.join(rootDir, "data", "index.db")],
    });
    expect(started.databasePaths).toEqual([
      path.join(rootDir, "custom-data", "index.db"),
      path.join(rootDir, "data", "index.db"),
    ]);

    await started.revert();
    await expect(fs.readFile(recordPath(rootDir), "utf8")).resolves.toBe(earlier);
    await expect(findPendingRestore(rootDir)).resolves.toMatchObject({
      backup: "older.backup",
      databasePaths: [path.join(rootDir, "custom-data", "index.db")],
    });
  });

  it("still blocks on a record that cannot be read, and names no database to clear on a guess", async () => {
    const rootDir = await makeRoot();
    await fs.mkdir(path.dirname(recordPath(rootDir)), { recursive: true });
    await fs.writeFile(recordPath(rootDir), "{not json");

    await expect(assertNoUnfinishedRestore(rootDir)).rejects.toThrow(
      "An offline restore did not finish, so GoatCitadel stopped before opening data the restore may have changed only partly. " +
        `Run the restore again if you still want it. Its record, ${recordPath(rootDir)}, cannot say which databases it replaced, so neither a restore nor ${CLEAR_PENDING_RESTORE_COMMAND} will remove it: ` +
        "check the data, then delete that record yourself; that marks no upgrade backup as out of date.",
    );
    await expect(findPendingRestore(rootDir)).resolves.toMatchObject({
      unreadable: true,
      databasePaths: [],
    });
  });

  it("treats a record naming a database outside the runtime root as one that cannot be read", async () => {
    const rootDir = await makeRoot();
    await fs.mkdir(path.dirname(recordPath(rootDir)), { recursive: true });
    await fs.writeFile(recordPath(rootDir), JSON.stringify({ databases: ["../outside/index.db", "data/other.db"] }));

    await expect(findPendingRestore(rootDir)).resolves.toMatchObject({ unreadable: true, databasePaths: [] });
  });

  it("lists the archive's own databases when a rerun replaces a record that cannot be read", async () => {
    const rootDir = await makeRoot();
    await fs.mkdir(path.dirname(recordPath(rootDir)), { recursive: true });
    await fs.writeFile(recordPath(rootDir), "{not json");

    const started = await beginRestore(rootDir, {
      backup: "nightly.backup",
      databasePaths: [path.join(rootDir, "data", "index.db")],
    });

    expect(started.databasePaths).toEqual([path.join(rootDir, "data", "index.db")]);
    await started.revert();
    await expect(fs.readFile(recordPath(rootDir), "utf8")).resolves.toBe("{not json");
  });

  it("keeps a record's unknown scope through reruns, and leaves a record naming no database once one finishes", async () => {
    const rootDir = await makeRoot();
    const databasePath = path.join(rootDir, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await fs.writeFile(databasePath, "database an earlier restore may have written");
    await fs.mkdir(path.dirname(recordPath(rootDir)), { recursive: true });
    await fs.writeFile(recordPath(rootDir), "{not json");

    const started = await beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [databasePath] });
    expect(started.followsUnreadable).toBe(true);
    // Cut off: the record names this restore's database, and still that an earlier one's are unknown.
    await expect(findPendingRestore(rootDir)).resolves.toMatchObject({
      unreadable: false,
      followsUnreadable: true,
      databasePaths: [databasePath],
    });
    await expect(assertNoUnfinishedRestore(rootDir)).rejects.toThrow(
      `Run the restore again to finish it (goatcitadel admin backup restore --file "nightly.backup" --confirm). ` +
        `It followed an earlier restore whose record cannot say which databases it replaced, so once it has finished, check the data, then delete ${recordPath(rootDir)} yourself; ` +
        "that marks no upgrade backup as out of date.",
    );

    // A rerun after that one keeps the unknown scope too, and takes no baseline for its database.
    const rerun = await beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [databasePath] });
    expect(rerun.followsUnreadable).toBe(true);
    expect(JSON.parse(await fs.readFile(recordPath(rootDir), "utf8"))).toMatchObject({ before: {} });

    await rerun.keepUnknownScope();
    await expect(findPendingRestore(rootDir)).resolves.toMatchObject({ unreadable: true, databasePaths: [] });
    await expect(assertNoUnfinishedRestore(rootDir)).rejects.toThrow("cannot say which databases it replaced");
  });

  it("does not print a command to copy for a backup name a shell would misread", async () => {
    const rootDir = await makeRoot();
    await beginRestore(rootDir, {
      backup: 'nightly "west".backup',
      databasePaths: [path.join(rootDir, "data", "index.db")],
    });

    const refusal = await assertNoUnfinishedRestore(rootDir).catch((error: unknown) => error as Error);
    expect(refusal.message).toContain(
      'Run the restore again to finish it (the same restore command, with the --file value it was given: nightly "west".backup)',
    );
    expect(refusal.message).not.toContain('--file "nightly');
  });

  it("prints a command for a Windows path, but not for two backslashes in a row, which Bash reads as one", async () => {
    const rootDir = await makeRoot();
    const databasePaths = [path.join(rootDir, "data", "index.db")];

    await beginRestore(rootDir, { backup: "C:\\backups\\nightly.backup", databasePaths });
    await expect(assertNoUnfinishedRestore(rootDir)).rejects.toThrow(
      '(goatcitadel admin backup restore --file "C:\\backups\\nightly.backup" --confirm)',
    );

    for (const backup of ["nightly\\\\west.backup", ".\\nightly.backup\\", "nightly\nwest.backup"]) {
      await fs.rm(recordPath(rootDir));
      await beginRestore(rootDir, { backup, databasePaths });
      await expect(assertNoUnfinishedRestore(rootDir)).rejects.toThrow(
        `(the same restore command, with the --file value it was given: ${backup})`,
      );
    }
  });

  it("takes no baseline for a database when it follows a record that cannot be read", async () => {
    const rootDir = await makeRoot();
    const databasePath = path.join(rootDir, "data", "index.db");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    // The earlier restore may already have put this database in place before its record was damaged.
    await fs.writeFile(databasePath, "database an earlier restore may have written");
    await fs.mkdir(path.dirname(recordPath(rootDir)), { recursive: true });
    await fs.writeFile(recordPath(rootDir), "{not json");

    await beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [databasePath] });
    // This restore is cut off before publishing, so the database is untouched since it began.

    await expect((await findPendingRestore(rootDir))!.findReplacedDatabases()).resolves.toEqual([databasePath]);
  });

  it("refuses a database outside the runtime root", async () => {
    const rootDir = await makeRoot();

    await expect(
      beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [path.join(rootDir, "..", "index.db")] }),
    ).rejects.toThrow("is outside the runtime root");
    await expect(fs.stat(recordPath(rootDir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the Gateway from starting while the SQLite recovery folder is left behind, with or without a record", async () => {
    const rootDir = await makeRoot();
    const recoveryPath = path.join(rootDir, ".goatcitadel-sqlite-restore");
    await fs.mkdir(path.join(recoveryPath, "data"), { recursive: true });
    await fs.writeFile(path.join(recoveryPath, "data", "index.db"), "old database");

    await expect(findSqliteRestoreRecovery(rootDir)).resolves.toEqual({ path: recoveryPath, state: "holds_files" });
    await expect(assertNoUnfinishedRestore(rootDir)).rejects.toThrow(
      "An offline restore left its SQLite recovery folder behind, so GoatCitadel stopped before opening the data. " +
        `It left ${recoveryPath}, which holds the database files from before it. ` +
        `Move the files in it back to the same places under ${rootDir}, replacing any there, then delete the folder. ` +
        "Then start GoatCitadel again, and run the restore again if you still want it.",
    );

    await beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [path.join(rootDir, "data", "index.db")] });
    await expect(assertNoUnfinishedRestore(rootDir)).rejects.toThrow(
      `then delete the folder. Then run the restore again to finish it (goatcitadel admin backup restore --file "nightly.backup" --confirm)`,
    );
  });

  it("says to delete a recovery folder whose restored databases were already in place, and never to put its files back", async () => {
    const rootDir = await makeRoot();
    const recoveryPath = path.join(rootDir, ".goatcitadel-sqlite-restore");
    await fs.mkdir(path.join(recoveryPath, "data"), { recursive: true });
    await fs.writeFile(path.join(recoveryPath, "data", "index.db"), "old database");
    await fs.writeFile(path.join(recoveryPath, "restored-databases-in-place.json"), "{}\n");

    await expect(findSqliteRestoreRecovery(rootDir)).resolves.toEqual({ path: recoveryPath, state: "published" });
    const refusal = await assertNoUnfinishedRestore(rootDir).catch((error: unknown) => error as Error);
    expect(refusal.message).toBe(
      "An offline restore left its SQLite recovery folder behind, so GoatCitadel stopped before opening the data. " +
        `It left ${recoveryPath}, which holds the database files from before it; the restored databases are in place. ` +
        "Delete the folder, moving it elsewhere first if you want to keep the old files. Then start GoatCitadel again.",
    );
    expect(refusal.message).not.toContain("Move the files in it back");
  });

  it("says to delete a recovery folder that holds no files", async () => {
    const rootDir = await makeRoot();
    const recoveryPath = path.join(rootDir, ".goatcitadel-sqlite-restore");
    await fs.mkdir(path.join(recoveryPath, "data", "nested"), { recursive: true });

    await expect(findSqliteRestoreRecovery(rootDir)).resolves.toEqual({ path: recoveryPath, state: "empty" });
    await expect(assertNoUnfinishedRestore(rootDir)).rejects.toThrow(
      `It left ${recoveryPath}, which holds no files. Delete the folder. Then start GoatCitadel again.`,
    );
  });
});

describe("telling which databases an unfinished restore replaced", () => {
  async function makeDatabase(rootDir: string, relativePath: string, text: string): Promise<string> {
    const databasePath = path.join(rootDir, relativePath);
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await fs.writeFile(databasePath, text);
    return databasePath;
  }

  function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
  }

  /** As the publish does: the old file moves aside and the restored copy is written in its place. */
  async function replaceWith(databasePath: string, text: string): Promise<void> {
    await fs.rename(databasePath, `${databasePath}.moved-aside`).catch(() => undefined);
    await fs.writeFile(databasePath, text);
  }

  it("sorts each database by whether clearing may accept it", async () => {
    const rootDir = await makeRoot();
    const restoredCopy = "restored database, complete";
    const untouched = await makeDatabase(rootDir, "data/a.db", "half-migrated database");
    const complete = await makeDatabase(rootDir, "data/b.db", "older database");
    const truncated = await makeDatabase(rootDir, "data/c.db", "older database");
    const gone = await makeDatabase(rootDir, "data/d.db", "older database");
    const databasePaths = [untouched, complete, truncated, gone];
    await beginRestore(rootDir, {
      backup: "nightly.backup",
      databasePaths,
      restoredDigests: Object.fromEntries(databasePaths.map((databasePath) => [databasePath, sha256(restoredCopy)])),
    });
    await replaceWith(complete, restoredCopy);
    // Cut off with all but its last byte written, which SQLite's own integrity check can miss.
    await replaceWith(truncated, restoredCopy.slice(0, -1));
    await fs.rm(gone);

    await expect((await findPendingRestore(rootDir))!.classifyDatabases()).resolves.toEqual({
      unchanged: [untouched],
      replaced: [complete, gone],
      uncertain: [truncated],
    });
  });

  it("accepts the complete copy an earlier unfinished restore wrote, as well as this one's", async () => {
    const rootDir = await makeRoot();
    const databasePath = await makeDatabase(rootDir, "data/index.db", "half-migrated database");
    await beginRestore(rootDir, {
      backup: "older.backup",
      databasePaths: [databasePath],
      restoredDigests: { [databasePath]: sha256("older restored copy") },
    });
    await replaceWith(databasePath, "older restored copy");
    // A second restore of another archive is cut off before it reaches this database.
    await beginRestore(rootDir, {
      backup: "nightly.backup",
      databasePaths: [databasePath],
      restoredDigests: { [databasePath]: sha256("nightly restored copy") },
    });

    await expect((await findPendingRestore(rootDir))!.classifyDatabases()).resolves.toEqual({
      unchanged: [],
      replaced: [databasePath],
      uncertain: [],
    });
  });

  it("leaves out the databases a rerun has just published itself", async () => {
    const rootDir = await makeRoot();
    const earlier = await makeDatabase(rootDir, "custom-data/index.db", "older database");
    const published = await makeDatabase(rootDir, "data/index.db", "older database");
    await beginRestore(rootDir, {
      backup: "older.backup",
      databasePaths: [earlier],
      restoredDigests: { [earlier]: sha256("older restored copy") },
    });
    // That restore was cut off while copying; a rerun of another archive publishes only data/index.db.
    await replaceWith(earlier, "older restored co");
    await beginRestore(rootDir, {
      backup: "nightly.backup",
      databasePaths: [published],
      restoredDigests: { [published]: sha256("nightly restored copy") },
    });
    await replaceWith(published, "nightly restored copy");

    await expect((await findPendingRestore(rootDir))!.classifyDatabases({ except: [published] })).resolves.toEqual({
      unchanged: [],
      replaced: [],
      uncertain: [earlier],
    });
  });

  it("does not take a database it cannot read as gone", async () => {
    const rootDir = await makeRoot();
    const databasePath = await makeDatabase(rootDir, "data/index.db", "older database");
    await beginRestore(rootDir, {
      backup: "nightly.backup",
      databasePaths: [databasePath],
      restoredDigests: { [databasePath]: sha256("restored copy") },
    });
    await replaceWith(databasePath, "restored co");
    const eio = () => Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }));
    const stat = fs.stat.bind(fs);
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "stat").mockImplementation(((target: string, ...rest: unknown[]) =>
      target === databasePath ? eio() : (stat as (...args: unknown[]) => unknown)(target, ...rest)) as typeof fs.stat);
    vi.spyOn(fs, "lstat").mockImplementation(((target: string, ...rest: unknown[]) =>
      target === databasePath
        ? eio()
        : (lstat as (...args: unknown[]) => unknown)(target, ...rest)) as typeof fs.lstat);
    try {
      await expect((await findPendingRestore(rootDir))!.classifyDatabases()).resolves.toEqual({
        unchanged: [],
        replaced: [],
        uncertain: [databasePath],
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("does not accept a changed database whose earlier state is unknown unless it is a complete copy", async () => {
    const rootDir = await makeRoot();
    const databasePath = path.join(rootDir, "data", "index.db");
    await beginRestore(rootDir, {
      backup: "nightly.backup",
      databasePaths: [databasePath],
      restoredDigests: { [databasePath]: sha256("restored copy") },
    });
    // The database was not there when the restore began, and the copy was cut off.
    await makeDatabase(rootDir, "data/index.db", "restored co");

    await expect((await findPendingRestore(rootDir))!.classifyDatabases()).resolves.toEqual({
      unchanged: [],
      replaced: [],
      uncertain: [databasePath],
    });
  });

  it("finds none replaced while each database is still the file the restore found", async () => {
    const rootDir = await makeRoot();
    const databasePath = await makeDatabase(rootDir, "data/index.db", "half-migrated database");
    await beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [databasePath] });

    const pending = await findPendingRestore(rootDir);
    await expect(pending!.findReplacedDatabases()).resolves.toEqual([]);
  });

  it("finds one the restore copied over, even with the same size", async () => {
    const rootDir = await makeRoot();
    const databasePath = await makeDatabase(rootDir, "data/index.db", "half-migrated database");
    const other = await makeDatabase(rootDir, "data/other.db", "other database");
    await beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [databasePath, other] });
    // As the SQLite publish does: the old file moves aside and a new one is copied into place.
    const restoredSource = await makeDatabase(rootDir, "staged/index.db", "restored database here");
    await fs.rename(databasePath, path.join(rootDir, "staged", "old-index.db"));
    await fs.copyFile(restoredSource, databasePath);

    const pending = await findPendingRestore(rootDir);
    await expect(pending!.findReplacedDatabases()).resolves.toEqual([databasePath]);
  });

  it("counts a database as replaced when it is gone, was not there before, or the record has no fingerprint", async () => {
    const rootDir = await makeRoot();
    const gone = await makeDatabase(rootDir, "data/index.db", "database");
    const absentBefore = path.join(rootDir, "data", "new.db");
    await beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [gone, absentBefore] });
    await fs.rm(gone);
    await makeDatabase(rootDir, "data/new.db", "restored database");

    await expect((await findPendingRestore(rootDir))!.findReplacedDatabases()).resolves.toEqual([gone, absentBefore]);

    await fs.writeFile(recordPath(rootDir), JSON.stringify({ databases: ["data/new.db"] }));
    await expect((await findPendingRestore(rootDir))!.findReplacedDatabases()).resolves.toEqual([absentBefore]);
  });

  it("keeps how a database looked before the first unfinished restore, not before a later one", async () => {
    const rootDir = await makeRoot();
    const databasePath = await makeDatabase(rootDir, "data/index.db", "half-migrated database");
    await beginRestore(rootDir, { backup: "older.backup", databasePaths: [databasePath] });
    // That restore replaced the database and was cut off before recording it; a second one begins.
    await fs.rm(databasePath);
    await makeDatabase(rootDir, "data/index.db", "older restored database");
    await beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [databasePath] });

    await expect((await findPendingRestore(rootDir))!.findReplacedDatabases()).resolves.toEqual([databasePath]);
  });
});

describe("flushing a folder's entries", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.restoreAllMocks();
  });

  /** As on Linux, where a folder can be opened and flushed. */
  function onLinux(): void {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  }

  function failure(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`${code}: injected`), { code });
  }

  it.each([
    ["an I/O error", "EIO"],
    ["a refused permission", "EACCES"],
    ["a forbidden operation", "EPERM"],
  ])("fails when opening the folder fails with %s", async (_label, code) => {
    onLinux();
    vi.spyOn(fs, "open").mockRejectedValue(failure(code));

    await expect(syncDirectory("/data")).rejects.toMatchObject({ code });
  });

  it("fails when flushing the folder fails, and closes it", async () => {
    onLinux();
    const close = vi.fn(async () => undefined);
    vi.spyOn(fs, "open").mockResolvedValue({ sync: async () => Promise.reject(failure("EIO")), close } as never);

    await expect(syncDirectory("/data")).rejects.toMatchObject({ code: "EIO" });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("skips a file system that cannot flush a folder this way", async () => {
    onLinux();
    const close = vi.fn(async () => undefined);
    vi.spyOn(fs, "open").mockResolvedValue({ sync: async () => Promise.reject(failure("EINVAL")), close } as never);

    await expect(syncDirectory("/data")).resolves.toBeUndefined();
    vi.spyOn(fs, "open").mockRejectedValue(failure("EISDIR"));
    await expect(syncDirectory("/data")).resolves.toBeUndefined();
  });

  it("does not try on Windows", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const open = vi.spyOn(fs, "open");

    await expect(syncDirectory("C:\\data")).resolves.toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it("takes a restore's record back when flushing its folder fails, and stops before any copy", async () => {
    onLinux();
    const rootDir = await makeRoot();
    const lockFolder = path.dirname(recordPath(rootDir));
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === lockFolder) throw failure("EIO");
      return await open(...args);
    });

    await expect(
      beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [path.join(rootDir, "data", "index.db")] }),
    ).rejects.toThrow("so the restore stopped before changing any data. EIO: injected");
    await expect(fs.stat(recordPath(rootDir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("says to delete a record it could not take back itself when it followed one that could not be read", async () => {
    onLinux();
    const rootDir = await makeRoot();
    const lockFolder = path.dirname(recordPath(rootDir));
    await fs.mkdir(lockFolder, { recursive: true });
    await fs.writeFile(recordPath(rootDir), "{not json");
    const open = fs.open.bind(fs);
    // Flushing the folder fails for this restore's record and again for putting the earlier one back.
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === lockFolder) throw failure("EIO");
      return await open(...args);
    });

    await expect(
      beginRestore(rootDir, { backup: "nightly.backup", databasePaths: [path.join(rootDir, "data", "index.db")] }),
    ).rejects.toThrow(
      `Its record may still be there, which keeps GoatCitadel from starting until you check the data, then delete ${recordPath(rootDir)} yourself: ` +
        "an earlier restore's record cannot say which databases it replaced.",
    );
  });
});
