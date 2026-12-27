import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** libuv opens with no sharing at all when this bit is set, which is how another Windows program locks a file. */
const WINDOWS_NO_SHARING = 0x10000000;

/** Real temporary folders for vault tests. Links are junctions on Windows, where making one needs no special right. */
export class TempVaults {
  private readonly roots: string[] = [];

  public async create(notes: Record<string, string> = {}): Promise<string> {
    // The real path, because the temporary folder can itself be a link or a short name.
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-obsidian-")));
    this.roots.push(root);
    await writeNotes(root, notes);
    return root;
  }

  public async removeAll(): Promise<void> {
    for (const root of this.roots.splice(0)) {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

export async function writeNotes(root: string, notes: Record<string, string>): Promise<void> {
  for (const [notePath, text] of Object.entries(notes)) {
    const target = path.join(root, ...notePath.split("/"));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text, "utf8");
  }
}

export async function linkFolder(target: string, link: string): Promise<void> {
  await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
}

/** Holds a file the way another Windows program does; call the result to let go of it. */
export async function lockFileOnWindows(target: string): Promise<() => Promise<void>> {
  const handle = await fs.open(target, constants.O_RDWR | WINDOWS_NO_SHARING);
  return () => handle.close();
}

export async function readText(root: string, notePath: string): Promise<string> {
  return fs.readFile(path.join(root, ...notePath.split("/")), "utf8");
}
