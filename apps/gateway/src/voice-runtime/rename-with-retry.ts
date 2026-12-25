import fs from "node:fs/promises";

const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

/** Windows refuses a rename while a virus scanner or a reader briefly holds the file open. */
export async function renameWithRetry(from: string, to: string, attempts = 8): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (attempt >= attempts || !BUSY.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 40 * attempt));
    }
  }
}
