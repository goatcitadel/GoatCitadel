import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GIT_REPOSITORY_ENV_KEYS, buildScrubbedSpawnEnv } from "@goatcitadel/contracts";
import { vi } from "vitest";

/** Real Git, in folders that a test creates and deletes. */
export function git(folder: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: folder,
    env: buildScrubbedSpawnEnv(process.env, { dropKeys: GIT_REPOSITORY_ENV_KEYS }),
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A temporary folder that stands in for the person's Git settings as well. Remove it with `removeFolder`. */
export function createTemporaryFolder(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "goat-project-changes-")));
  fs.writeFileSync(
    path.join(root, "gitconfig"),
    "[user]\n\tname = Fixture\n\temail = fixture@example.test\n[core]\n\tautocrlf = false\n",
  );
  for (const key of Object.keys(process.env)) {
    if (/^GIT_/iu.test(key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "gitconfig"));
  return root;
}

export function removeFolder(folder: string): void {
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

export function writeFiles(folder: string, files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(folder, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

/** A repository whose first commit holds these files. */
export function createRepository(folder: string, files: Record<string, string | Buffer>): string {
  fs.mkdirSync(folder, { recursive: true });
  git(folder, "init", "--quiet", "--template=", "-b", "main");
  writeFiles(folder, files);
  git(folder, "add", "--all");
  git(folder, "commit", "--quiet", "-m", "Start");
  return folder;
}
