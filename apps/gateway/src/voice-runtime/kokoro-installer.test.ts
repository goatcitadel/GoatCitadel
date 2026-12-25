import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unpackNpmArchive } from "./kokoro-download.js";
import { installKokoroFiles, kokoroFilesReady } from "./kokoro-installer.js";
import type { KokoroFile } from "./kokoro-catalog.js";

/** A small npm-style archive: 512-byte headers, content padded to 512 bytes, gzipped. */
function archive(entries: Array<{ name: string; body: string; type?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const { name, body, type = "0" } of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write("0000644\0", 100);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write(type, 156);
    const content = Buffer.alloc(Math.ceil(body.length / 512) * 512);
    content.write(body);
    blocks.push(header, content);
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

let home: string;
let server: http.Server;
let served: Map<string, Buffer>;
let stall: string | undefined;

function pinned(name: string, body: Buffer, extra: Partial<KokoroFile> = {}): KokoroFile {
  served.set(`/${name}`, body);
  const { port } = server.address() as AddressInfo;
  const sha256 = createHash("sha256").update(body).digest("hex");
  return { url: `http://127.0.0.1:${port}/${name}`, sha256, sizeBytes: body.length, path: name, ...extra };
}

const root = () => path.join(home, "tools", "voice", "kokoro");

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-kokoro-"));
  vi.stubEnv("GOATCITADEL_HOME", home);
  served = new Map();
  stall = undefined;
  server = http.createServer((request, response) => {
    const body = served.get(request.url ?? "");
    if (!body) return void response.writeHead(404).end();
    if (request.url === stall) return void response.writeHead(200).write(body.subarray(0, 4));
    response.writeHead(200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

describe("installing Kokoro's files", () => {
  it("downloads, checks and unpacks everything, reporting progress up to the total", async () => {
    const program = archive([{ name: "package/index.js", body: "module.exports = 1;" }]);
    const files = [
      pinned("program.tgz", program, { path: "node_modules/program", unpackedBytes: 19 }),
      pinned("model/voices.bin", Buffer.from("voices")),
    ];
    const seen: number[] = [];
    expect(await kokoroFilesReady(files)).toBe(false);
    await installKokoroFiles({ files, onProgress: (bytes) => seen.push(bytes) });

    const installed = path.join(root(), "sherpa-1.13.8-kokoro-1.0");
    expect(await fs.readFile(path.join(installed, "node_modules/program/index.js"), "utf8")).toBe(
      "module.exports = 1;",
    );
    expect(await fs.readFile(path.join(installed, "model/voices.bin"), "utf8")).toBe("voices");
    expect(seen.at(-1)).toBe(program.length + 6);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(await fs.readdir(root())).toEqual(["sherpa-1.13.8-kokoro-1.0"]);
    expect(await kokoroFilesReady(files)).toBe(true);
    // As when a virus scanner takes one of the program's files away.
    await fs.rm(path.join(installed, "node_modules/program/index.js"));
    expect(await kokoroFilesReady(files)).toBe(false);
  });

  it("notices a file that is missing or cut short", async () => {
    const files = [pinned("model/voices.bin", Buffer.from("voices"))];
    await installKokoroFiles({ files });
    const voices = path.join(root(), "sherpa-1.13.8-kokoro-1.0/model/voices.bin");
    await fs.writeFile(voices, "voi");
    expect(await kokoroFilesReady(files)).toBe(false);
    await installKokoroFiles({ files });
    expect(await kokoroFilesReady(files)).toBe(true);
  });

  it.each([
    ["a changed file", { sha256: "0".repeat(64) }, /did not match/],
    ["a missing file", { url: undefined }, /404/],
  ])("keeps nothing from %s", async (_name, change, message) => {
    const good = pinned("model/tokens.txt", Buffer.from("tokens"));
    const file = pinned("model/voices.bin", Buffer.from("voices"));
    const bad = { ...file, ...change, url: "url" in change ? `${file.url}.gone` : file.url };
    await expect(installKokoroFiles({ files: [good, bad] })).rejects.toThrow(message);
    expect(await fs.readdir(root())).toEqual([]);
  });

  it("stops partway when cancelled, and keeps nothing", async () => {
    const file = pinned("model/voices.bin", Buffer.from("voices"));
    stall = "/model/voices.bin";
    const cancel = new AbortController();
    const install = installKokoroFiles({ files: [file], signal: cancel.signal, onProgress: () => cancel.abort() });
    await expect(install).rejects.toThrow();
    expect(await fs.readdir(root())).toEqual([]);
  });

  it("clears what a stopped Gateway left behind", async () => {
    await fs.mkdir(path.join(root(), "incoming-old"), { recursive: true });
    await fs.writeFile(path.join(root(), "incoming-old", "half"), "x");
    await installKokoroFiles({ files: [pinned("model/voices.bin", Buffer.from("voices"))] });
    expect(await fs.readdir(root())).toEqual(["sherpa-1.13.8-kokoro-1.0"]);
  });

  it("lets go of the old files before replacing them", async () => {
    const files = [pinned("model/voices.bin", Buffer.from("voices"))];
    await installKokoroFiles({ files });
    const beforeSwap = vi.fn(async () => expect(existsSync(path.join(root(), "sherpa-1.13.8-kokoro-1.0"))).toBe(true));
    await installKokoroFiles({ files, beforeSwap });
    expect(beforeSwap).toHaveBeenCalledOnce();
  });
});

describe("unpackNpmArchive", () => {
  it.each(["package/../../escape.js", "package/sub/file.js", "elsewhere/file.js"])(
    "refuses an unexpected path: %s",
    async (name) => {
      await expect(unpackNpmArchive(archive([{ name, body: "x" }]), path.join(home, "out"))).rejects.toThrow(
        "unexpected file",
      );
      expect(existsSync(path.join(home, "escape.js"))).toBe(false);
    },
  );

  it("refuses links and an archive that ends early", async () => {
    await expect(
      unpackNpmArchive(archive([{ name: "package/link.js", body: "", type: "2" }]), path.join(home, "out")),
    ).rejects.toThrow("unexpected file");
    const cut = gzipSync(Buffer.alloc(700, 1));
    await expect(unpackNpmArchive(cut, path.join(home, "out"))).rejects.toThrow();
  });
});
