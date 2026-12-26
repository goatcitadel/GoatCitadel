import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** How long to wait for another process. After that nothing is written, and the caller fails. */
const WAIT_MS = 30_000;

/**
 * Runs `create` while no other GoatCitadel process of this computer user is creating a key store entry. The key
 * store is the user's, so the lock is too. SQLite holds it as an operating system file lock until close or process
 * exit; it stores no records.
 */
export function withKeyCreationLock<T>(create: () => T): T {
  const directory = path.join(os.homedir(), ".goatcitadel");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(path.join(directory, "key-creation-lock.sqlite"), { timeout: WAIT_MS });
  try {
    lock.exec("BEGIN IMMEDIATE");
    return create();
  } finally {
    lock.close();
  }
}
