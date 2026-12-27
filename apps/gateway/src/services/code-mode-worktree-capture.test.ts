import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFixtureRepository, PlantedGitCommands } from "../test/planted-git-commands.js";
import {
  CODE_MODE_GIT_CAPTURE_TIMEOUT_MS,
  captureCodeModeGitWorktreeState,
  captureCodeModeGitWorktreeStateAsync,
} from "./code-mode-worktree-capture.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function createProject(): { project: string; commands: PlantedGitCommands } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc-code-mode-capture-")));
  roots.push(root);
  const project = createFixtureRepository(path.join(root, "project"), { "index.txt": "one\n" });
  return { project, commands: new PlantedGitCommands(root) };
}

describe.each([
  [
    "captureCodeModeGitWorktreeState",
    async (project: string) => captureCodeModeGitWorktreeState(project, CODE_MODE_GIT_CAPTURE_TIMEOUT_MS),
  ],
  [
    "captureCodeModeGitWorktreeStateAsync",
    async (project: string) => await captureCodeModeGitWorktreeStateAsync(project, CODE_MODE_GIT_CAPTURE_TIMEOUT_MS),
  ],
])("%s", (_name, capture) => {
  it("records a submodule's newer commit and runs no command that the project or the submodule names", async () => {
    const { project, commands } = createProject();
    commands.plantSubmodule(project, { newerCommit: true });
    commands.plant(project, "project", "index.txt");
    fs.writeFileSync(path.join(project, "index.txt"), "two\n");

    expect((await capture(project)).changedFiles).toEqual(["index.txt", "library"]);

    expect(commands.ran()).toEqual([]);
  }, 60_000);

  it("fetches nothing for a partial clone, whose remote can be a command", async () => {
    const { project, commands } = createProject();
    fs.writeFileSync(path.join(project, "index.txt"), "two\n");
    commands.plantFetch(project, "HEAD:index.txt");

    await expect(capture(project)).rejects.toThrow();

    expect(commands.ran()).toEqual([]);
  }, 60_000);
});
