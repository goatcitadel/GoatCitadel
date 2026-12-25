import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { KOKORO_FILES, kokoroInstallDir, kokoroRootDir, type KokoroFile } from "./kokoro-catalog.js";
import { downloadVerified, unpackNpmArchive } from "./kokoro-download.js";
import { renameWithRetry } from "./rename-with-retry.js";

const INCOMING = "incoming-";
/** About eight seconds: a virus scanner can still be reading the large model that was just written. */
const SWAP_ATTEMPTS = 20;

/**
 * Downloads and checks every file in a folder of its own, then moves that folder into place in one step. A cancelled,
 * failed or interrupted download therefore never leaves half of Kokoro in use.
 */
export async function installKokoroFiles(options: {
  signal?: AbortSignal;
  onProgress?: (doneBytes: number) => void;
  /** Runs just before the old files are replaced, so a running speech helper can let go of them. */
  beforeSwap?: () => Promise<void>;
  files?: readonly KokoroFile[];
}): Promise<void> {
  const { signal, onProgress, beforeSwap, files = KOKORO_FILES } = options;
  const root = kokoroRootDir();
  await clearIncoming(root);
  const incoming = path.join(root, `${INCOMING}${randomUUID()}`);
  await fs.mkdir(incoming, { recursive: true });
  let done = 0;
  const onBytes = (bytes: number) => {
    done += bytes;
    onProgress?.(done);
  };
  try {
    for (const file of files) {
      signal?.throwIfAborted();
      const target = path.join(incoming, file.path);
      if (file.unpackedBytes === undefined) {
        await downloadVerified(file, target, { signal, onBytes });
        continue;
      }
      const archive = `${target}.tgz`;
      await downloadVerified(file, archive, { signal, onBytes });
      await unpackNpmArchive(await fs.readFile(archive), target);
      await fs.rm(archive, { force: true });
    }
    signal?.throwIfAborted();
    await beforeSwap?.();
    const installed = kokoroInstallDir();
    await fs.rm(installed, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await renameWithRetry(incoming, installed, SWAP_ATTEMPTS);
  } finally {
    await fs.rm(incoming, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Whether every file is in place at its full size. The checksums were checked when they were downloaded. */
export async function kokoroFilesReady(files: readonly KokoroFile[] = KOKORO_FILES): Promise<boolean> {
  const installed = kokoroInstallDir();
  const checks = await Promise.all(
    files.map(async (file) => {
      try {
        const target = path.join(installed, file.path);
        return file.unpackedBytes === undefined
          ? (await fs.stat(target)).size === file.sizeBytes
          : (await folderBytes(target)) === file.unpackedBytes;
      } catch {
        return false;
      }
    }),
  );
  return checks.every(Boolean);
}

async function folderBytes(folder: string): Promise<number> {
  const entries = await fs.readdir(folder, { recursive: true, withFileTypes: true });
  const sizes = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => (await fs.stat(path.join(entry.parentPath, entry.name))).size),
  );
  return sizes.reduce((total, size) => total + size, 0);
}

async function clearIncoming(root: string): Promise<void> {
  const names = await fs.readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  await Promise.all(
    names
      .filter((name) => name.startsWith(INCOMING))
      .map((name) => fs.rm(path.join(root, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
}
