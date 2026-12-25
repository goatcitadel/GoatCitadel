import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { KokoroFile } from "./kokoro-catalog.js";

const gunzipAsync = promisify(gunzip);

/** A connection that sends nothing for this long is treated as lost. */
const DOWNLOAD_STALL_MS = 60_000;
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
const TAR_BLOCK = 512;

/** Writes one pinned file to disk as it arrives. Throws, leaving a partial file for the caller to clear, on any doubt. */
export async function downloadVerified(
  file: Pick<KokoroFile, "url" | "sha256" | "sizeBytes">,
  destination: string,
  options: { signal?: AbortSignal; onBytes?: (bytes: number) => void } = {},
): Promise<void> {
  const name = path.basename(destination);
  const stalled = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const keepWaiting = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => stalled.abort(new Error(`The download of ${name} stopped responding.`)),
      DOWNLOAD_STALL_MS,
    );
  };
  const signal = options.signal ? AbortSignal.any([options.signal, stalled.signal]) : stalled.signal;
  keepWaiting();
  try {
    const response = await fetch(file.url, { headers: { "User-Agent": "GoatCitadel/1.0.0" }, signal });
    if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}) for ${name}.`);
    const hash = createHash("sha256");
    let received = 0;
    const check = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        keepWaiting();
        received += chunk.length;
        if (received > file.sizeBytes) return done(new Error(`${name} did not match its expected size.`));
        hash.update(chunk);
        options.onBytes?.(chunk.length);
        done(null, chunk);
      },
    });
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await pipeline(Readable.fromWeb(response.body as never), check, createWriteStream(destination), { signal });
    if (received !== file.sizeBytes || hash.digest("hex") !== file.sha256) {
      throw new Error(`${name} did not match its expected checksum.`);
    }
  } finally {
    clearTimeout(timer);
  }
}

function readText(header: Buffer, start: number, length: number): string {
  const field = header.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end < 0 ? length : end);
}

/**
 * Unpacks an npm archive whose files all sit directly in `package/`. Done here rather than with the `tar` program, which
 * would hold up the Gateway or flash a window. Anything else in the archive is refused.
 */
export async function unpackNpmArchive(archive: Buffer, destination: string): Promise<void> {
  const tar = await gunzipAsync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  await fs.mkdir(destination, { recursive: true });
  let offset = 0;
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) return;
    const name = readText(header, 0, 100);
    const size = Number.parseInt(readText(header, 124, 12).trim(), 8);
    const type = String.fromCharCode(header[156] ?? 0);
    const match = /^package\/([\w.-]+)$/.exec(name);
    if (!match?.[1] || match[1] === ".." || match[1] === "." || (type !== "0" && type !== "\0")) {
      throw new Error("The speech program's archive holds an unexpected file.");
    }
    const start = offset + TAR_BLOCK;
    if (!Number.isInteger(size) || size < 0 || start + size > tar.length) {
      throw new Error("The speech program's archive is damaged.");
    }
    await fs.writeFile(path.join(destination, match[1]), tar.subarray(start, start + size));
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  throw new Error("The speech program's archive is damaged.");
}
