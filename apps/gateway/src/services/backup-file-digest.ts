import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/**
 * A backup file's size and SHA-256, read in pieces. Node refuses to read a file over 2 GiB whole,
 * and a database or dump that large must still back up and verify.
 */
export async function digestBackupFile(filePath: string): Promise<{ sizeBytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    const bytes = chunk as Buffer;
    sizeBytes += bytes.length;
    hash.update(bytes);
  }
  return { sizeBytes, sha256: hash.digest("hex") };
}
