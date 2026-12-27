import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.fn();
const safeSettings = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "diff.submodule=short",
  "submodule.recurse=false",
  "filter.demo.process=",
  "filter.demo.clean=",
  "filter.demo.smudge=",
  "filter.demo.required=false",
].flatMap((setting) => ["-c", setting]);
const safety = ["-C", "/repo/root", ...safeSettings];

vi.mock("node:child_process", () => ({
  execFile: execFileMock,
}));

describe("worktree manager coverage", () => {
  beforeEach(() => {
    vi.resetModules();
    execFileMock.mockReset();
    execFileMock.mockImplementation((_, __, ___, callback) => {
      callback?.(null, { stdout: "filter.demo.clean\0", stderr: "" });
      return {} as never;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates worktrees and force-removes them once the caller's status read allows it", async () => {
    await import("./index.js");
    const { WorktreeManager } = await import("./worktree-manager.js");
    const manager = new WorktreeManager({
      repoRoot: "/repo/root",
      worktreesRoot: "/repo/worktrees",
    });

    const createdPath = await manager.create("wt-1", "main");
    await manager.remove(createdPath);

    const expectedPath = path.resolve("/repo/worktrees", "wt-1");
    const expectedResolvedPath = path.resolve(expectedPath);
    expect(createdPath).toBe(expectedPath);
    expect(execFileMock).toHaveBeenCalledTimes(6);
    expect(execFileMock.mock.calls[1]?.[0]).toBe("git");
    expect(execFileMock.mock.calls[1]?.[1]).toEqual([
      ...safety,
      "worktree",
      "add",
      "--no-checkout",
      "--detach",
      expectedPath,
      "main",
    ]);
    expect(execFileMock.mock.calls[3]?.[1]).toEqual(["-C", expectedPath, ...safeSettings, "reset", "--hard"]);
    expect(execFileMock.mock.calls[5]?.[0]).toBe("git");
    // Unforced removal would run `git status` through the worktree's own `.git` file.
    expect(execFileMock.mock.calls[5]?.[1]).toEqual([...safety, "worktree", "remove", "--force", expectedResolvedPath]);
  });

  it("refuses to remove a path outside the worktrees root and accepts names starting with dots", async () => {
    const { WorktreeManager } = await import("./worktree-manager.js");
    const manager = new WorktreeManager({
      repoRoot: "/repo/root",
      worktreesRoot: "/repo/worktrees",
    });

    await expect(manager.remove("/repo/root")).rejects.toThrow(/outside worktrees root/);
    await expect(manager.remove("/repo/worktrees")).rejects.toThrow(/outside worktrees root/);
    await expect(manager.remove("/repo/worktrees-evil/wt")).rejects.toThrow(/outside worktrees root/);
    await expect(manager.remove(path.join("/repo/worktrees", "..", "other"))).rejects.toThrow(/outside worktrees root/);
    expect(execFileMock).not.toHaveBeenCalled();

    await expect(manager.create("../escape")).rejects.toThrow(/outside worktrees root/);
    const dotted = await manager.create("..cache", "main");
    expect(dotted).toBe(path.resolve("/repo/worktrees", "..cache"));
    await manager.remove(dotted);
    expect(execFileMock).toHaveBeenCalledTimes(6);
  });

  it("prunes stale worktree metadata so .git/worktrees entries are not orphaned", async () => {
    const { WorktreeManager } = await import("./worktree-manager.js");
    const manager = new WorktreeManager({
      repoRoot: "/repo/root",
      worktreesRoot: "/repo/worktrees",
    });

    await manager.prune();

    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(execFileMock.mock.calls[1]?.[0]).toBe("git");
    expect(execFileMock.mock.calls[1]?.[1]).toEqual([...safety, "worktree", "prune"]);
  });

  it("runs every git worktree command with a scrubbed, prompt-free environment", async () => {
    vi.stubEnv("GOATCITADEL_WT_UNIT_TOKEN", "unit-secret-value");
    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/agent.sock");
    vi.stubEnv("GOATCITADEL_WT_UNIT_API_KEY", "operator-opted-in");
    try {
      const { WorktreeManager } = await import("./worktree-manager.js");
      const manager = new WorktreeManager({
        repoRoot: "/repo/root",
        worktreesRoot: "/repo/worktrees",
        spawnEnvPassthrough: ["GOATCITADEL_WT_UNIT_API_KEY"],
      });

      await manager.remove(await manager.create("wt-env", "main"));
      await manager.prune();

      expect(execFileMock).toHaveBeenCalledTimes(8);
      for (const call of execFileMock.mock.calls) {
        const options = call[2] as { env: Record<string, string> };
        expect(options.env.GOATCITADEL_WT_UNIT_TOKEN).toBeUndefined();
        expect(options.env).toMatchObject({
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "none",
          SSH_AUTH_SOCK: "/tmp/agent.sock",
          GOATCITADEL_WT_UNIT_API_KEY: "operator-opted-in",
        });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects worktree ids that resolve outside the configured root", async () => {
    const { WorktreeManager } = await import("./worktree-manager.js");
    const manager = new WorktreeManager({
      repoRoot: "/repo/root",
      worktreesRoot: "/repo/worktrees",
    });

    await expect(manager.create("../outside", "main")).rejects.toThrow("outside worktrees root");
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
