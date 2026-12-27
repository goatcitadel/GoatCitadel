import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import type {
  ChatSessionWorkbenchRecord,
  ChatSessionWorkbenchFileOperationPreviewRequest,
} from "@goatcitadel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as changeReview from "./workbench-change-review.js";
import {
  applyChatSessionWorkbenchPatch,
  createChatSessionWorkbenchWorktree,
  detectPackageManagerFromRoot,
  exportChatSessionWorkbenchPatch,
  getChatSessionWorkbench,
  getChatSessionWorkbenchDiff,
  getChatSessionWorkbenchFile,
  getChatSessionWorkbenchFileDiff,
  getChatSessionWorkbenchOutput,
  getChatSessionWorkbenchTree,
  revertChatSessionWorkbenchChanges,
  revertChatSessionWorkbenchFile,
  resolveWorkbenchPathStatus,
  runChatSessionWorkbenchCommand,
  runChatSessionWorkbenchFileOperation,
  previewChatSessionWorkbenchFileOperation,
  saveChatSessionWorkbenchFile,
  ChatWorkbenchPatchRefusedError,
  type ChatWorkbenchDependencies,
} from "./chat-workbench-service.js";
import { fixtureGit, PlantedGitCommands } from "../test/planted-git-commands.js";
import { CODE_MODE_GIT_CAPTURE_TIMEOUT_MS, captureCodeModeGitWorktreeState } from "./code-mode-worktree-capture.js";

async function reviewedChanges(deps: ChatWorkbenchDependencies) {
  const diff = await getChatSessionWorkbenchDiff(deps, "sess-1");
  if (!diff.revision) throw new Error(diff.revertBlockedReason ?? "Missing Workbench review");
  return { expectedRevision: diff.revision };
}

async function runReviewedOperation(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: ChatSessionWorkbenchFileOperationPreviewRequest,
) {
  const review = await previewChatSessionWorkbenchFileOperation(deps, sessionId, input);
  return runChatSessionWorkbenchFileOperation(deps, sessionId, { ...input, expectedRevision: review.revision });
}

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map(async (target) => {
      await removeTestWorkspace(target);
    }),
  );
});

describe("chat workbench helpers", () => {
  it("previews existing workbench state, tree, and files without synchronizing or selecting", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    await fs.writeFile(path.join(projectRoot, "other.txt"), "Preview text\n");
    await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");
    const before = structuredClone(await deps.storage.chatSessionWorkbench.get("sess-1"));
    const ensure = vi.spyOn(deps.storage.chatSessionWorkbench, "ensure");
    const patch = vi.spyOn(deps.storage.chatSessionWorkbench, "patch");
    expect((await getChatSessionWorkbench(deps, "sess-1", { preview: true })).activeFilePath).toBe("index.ts");
    expect(
      (await getChatSessionWorkbenchTree(deps, "sess-1", { preview: true })).items.some(
        (item) => item.path === "other.txt",
      ),
    ).toBe(true);
    const preview = await getChatSessionWorkbenchFile(deps, "sess-1", "other.txt", { preview: true });
    expect(preview.content).toBe("Preview text\n");
    expect(preview.state.activeFilePath).toBe("index.ts");
    await expect(getChatSessionWorkbenchFile(deps, "sess-1", "../outside.txt", { preview: true })).rejects.toThrow(
      /Invalid relative path/,
    );
    expect(ensure).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
    expect(await deps.storage.chatSessionWorkbench.get("sess-1")).toEqual(before);
    await getChatSessionWorkbenchFile(deps, "sess-1", "other.txt");
    expect(ensure).toHaveBeenCalled();
    expect(patch).toHaveBeenCalled();
    expect((await deps.storage.chatSessionWorkbench.get("sess-1"))?.activeFilePath).toBe("other.txt");
  });

  it("does not initialize absent preview records or reconcile conflicting project ownership", async () => {
    const { deps } = await createGitWorkbenchFixture();
    const ensure = vi.spyOn(deps.storage.chatSessionWorkbench, "ensure");
    const patch = vi.spyOn(deps.storage.chatSessionWorkbench, "patch");
    const get = vi.spyOn(deps.storage.chatSessionWorkbench, "get").mockResolvedValueOnce(undefined);
    await expect(getChatSessionWorkbench(deps, "sess-1", { preview: true })).rejects.toMatchObject({
      code: "ENTITY_NOT_FOUND",
    });
    get.mockRestore();
    vi.spyOn(deps.storage.chatSessionProjects, "get").mockResolvedValue({
      sessionId: "sess-1",
      projectId: "other",
      createdAt: "2026-09-30T00:00:00.000Z",
      updatedAt: "2026-09-30T00:00:00.000Z",
    });
    await expect(getChatSessionWorkbenchTree(deps, "sess-1", { preview: true })).rejects.toThrow(
      /conversation project changed/,
    );
    expect(ensure).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it("rejects Windows aliases and protected descendants before offering a path review", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    for (const filePath of [
      ".git.",
      "node_modules ",
      ".goatcitadel-workbench.lock.",
      "NUL",
      "con.txt",
      "index.ts:hidden",
    ]) {
      await expect(
        previewChatSessionWorkbenchFileOperation(deps, "sess-1", { operation: "create_file", path: filePath }),
      ).rejects.toThrow(/cannot/);
    }
    await fs.mkdir(path.join(projectRoot, "folder", "node_modules"), { recursive: true });
    await expect(
      previewChatSessionWorkbenchFileOperation(deps, "sess-1", { operation: "delete", path: "folder" }),
    ).rejects.toThrow(/cannot mutate node_modules/);
    expect((await fs.stat(path.join(projectRoot, "folder", "node_modules"))).isDirectory()).toBe(true);
  }, 30_000);

  it("rejects path actions when reviewed source contents or folder membership changed", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const input = { operation: "rename" as const, path: "index.ts", targetPath: "renamed.ts" };
    const reviewed = await previewChatSessionWorkbenchFileOperation(deps, "sess-1", input);
    await fs.writeFile(path.join(projectRoot, "index.ts"), "new writer\n");
    await expect(
      runChatSessionWorkbenchFileOperation(deps, "sess-1", { ...input, expectedRevision: reviewed.revision }),
    ).rejects.toMatchObject({ code: "WRITE_CONFLICT", details: { reason: "WORKBENCH_PATH_REVISION_CONFLICT" } });
    expect(await fs.readFile(path.join(projectRoot, "index.ts"), "utf8")).toBe("new writer\n");
    await expect(fs.stat(path.join(projectRoot, "renamed.ts"))).rejects.toMatchObject({ code: "ENOENT" });

    await fs.mkdir(path.join(projectRoot, "notes"));
    await fs.writeFile(path.join(projectRoot, "notes", "first.txt"), "first");
    const removal = { operation: "delete" as const, path: "notes" };
    const folderReview = await previewChatSessionWorkbenchFileOperation(deps, "sess-1", removal);
    expect(folderReview.affectedPaths.map((entry) => entry.path)).toEqual(["notes", "notes/first.txt"]);
    await fs.writeFile(path.join(projectRoot, "notes", "later.txt"), "keep me");
    await expect(
      runChatSessionWorkbenchFileOperation(deps, "sess-1", { ...removal, expectedRevision: folderReview.revision }),
    ).rejects.toMatchObject({ code: "WRITE_CONFLICT" });
    expect(await fs.readFile(path.join(projectRoot, "notes", "later.txt"), "utf8")).toBe("keep me");
    const current = await previewChatSessionWorkbenchFileOperation(deps, "sess-1", removal);
    await runChatSessionWorkbenchFileOperation(deps, "sess-1", { ...removal, expectedRevision: current.revision });
    await expect(fs.stat(path.join(projectRoot, "notes"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("binds reviewed actions and destination identity and retains post-mutation truth", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const input = { operation: "create_file" as const, path: "new.txt", content: "reviewed" };
    const review = await previewChatSessionWorkbenchFileOperation(deps, "sess-1", input);
    await expect(
      runChatSessionWorkbenchFileOperation(deps, "sess-1", {
        ...input,
        content: "unreviewed",
        expectedRevision: review.revision,
      }),
    ).rejects.toMatchObject({ code: "WRITE_CONFLICT" });
    await fs.writeFile(path.join(projectRoot, "new.txt"), "another writer");
    await expect(
      runChatSessionWorkbenchFileOperation(deps, "sess-1", { ...input, expectedRevision: review.revision }),
    ).rejects.toMatchObject({ code: "WRITE_CONFLICT" });
    expect(await fs.readFile(path.join(projectRoot, "new.txt"), "utf8")).toBe("another writer");
    const deletion = { operation: "delete" as const, path: "new.txt" };
    const deletionReview = await previewChatSessionWorkbenchFileOperation(deps, "sess-1", deletion);
    vi.mocked(deps.publishRealtime).mockRejectedValueOnce(new Error("publication failed"));
    await expect(
      runChatSessionWorkbenchFileOperation(deps, "sess-1", { ...deletion, expectedRevision: deletionReview.revision }),
    ).rejects.toMatchObject({ mutationCommitted: true });
    await expect(fs.stat(path.join(projectRoot, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("serializes path actions and content saves sharing one reviewed file", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const file = await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");
    const operation = { operation: "rename" as const, path: "index.ts", targetPath: "renamed.ts" };
    const review = await previewChatSessionWorkbenchFileOperation(deps, "sess-1", operation);
    const results = await Promise.allSettled([
      saveChatSessionWorkbenchFile(deps, "sess-1", {
        path: "index.ts",
        content: "winner",
        expectedRevision: file.revision,
      }),
      runChatSessionWorkbenchFileOperation(deps, "sess-1", { ...operation, expectedRevision: review.revision }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "WRITE_CONFLICT" });
    const entries = await fs.readdir(projectRoot);
    expect(entries.filter((name) => ["index.ts", "renamed.ts"].includes(name))).toHaveLength(1);
  }, 30_000);

  it("syncs existing workbench state and hydrates serialized worktree paths", async () => {
    const { deps } = await createWorkbenchFixture();

    const state = await getChatSessionWorkbench(deps, "sess-1");

    expect(deps.requireChatSession).toHaveBeenCalledWith("sess-1");
    expect(state).toMatchObject({
      sessionId: "sess-1",
      projectId: "proj-1",
      worktreeStatus: "ready",
      validationStatus: "idle",
    });
    expect(state.worktreePath).toContain(".worktrees");
  });

  it("marks renamed and new files with literal paths in the tree, editor and review", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const renamed = "renamed [1].ts";
    const scratch = "new folder/notes with spaces.md";
    run("git", ["mv", "--", "index.ts", renamed], projectRoot);
    await fs.mkdir(path.join(projectRoot, "new folder"));
    await fs.writeFile(path.join(projectRoot, scratch), "local");
    const tree = await getChatSessionWorkbenchTree(deps, "sess-1");
    const diff = await getChatSessionWorkbenchDiff(deps, "sess-1");
    expect(tree.changedFiles).toEqual(diff.changedFiles);
    expect(tree.changedFiles).toEqual(expect.arrayContaining(["index.ts", renamed, scratch]));
    for (const file of [renamed, scratch]) {
      expect(tree.items.find((item) => item.path === file)?.changed).toBe(true);
      expect((await getChatSessionWorkbenchFile(deps, "sess-1", file)).changed).toBe(true);
    }
    await expect(exportChatSessionWorkbenchPatch(deps, "sess-1")).rejects.toThrow(/staged/);
    const restored = await revertChatSessionWorkbenchChanges(deps, "sess-1", { expectedRevision: diff.revision! });
    expect(restored.changedFiles).toEqual([]);
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = true;\n");
    await expect(fs.stat(path.join(projectRoot, renamed))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("marks stray existing worktree directories as blocked", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-workbench-"));
    tempRoots.push(root);

    const blockedPath = path.join(root, "blocked");
    await fs.mkdir(blockedPath, { recursive: true });
    expect(resolveWorkbenchPathStatus(blockedPath)).toBe("blocked");

    const readyPath = path.join(root, "ready");
    await fs.mkdir(readyPath, { recursive: true });
    await fs.writeFile(path.join(readyPath, ".git"), "gitdir: /tmp/demo/.git/worktrees/ready\n", "utf8");
    expect(resolveWorkbenchPathStatus(readyPath)).toBe("ready");
  });

  it("runs commands in an existing workbench worktree and updates validation state", async () => {
    const { deps } = await createWorkbenchFixture();

    const response = await runChatSessionWorkbenchCommand(deps, "sess-1", {
      command: "npm",
      args: ["--silent", "run", "test:pass"],
      timeoutMs: 30_000,
    });

    expect(response.state.validationStatus, response.run.stderrPreview).toBe("passed");
    expect(response.state.outputArtifactId).toBe(response.run.commandRunId);
    expect(response.run).toMatchObject({
      command: "npm",
      args: ["--silent", "run", "test:pass"],
      status: "passed",
      exitCode: 0,
      timedOut: false,
      validationStatus: "passed",
      stdoutBytes: 2,
      stderrBytes: 4,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    expect(response.run.stdoutPreview).toBe("ok");
    expect(response.run.stderrPreview).toBe("warn");
    expect(deps.publishRealtime).toHaveBeenCalledWith(
      "chat_workbench_updated",
      "chat",
      expect.objectContaining({
        type: "chat_workbench_command_started",
        validationStatus: "pending",
      }),
      expect.any(Object),
    );
    expect(deps.publishRealtime).toHaveBeenCalledWith(
      "chat_workbench_updated",
      "chat",
      expect.objectContaining({
        type: "chat_workbench_command_completed",
        status: "passed",
        validationStatus: "passed",
      }),
      expect.any(Object),
    );
  }, 30_000);

  it("runs workbench commands without inheriting credentials or a repository location", async () => {
    vi.stubEnv("GOATCITADEL_WORKBENCH_FIXTURE_TOKEN", "workbench-parent-secret");
    vi.stubEnv("GIT_DIR", path.join(os.tmpdir(), "goatcitadel-workbench-invoking-repo", ".git"));
    vi.stubEnv("GOATCITADEL_WORKBENCH_FIXTURE_API_KEY", "workbench-passthrough-secret");
    vi.stubEnv("GOATCITADEL_WORKBENCH_FIXTURE_ORDINARY", "ordinary-value");
    const envPresence = async (deps: ChatWorkbenchDependencies) =>
      (
        await runChatSessionWorkbenchCommand(deps, "sess-1", {
          command: "npm",
          args: ["--silent", "run", "test:env"],
          timeoutMs: 30_000,
        })
      ).run.stdoutPreview;
    try {
      expect(await envPresence((await createWorkbenchFixture()).deps)).toBe("false,false,true,false");
      const { deps } = await createWorkbenchFixture({
        spawnEnvPassthrough: ["GOATCITADEL_WORKBENCH_FIXTURE_API_KEY"],
      });
      expect(await envPresence(deps)).toBe("false,true,true,false");
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("fails a run whose package-manager argument Windows refuses, with the reason", async () => {
    const { deps } = await createWorkbenchFixture();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const response = await runChatSessionWorkbenchCommand(deps, "sess-1", {
        command: "npm",
        args: ["run", "test:pass", "--", 'x" & echo INJECTED & "y'],
        timeoutMs: 30_000,
      });
      expect(response.run).toMatchObject({ status: "failed", validationStatus: "failed", timedOut: false });
      expect(response.run.stderrPreview).toMatch(/cannot contain double quotes/);
      expect(response.state.validationStatus).toBe("failed");
      expect(deps.publishRealtime).toHaveBeenCalledWith(
        "chat_workbench_updated",
        "chat",
        expect.objectContaining({ type: "chat_workbench_command_completed", status: "failed" }),
        expect.any(Object),
      );
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("marks timed out workbench commands as failed validation", async () => {
    const { deps } = await createWorkbenchFixture();

    const response = await runChatSessionWorkbenchCommand(deps, "sess-1", {
      command: "npm",
      args: ["--silent", "run", "test:timeout"],
      timeoutMs: 50,
    });

    expect(response.state.validationStatus).toBe("failed");
    expect(response.run.status).toBe("timed_out");
    expect(response.run.timedOut).toBe(true);
    expect(response.run.validationStatus).toBe("failed");
  });

  it("caps captured stdout and returns a truncated preview", async () => {
    const { deps } = await createWorkbenchFixture();

    const response = await runChatSessionWorkbenchCommand(deps, "sess-1", {
      command: "npm",
      args: ["--silent", "run", "test:large-output"],
      timeoutMs: 30_000,
    });

    expect(response.run.status, response.run.stderrPreview).toBe("passed");
    expect(response.run.stdoutBytes).toBe(70_000);
    expect(response.run.stdoutTruncated).toBe(true);
    expect(response.run.stdoutPreview).toContain("...[truncated]");
    expect(response.run.stdoutPreview?.length).toBeLessThan(13_000);
  }, 30_000);

  it("rejects non-validation workbench commands before updating validation state", async () => {
    const { deps } = await createWorkbenchFixture();

    await expect(
      runChatSessionWorkbenchCommand(deps, "sess-1", {
        command: "node",
        args: ["-e", "process.exit(0)"],
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/Workbench command rejected/);
    expect(deps.storage.chatSessionWorkbench.ensure("sess-1").validationStatus).toBe("idle");
    expect(deps.publishRealtime).not.toHaveBeenCalled();
  });

  it("rejects patch export when a session has no ready worktree", async () => {
    const { deps } = await createWorkbenchFixture({ worktreeReady: false });

    await expect(exportChatSessionWorkbenchPatch(deps, "sess-1")).rejects.toThrow(
      "This session does not have a ready worktree yet.",
    );
  });

  it("exports, applies, and reverts workbench patches inside the project scope", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    await fs.writeFile(path.join(projectRoot, "index.ts"), "export const demo = false;\n", "utf8");

    const exported = await exportChatSessionWorkbenchPatch(deps, "sess-1");
    expect(exported.changedFiles).toEqual(["index.ts"]);
    expect(exported.revision).toBe((await getChatSessionWorkbenchDiff(deps, "sess-1")).revision);
    expect(exported.patch).toContain("-export const demo = true;");
    expect(exported.patch).toContain("+export const demo = false;");

    const revertedFile = await revertChatSessionWorkbenchFile(deps, "sess-1", {
      path: "index.ts",
      ...(await reviewedChanges(deps)),
    });
    expect(revertedFile.revertedFiles).toEqual(["index.ts"]);
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = true;\n");

    const applied = await applyChatSessionWorkbenchPatch(deps, "sess-1", { patch: exported.patch });
    expect(applied.applied).toBe(true);
    expect(applied.changedFiles).toEqual(["index.ts"]);
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = false;\n");

    const revertedAll = await revertChatSessionWorkbenchChanges(deps, "sess-1", await reviewedChanges(deps));
    expect(revertedAll.revertedFiles).toEqual(["index.ts"]);
    expect(revertedAll.changedFiles).toEqual([]);
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = true;\n");
  }, 30_000);

  it("reads the changes of a project without running its submodule's own Git commands", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const commands = new PlantedGitCommands(rootDir);
    commands.plantSubmodule(projectRoot);

    expect((await getChatSessionWorkbenchDiff(deps, "sess-1")).changedFiles).toEqual([]);
    expect(commands.ran()).toEqual([]);
  }, 30_000);

  it("checks a saved file without running a submodule's own Git commands", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const commands = new PlantedGitCommands(rootDir);
    commands.plantSubmodule(projectRoot);
    const { revision } = await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");

    await saveChatSessionWorkbenchFile(deps, "sess-1", {
      path: "index.ts",
      content: "export const demo = false;\n",
      expectedRevision: revision,
    });

    expect((await deps.storage.chatSessionWorkbench.ensure("sess-1")).validationStatus).toBe("passed");
    expect(commands.ran()).toEqual([]);
  }, 30_000);

  it("sees a submodule's changed commit, refuses to revert it and runs none of its Git commands", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const commands = new PlantedGitCommands(rootDir);
    commands.plantSubmodule(projectRoot, { newerCommit: true });
    fixtureGit(projectRoot, "config", "diff.submodule", "diff");

    const diff = await getChatSessionWorkbenchDiff(deps, "sess-1");

    expect(diff.changedFiles).toEqual(["library"]);
    expect(diff.diff).toContain("+Subproject commit ");
    expect(diff.revision).toBeUndefined();
    expect(diff.revertBlockedReason).toBe("This set of changes can't be reverted safely here. Review it in Git.");
    await expect(
      revertChatSessionWorkbenchChanges(deps, "sess-1", { expectedRevision: "0".repeat(64) }),
    ).rejects.toMatchObject({ code: "WRITE_CONFLICT" });
    expect(commands.ran()).toEqual([]);
  }, 30_000);

  it("fetches nothing for a partial clone, whose remote can be a command", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { revision } = await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");
    const commands = new PlantedGitCommands(rootDir);
    commands.plantFetch(projectRoot, "HEAD:./index.ts");

    // Each of these compares the changed file with the missing one and starts Git in a way of its own.
    const saved = await saveChatSessionWorkbenchFile(deps, "sess-1", {
      path: "index.ts",
      content: "export const demo = false;\n",
      expectedRevision: revision,
    });
    expect(saved.state.validationStatus).toBe("failed");
    expect(commands.ran()).toEqual([]);
    await expect(getChatSessionWorkbenchDiff(deps, "sess-1")).rejects.toThrow(
      "Git couldn't read the full worktree changes",
    );
    expect(commands.ran()).toEqual([]);
    await expect(getChatSessionWorkbenchFileDiff(deps, "sess-1", "index.ts")).rejects.toThrow("index.ts");
    expect(commands.ran()).toEqual([]);
  }, 60_000);

  it("round-trips a tracked deletion and refuses to undo a replacement under an old review", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const target = path.join(projectRoot, "index.ts");
    await fs.unlink(target);
    const exported = await exportChatSessionWorkbenchPatch(deps, "sess-1");
    expect(exported.patch).toContain("deleted file mode");
    const review = { path: "index.ts", expectedRevision: exported.revision };
    await fs.writeFile(target, "later work\n");
    await expect(revertChatSessionWorkbenchFile(deps, "sess-1", review)).rejects.toMatchObject({
      code: "WRITE_CONFLICT",
    });
    expect(await fs.readFile(target, "utf8")).toBe("later work\n");
    await fs.unlink(target);
    await revertChatSessionWorkbenchFile(deps, "sess-1", { path: "index.ts", ...(await reviewedChanges(deps)) });
    expect(await readNormalized(target)).toBe("export const demo = true;\n");
    expect((await applyChatSessionWorkbenchPatch(deps, "sess-1", { patch: exported.patch })).applied).toBe(true);
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("refuses empty, staged, partially staged, untracked and binary exports without changing files", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const target = path.join(projectRoot, "index.ts");
    const exportPatch = () => exportChatSessionWorkbenchPatch(deps, "sess-1");
    await expect(exportPatch()).rejects.toThrow(/no changes/i);
    await fs.writeFile(target, "staged\n");
    run("git", ["add", "--", "index.ts"], projectRoot);
    await expect(exportPatch()).rejects.toThrow(/staged/);
    await fs.writeFile(target, "unstaged\n");
    await expect(exportPatch()).rejects.toThrow(/staged/);
    const privateFile = path.join(projectRoot, "local.txt");
    await fs.writeFile(privateFile, "private local material");
    run("git", ["restore", "--staged", "--", "index.ts"], projectRoot);
    await expect(exportPatch()).rejects.toThrow(/untracked/);
    const mixed = await getChatSessionWorkbenchDiff(deps, "sess-1");
    expect(mixed.changedFiles).toEqual(["index.ts", "local.txt"]);
    expect(mixed.diff).not.toContain("private local material");
    expect(await fs.readFile(target, "utf8")).toBe("unstaged\n");
    expect(await fs.readFile(privateFile, "utf8")).toBe("private local material");
    await fs.unlink(privateFile);
    await fs.writeFile(target, Buffer.from([0, 255, 1]));
    await expect(exportPatch()).rejects.toThrow(/binary/);
  }, 30_000);

  it("rejects drift in tracked content, untracked bytes, new paths and the index before either revert", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const target = path.join(projectRoot, "index.ts");
    const scratch = path.join(projectRoot, "draft.txt");
    const review = () => reviewedChanges(deps);
    await fs.writeFile(target, "first\n");
    const first = await review();
    await fs.writeFile(target, "later\n");
    await expect(revertChatSessionWorkbenchFile(deps, "sess-1", { path: "index.ts", ...first })).rejects.toMatchObject({
      code: "WRITE_CONFLICT",
    });
    const second = await review();
    await fs.writeFile(scratch, "keep me");
    await expect(revertChatSessionWorkbenchChanges(deps, "sess-1", second)).rejects.toMatchObject({
      code: "WRITE_CONFLICT",
    });
    const third = await review();
    await fs.writeFile(scratch, "changed");
    await expect(revertChatSessionWorkbenchChanges(deps, "sess-1", third)).rejects.toMatchObject({
      code: "WRITE_CONFLICT",
    });
    run("git", ["add", "--", "index.ts"], projectRoot);
    await fs.writeFile(target, "working\n");
    const fourth = await review();
    await fs.writeFile(target, "other staged bytes\n");
    run("git", ["add", "--", "index.ts"], projectRoot);
    await fs.writeFile(target, "working\n");
    await expect(revertChatSessionWorkbenchChanges(deps, "sess-1", fourth)).rejects.toMatchObject({
      code: "WRITE_CONFLICT",
    });
    expect(await fs.readFile(target, "utf8")).toBe("working\n");
    expect(await fs.readFile(scratch, "utf8")).toBe("changed");
    expect(deps.publishRealtime).not.toHaveBeenCalled();
  }, 30_000);

  it("invalidates a review when only HEAD changes and accepts a fresh review once across two writers", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const target = path.join(projectRoot, "index.ts");
    await fs.writeFile(target, "reviewed change\n");
    const before = await reviewedChanges(deps);
    run("git", ["commit", "--allow-empty", "-m", "advance HEAD"], projectRoot);
    await expect(revertChatSessionWorkbenchChanges(deps, "sess-1", before)).rejects.toMatchObject({
      code: "WRITE_CONFLICT",
    });
    expect(await fs.readFile(target, "utf8")).toBe("reviewed change\n");

    const current = await reviewedChanges(deps);
    const outcomes = await Promise.allSettled([
      revertChatSessionWorkbenchChanges(deps, "sess-1", current),
      revertChatSessionWorkbenchFile({ ...deps }, "sess-1", { path: "index.ts", ...current }),
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "WRITE_CONFLICT" },
    });
    expect(await readNormalized(target)).toBe("export const demo = true;\n");
  }, 30_000);

  it("limits a confirmed revert to reviewed literal files and preserves ignored and out-of-scope files", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const nested = path.join(projectRoot, "new folder");
    const sibling = path.resolve(projectRoot, "..", "outside.txt");
    await fs.mkdir(nested);
    await fs.writeFile(sibling, "other project");
    await fs.writeFile(path.join(projectRoot, ".gitignore"), "private.tmp\n");
    await fs.writeFile(path.join(nested, "private.tmp"), "keep");
    await fs.writeFile(path.join(nested, "report [1].txt"), "remove");
    await fs.writeFile(path.join(projectRoot, "index.ts"), "changed\n");
    const review = await reviewedChanges(deps);
    await expect(
      revertChatSessionWorkbenchFile(deps, "sess-1", { ...review, path: "new folder" }),
    ).rejects.toMatchObject({ code: "WRITE_CONFLICT" });
    const result = await revertChatSessionWorkbenchChanges(deps, "sess-1", review);
    expect(result.revertedFiles.sort()).toEqual([".gitignore", "index.ts", "new folder/report [1].txt"]);
    expect(await fs.readFile(path.join(nested, "private.tmp"), "utf8")).toBe("keep");
    expect(await fs.readFile(sibling, "utf8")).toBe("other project");
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = true;\n");
  }, 30_000);

  it("narrows the reviewed deletion list when restoring ignore rules", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const ignore = path.join(projectRoot, ".gitignore");
    await fs.writeFile(ignore, "private.tmp\n");
    run("git", ["add", ".gitignore"], projectRoot);
    run("git", ["commit", "-m", "Protect local files"], projectRoot);
    await fs.writeFile(ignore, "previously-hidden.tmp\n");
    await fs.writeFile(path.join(projectRoot, "private.tmp"), "keep protected");
    await fs.writeFile(path.join(projectRoot, "previously-hidden.tmp"), "keep unreviewed");
    await fs.writeFile(path.join(projectRoot, "ordinary.tmp"), "discard reviewed");

    const review = await getChatSessionWorkbenchDiff(deps, "sess-1");
    expect(review.changedFiles.sort()).toEqual([".gitignore", "ordinary.tmp", "private.tmp"]);
    const result = await revertChatSessionWorkbenchChanges(deps, "sess-1", { expectedRevision: review.revision! });

    expect(result.revertedFiles.sort()).toEqual([".gitignore", "ordinary.tmp"]);
    expect(result.changedFiles).toEqual(["previously-hidden.tmp"]);
    expect(await readNormalized(ignore)).toBe("private.tmp\n");
    expect(await readNormalized(path.join(projectRoot, "private.tmp"))).toBe("keep protected");
    expect(await readNormalized(path.join(projectRoot, "previously-hidden.tmp"))).toBe("keep unreviewed");
    await expect(fs.stat(path.join(projectRoot, "ordinary.tmp"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(deps.publishRealtime).toHaveBeenLastCalledWith(
      "chat_workbench_updated",
      "chat",
      expect.objectContaining({ revertedFiles: result.revertedFiles }),
      expect.anything(),
    );
  }, 30_000);

  it("honors inherited protection when removing untracked ignore overrides", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    await fs.writeFile(path.join(projectRoot, ".gitignore"), "private.tmp\nlocal/inner/.gitignore\n");
    run("git", ["add", ".gitignore"], projectRoot);
    run("git", ["commit", "-m", "Protect local files and nested rules"], projectRoot);
    const local = path.join(projectRoot, "local");
    const inner = path.join(local, "inner");
    await fs.mkdir(inner, { recursive: true });
    await fs.writeFile(path.join(local, ".gitignore"), "!private.tmp\n!inner/.gitignore\n");
    await fs.writeFile(path.join(inner, ".gitignore"), "secret.txt\n");
    await fs.writeFile(path.join(local, "private.tmp"), "keep protected");
    await fs.writeFile(path.join(inner, "ordinary.tmp"), "discard reviewed");

    const review = await getChatSessionWorkbenchDiff(deps, "sess-1");
    expect(review.changedFiles.sort()).toEqual([
      "local/.gitignore",
      "local/inner/.gitignore",
      "local/inner/ordinary.tmp",
      "local/private.tmp",
    ]);
    const result = await revertChatSessionWorkbenchChanges(deps, "sess-1", { expectedRevision: review.revision! });

    expect(result.revertedFiles.sort()).toEqual(["local/.gitignore", "local/inner/ordinary.tmp"]);
    expect(result.changedFiles).toEqual([]);
    expect(await readNormalized(path.join(local, "private.tmp"))).toBe("keep protected");
    expect(await readNormalized(path.join(inner, ".gitignore"))).toBe("secret.txt\n");
  }, 30_000);

  it("refuses unreadable status before patching and preserves the write if the second read fails", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { patch } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);
    const target = path.join(projectRoot, "index.ts");
    const status = vi.spyOn(changeReview, "readWorkbenchStatus");
    try {
      const failure = new Error("unreadable status");
      status.mockRejectedValueOnce(failure);
      await expect(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch })).rejects.toBe(failure);
      expect(await readNormalized(target)).toBe("export const demo = true;\n");
      expect(deps.publishRealtime).not.toHaveBeenCalled();

      status.mockResolvedValueOnce({ files: [], records: [] }).mockRejectedValueOnce(failure);
      await expect(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch })).rejects.toMatchObject({
        mutationCommitted: true,
        cause: failure,
        details: { reason: "WORKBENCH_WRITE_UNCONFIRMED" },
      });
      expect(await readNormalized(target)).toBe("export const demo = false;\n");
    } finally {
      status.mockRestore();
    }
  }, 30_000);

  it("treats a partial Git apply as an unconfirmed write even when preflight passed", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const addFile = (name: string) =>
      [
        `diff --git a/workspace/demo/${name} b/workspace/demo/${name}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/workspace/demo/${name}`,
        "@@ -0,0 +1 @@",
        "+content",
        "",
      ].join("\n");
    // Git can check both paths before creating the directory needed for the first one.
    const patch = addFile("second/child.txt") + addFile("second");
    await expect(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch, checkOnly: true })).resolves.toMatchObject({
      applied: false,
    });
    expect(deps.storage.chatSessionWorkbench.ensure("sess-1").validationStatus).toBe("passed");
    vi.mocked(deps.publishRealtime).mockClear();
    await expect(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch })).rejects.toMatchObject({
      mutationCommitted: true,
      details: { reason: "WORKBENCH_WRITE_UNCONFIRMED" },
    });
    expect(await readNormalized(path.join(projectRoot, "second", "child.txt"))).toBe("content\n");
    expect(deps.publishRealtime).not.toHaveBeenCalled();
    expect(deps.storage.chatSessionWorkbench.ensure("sess-1").validationStatus).toBe("failed");
    expect((await getChatSessionWorkbenchDiff(deps, "sess-1")).state.validationStatus).toBe("failed");
    expect((await getChatSessionWorkbenchOutput(deps, "sess-1")).state.validationStatus).toBe("failed");

    // A previous helper result is still inspectable, but cannot validate the partial write.
    deps.storage.codeModeRuns.list = vi.fn(() => [
      { runId: "old", sessionId: "sess-1", status: "completed", language: "typescript" },
    ]) as never;
    const output = await getChatSessionWorkbenchOutput(deps, "sess-1");
    expect(output.helperRuns[0]?.status).toBe("completed");
    expect(output.state.worktreePath).toBe("./.worktrees/sess-1");
    expect(output.state.validationStatus).toBe("failed");
    expect(deps.storage.chatSessionWorkbench.ensure("sess-1").validationStatus).toBe("failed");

    const fresh = await runChatSessionWorkbenchCommand(deps, "sess-1", { command: "git", args: ["diff", "--check"] });
    expect(fresh.state.validationStatus).toBe("passed");
    expect(fresh.state.outputArtifactId).toBe(fresh.run.commandRunId);
  }, 30_000);

  it("retains patch commit truth on publication failure only when Git wrote files", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { patch, pin } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);
    const failure = new Error("internal publish failure");
    vi.mocked(deps.publishRealtime).mockRejectedValue(failure);
    await expect(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch, checkOnly: true })).rejects.toBe(failure);
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = true;\n");
    await expect(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch, ...pin })).rejects.toMatchObject({
      mutationCommitted: true,
      message: expect.stringMatching(/patch.*inspect/i),
      cause: failure,
    });
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = false;\n");
    await expect(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch })).rejects.toBe(failure);
  }, 30_000);

  it("checks the editor revision too and preserves committed truth after publication fails", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const target = path.join(projectRoot, "index.ts");
    const old = await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");
    await fs.writeFile(target, "new bytes\n");
    const review = await reviewedChanges(deps);
    await expect(
      revertChatSessionWorkbenchFile(deps, "sess-1", {
        ...review,
        path: "index.ts",
        expectedFileRevision: old.revision,
      }),
    ).rejects.toMatchObject({ code: "WRITE_CONFLICT" });
    expect(await fs.readFile(target, "utf8")).toBe("new bytes\n");
    vi.mocked(deps.publishRealtime).mockRejectedValueOnce(new Error("disconnected"));
    await expect(revertChatSessionWorkbenchChanges(deps, "sess-1", review)).rejects.toMatchObject({
      mutationCommitted: true,
      details: { reason: "WORKBENCH_WRITE_UNCONFIRMED" },
      message: expect.stringMatching(/revert.*inspect/i),
    });
    expect(await readNormalized(target)).toBe("export const demo = true;\n");
  }, 30_000);

  it("removes untracked files when reverting all workbench changes", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    await fs.writeFile(path.join(projectRoot, "scratch.txt"), "temporary\n", "utf8");

    const reverted = await revertChatSessionWorkbenchChanges(deps, "sess-1", await reviewedChanges(deps));

    expect(reverted.revertedFiles).toEqual(["scratch.txt"]);
    await expect(fs.stat(path.join(projectRoot, "scratch.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("runs governed file tree operations inside the project workbench scope", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();

    const createdFolder = await runReviewedOperation(deps, "sess-1", {
      operation: "create_folder",
      path: "docs",
    });
    const folderStat = await fs.stat(path.join(projectRoot, "docs"));
    expect(folderStat.isDirectory()).toBe(true);
    expect(createdFolder.output.output).toContain("Created folder docs.");

    const createdFile = await runReviewedOperation(deps, "sess-1", {
      operation: "create_file",
      path: "docs/notes.md",
      content: "# Notes\n",
    });
    expect(createdFile.state.activeFilePath).toBe("docs/notes.md");
    expect(await readNormalized(path.join(projectRoot, "docs", "notes.md"))).toBe("# Notes\n");
    expect(createdFile.tree.items.some((item) => item.path === "docs/notes.md")).toBe(true);

    const renamed = await runReviewedOperation(deps, "sess-1", {
      operation: "rename",
      path: "docs/notes.md",
      targetPath: "docs/renamed.md",
    });
    expect(renamed.state.activeFilePath).toBe("docs/renamed.md");
    await expect(fs.stat(path.join(projectRoot, "docs", "notes.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readNormalized(path.join(projectRoot, "docs", "renamed.md"))).toBe("# Notes\n");

    const duplicated = await runReviewedOperation(deps, "sess-1", {
      operation: "duplicate",
      path: "docs/renamed.md",
      targetPath: "docs/copy.md",
    });
    expect(duplicated.state.activeFilePath).toBe("docs/copy.md");
    expect(await readNormalized(path.join(projectRoot, "docs", "copy.md"))).toBe("# Notes\n");

    const moved = await runReviewedOperation(deps, "sess-1", {
      operation: "move",
      path: "docs/copy.md",
      targetPath: "copy.md",
    });
    expect(moved.state.activeFilePath).toBe("copy.md");
    expect(await readNormalized(path.join(projectRoot, "copy.md"))).toBe("# Notes\n");

    const deleted = await runReviewedOperation(deps, "sess-1", {
      operation: "delete",
      path: "copy.md",
    });
    expect(deleted.state.activeFilePath).toBeFalsy();
    await expect(fs.stat(path.join(projectRoot, "copy.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(deps.publishRealtime).toHaveBeenCalledWith(
      "chat_workbench_updated",
      "chat",
      expect.objectContaining({ type: "chat_workbench_file_operation_completed", operation: "delete" }),
      expect.objectContaining({ eventAuthority: "retained_stream" }),
    );
  }, 30_000);

  it("rejects file tree operations outside allowed workbench paths", async () => {
    const { deps } = await createGitWorkbenchFixture();

    await expect(
      runReviewedOperation(deps, "sess-1", {
        operation: "create_file",
        path: "../escape.ts",
      }),
    ).rejects.toThrow(/Invalid relative path/);
    await expect(
      runReviewedOperation(deps, "sess-1", {
        operation: "delete",
        path: ".git/config",
      }),
    ).rejects.toThrow(/Git metadata/);
    await expect(
      runReviewedOperation(deps, "sess-1", {
        operation: "delete",
        path: ".GIT/config",
      }),
    ).rejects.toThrow(/Git metadata/);
    await expect(
      runReviewedOperation(deps, "sess-1", {
        operation: "create_file",
        path: "NODE_MODULES/pkg/index.js",
      }),
    ).rejects.toThrow(/node_modules/);
  }, 30_000);

  it("rejects symlink destinations and parents before workbench writes", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const createOutsideTarget = path.join(os.tmpdir(), `goatcitadel-workbench-create-${Date.now()}-${process.pid}.txt`);
    const createLinkPath = path.join(projectRoot, "dangling-create.md");
    const canCreateFileSymlinks = await createDanglingFileSymlink(createLinkPath, createOutsideTarget);
    if (canCreateFileSymlinks) {
      await expect(
        runReviewedOperation(deps, "sess-1", {
          operation: "create_file",
          path: "dangling-create.md",
          content: "created outside\n",
        }),
        // The policy-engine path jail resolves the dangling link first and refuses its outside target.
      ).rejects.toThrow(/target already exists|outside write jail/);
      await expect(fs.stat(createOutsideTarget)).rejects.toMatchObject({ code: "ENOENT" });

      const saveOutsideTarget = path.join(os.tmpdir(), `goatcitadel-workbench-save-${Date.now()}-${process.pid}.txt`);
      const saveLinkPath = path.join(projectRoot, "dangling-save.md");
      if (await createDanglingFileSymlink(saveLinkPath, saveOutsideTarget)) {
        await expect(
          saveChatSessionWorkbenchFile(deps, "sess-1", {
            path: "dangling-save.md",
            content: "saved outside\n",
            expectedRevision: null,
          }),
        ).rejects.toThrow(/symbolic.link writes|outside write jail/);
        await expect(fs.stat(saveOutsideTarget)).rejects.toMatchObject({ code: "ENOENT" });
      }
      await fs.rm(saveOutsideTarget, { force: true });

      await fs.writeFile(path.join(projectRoot, "source.md"), "source\n", "utf8");
      const duplicateOutsideTarget = path.join(
        os.tmpdir(),
        `goatcitadel-workbench-duplicate-${Date.now()}-${process.pid}.txt`,
      );
      const duplicateLinkPath = path.join(projectRoot, "dangling-duplicate.md");
      if (await createDanglingFileSymlink(duplicateLinkPath, duplicateOutsideTarget)) {
        await expect(
          runReviewedOperation(deps, "sess-1", {
            operation: "duplicate",
            path: "source.md",
            targetPath: "dangling-duplicate.md",
          }),
        ).rejects.toThrow(/target already exists|outside write jail/);
        await expect(fs.stat(duplicateOutsideTarget)).rejects.toMatchObject({ code: "ENOENT" });
      }
      await fs.rm(duplicateOutsideTarget, { force: true });
    } else {
      expect(process.platform).toBe("win32");
      console.warn("Skipping file-symlink workbench escape coverage; Windows file symlink privileges are unavailable.");
    }

    const outsideProjectDir = path.join(rootDir, "outside-project");
    await fs.mkdir(outsideProjectDir, { recursive: true });
    const linkedParentPath = path.join(projectRoot, "linked-parent");
    if (!(await createDirectorySymlink(linkedParentPath, outsideProjectDir))) {
      throw new Error("Directory symlink/junction coverage unavailable; cannot verify parent escape guard.");
    }
    await expect(
      runReviewedOperation(deps, "sess-1", {
        operation: "create_file",
        path: "linked-parent/escaped.md",
        content: "escaped project scope\n",
      }),
    ).rejects.toThrow(/outside the project root/);
    await expect(fs.stat(path.join(outsideProjectDir, "escaped.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      saveChatSessionWorkbenchFile(deps, "sess-1", {
        path: "linked-parent/escaped-save.md",
        content: "escaped save scope\n",
        expectedRevision: null,
      }),
    ).rejects.toThrow(/outside the project root/);
    await expect(fs.stat(path.join(outsideProjectDir, "escaped-save.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await fs.rm(createOutsideTarget, { force: true });
  }, 30_000);

  it("creates a workbench worktree from a git project and publishes the lifecycle event", async () => {
    const { deps, rootDir } = await createGitWorkbenchFixture({ worktreeReady: false });

    const state = await createChatSessionWorkbenchWorktree(deps, "sess-1", { baseRef: "HEAD" });

    expect(state).toMatchObject({
      sessionId: "sess-1",
      projectId: "proj-1",
      baseRef: "HEAD",
      worktreeStatus: "ready",
    });
    expect(state.worktreePath).toBe("./.worktrees/sess-1");
    const hydratedWorktreePath = path.resolve(rootDir, state.worktreePath.replace(/^\.\//, ""));
    await expect(fs.stat(path.join(hydratedWorktreePath, ".git"))).resolves.toBeDefined();
    expect(deps.publishRealtime).toHaveBeenCalledWith(
      "chat_workbench_updated",
      "chat",
      expect.objectContaining({
        type: "chat_workbench_worktree_created",
        sessionId: "sess-1",
        projectId: "proj-1",
        baseRef: "HEAD",
      }),
    );
  }, 30_000);

  it("skips post-write validation when a save leaves the worktree unchanged", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const existingContent = await fs.readFile(path.join(projectRoot, "index.ts"), "utf8");

    const file = await saveChatSessionWorkbenchFile(deps, "sess-1", {
      path: "index.ts",
      content: existingContent,
      expectedRevision: (await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts")).revision,
    });

    expect(file.changed).toBe(false);
    expect(file.state.validationStatus).toBe("idle");
    expect(deps.publishRealtime).toHaveBeenCalledWith(
      "chat_workbench_updated",
      "chat",
      expect.objectContaining({
        type: "chat_workbench_post_write_validation_completed",
        validationStatus: "idle",
        validation: expect.objectContaining({
          status: "skipped",
          reason: "No changed files were detected after the write.",
          changedFiles: [],
        }),
      }),
      expect.objectContaining({
        eventAuthority: "retained_stream",
      }),
    );
  }, 30_000);

  it("rejects a stale editor save after another writer changes the file", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const reviewed = await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");
    await fs.writeFile(path.join(projectRoot, "index.ts"), "export const winner = true;\n", "utf8");

    await expect(
      saveChatSessionWorkbenchFile(deps, "sess-1", {
        path: "index.ts",
        content: "export const stale = true;\n",
        expectedRevision: reviewed.revision,
      }),
    ).rejects.toMatchObject({
      code: "WRITE_CONFLICT",
    });
    expect(await fs.readFile(path.join(projectRoot, "index.ts"), "utf8")).toBe("export const winner = true;\n");
  }, 30_000);

  it("allows only one simultaneous Gateway save of the same reviewed file", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const before = await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");
    const outcomes = await Promise.allSettled(
      ["first", "second"].map((label) =>
        saveChatSessionWorkbenchFile({ ...deps }, "sess-1", {
          path: "index.ts",
          content: `export const writer = "${label}";\n`,
          expectedRevision: before.revision,
        }),
      ),
    );
    const saved = outcomes.filter((outcome) => outcome.status === "fulfilled");
    expect(saved).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: "WRITE_CONFLICT" }) }),
    ]);
    if (saved[0]?.status !== "fulfilled") throw new Error("Missing successful writer");
    expect(await fs.readFile(path.join(projectRoot, "index.ts"), "utf8")).toBe(saved[0].value.content);
  }, 30_000);

  it("acknowledges its saved snapshot even if another writer changes the file during follow-up validation", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const before = await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");
    vi.mocked(deps.publishRealtime).mockImplementation(async (_channel, _topic, payload) => {
      if (payload.type === "chat_workbench_post_write_validation_completed") {
        await fs.writeFile(path.join(projectRoot, "index.ts"), "export const later = true;\n", "utf8");
      }
    });
    const saved = await saveChatSessionWorkbenchFile(deps, "sess-1", {
      path: "index.ts",
      content: "export const submitted = true;\n",
      expectedRevision: before.revision,
    });
    expect(saved.content).toBe("export const submitted = true;\n");
    const current = await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");
    expect(current.content).toBe("export const later = true;\n");
    expect(current.revision).not.toBe(saved.revision);
  }, 30_000);

  it("preserves non-retryable write truth if post-write publication fails", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    const before = await getChatSessionWorkbenchFile(deps, "sess-1", "index.ts");
    vi.mocked(deps.publishRealtime).mockRejectedValue(new Error("publication failed"));
    await expect(
      saveChatSessionWorkbenchFile(deps, "sess-1", {
        path: "index.ts",
        content: "export const saved = true;\n",
        expectedRevision: before.revision,
      }),
    ).rejects.toMatchObject({ mutationCommitted: true });
    expect(await fs.readFile(path.join(projectRoot, "index.ts"), "utf8")).toBe("export const saved = true;\n");
  }, 30_000);

  it("returns a scoped tree and marks changed nested files without surfacing node_modules", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    await fs.mkdir(path.join(projectRoot, "src"), { recursive: true });
    await fs.mkdir(path.join(projectRoot, "node_modules", "ignored"), { recursive: true });
    await fs.writeFile(path.join(projectRoot, "src", "feature.ts"), "export const changed = true;\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "node_modules", "ignored", "index.js"), "ignored\n", "utf8");

    const tree = await getChatSessionWorkbenchTree(deps, "sess-1");

    expect(tree.rootPath).toBe("demo");
    expect(tree.changedFiles).toContain("src/feature.ts");
    expect(tree.changedFiles).not.toContain("src/");
    expect(tree.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src", kind: "directory", changed: true }),
        expect.objectContaining({ path: "src/feature.ts", kind: "file", depth: 1, changed: true }),
      ]),
    );
    expect(tree.items.some((entry) => entry.path.startsWith("node_modules"))).toBe(false);
  }, 30_000);

  it("guards workbench file saves and reads at file boundary errors", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    await fs.mkdir(path.join(projectRoot, "src"), { recursive: true });

    await expect(
      saveChatSessionWorkbenchFile(deps, "sess-1", {
        path: "large.txt",
        content: "x".repeat(256 * 1024 + 1),
        expectedRevision: null,
      }),
    ).rejects.toThrow(/too large for the workbench editor/i);
    await expect(
      saveChatSessionWorkbenchFile(deps, "sess-1", {
        path: "src",
        content: "not a file",
        expectedRevision: null,
      }),
    ).rejects.toThrow(/Path is a directory: src/);
    await expect(
      saveChatSessionWorkbenchFile(deps, "sess-1", {
        path: "missing/child.ts",
        content: "export const child = true;\n",
        expectedRevision: null,
      }),
    ).rejects.toThrow(/Parent directory does not exist/);

    await expect(getChatSessionWorkbenchFile(deps, "sess-1", "missing.ts")).rejects.toThrow(/Workbench file/);
    await expect(getChatSessionWorkbenchFile(deps, "sess-1", "src")).rejects.toThrow(/Path is a directory: src/);
    await fs.writeFile(path.join(projectRoot, "too-large.txt"), "x".repeat(256 * 1024 + 1), "utf8");
    await expect(getChatSessionWorkbenchFile(deps, "sess-1", "too-large.txt")).rejects.toThrow(
      /too large for the workbench viewer/i,
    );
  }, 30_000);

  it("saves files, runs post-write validation, and rejects invalid changed JSON before git validation", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    await fs.writeFile(path.join(projectRoot, "config.json"), "{}\n", "utf8");
    run("git", ["add", "."], path.dirname(path.dirname(projectRoot)));
    run("git", ["commit", "-m", "add json"], path.dirname(path.dirname(projectRoot)));

    const file = await saveChatSessionWorkbenchFile(deps, "sess-1", {
      path: "config.json",
      content: "{ invalid json",
      expectedRevision: (await getChatSessionWorkbenchFile(deps, "sess-1", "config.json")).revision,
    });
    expect(file).toEqual(
      expect.objectContaining({
        path: "config.json",
        changed: true,
        diagnostics: [
          expect.objectContaining({
            source: "json_parse",
            severity: "error",
            filePath: "config.json",
            code: "workbench.validation.failed",
          }),
        ],
      }),
    );

    const publishedValidation = vi
      .mocked(deps.publishRealtime)
      .mock.calls.find(([, , payload]) => payload.type === "chat_workbench_post_write_validation_completed")?.[2];
    expect(publishedValidation).toEqual(
      expect.objectContaining({
        validationStatus: "failed",
        validation: expect.objectContaining({
          status: "failed",
          commandLabel: "JSON parse",
          reason: "Changed JSON failed to parse.",
          changedFiles: ["config.json"],
        }),
        diagnostics: [
          expect.objectContaining({
            source: "json_parse",
            filePath: "config.json",
          }),
        ],
      }),
    );
    expect(deps.storage.chatSessionWorkbench.ensure("sess-1").validationStatus).toBe("failed");
  }, 30_000);

  it("reads workbench files with language metadata and rejects binary viewer payloads", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    await fs.writeFile(path.join(projectRoot, "README.md"), "# Notes\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "app.js"), "export const app = true;\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "style.css"), "body { color: black; }\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "index.html"), "<main>Hello</main>\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "notes"), "plain text\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "binary.dat"), Buffer.from([0, 1, 2, 3, 4, 5]));

    const file = await getChatSessionWorkbenchFile(deps, "sess-1", "README.md");

    expect(file).toEqual(
      expect.objectContaining({
        path: "README.md",
        contentType: "text/markdown",
        language: "md",
        content: "# Notes\n",
      }),
    );
    await expect(getChatSessionWorkbenchFile(deps, "sess-1", "app.js")).resolves.toMatchObject({
      contentType: "text/javascript",
      language: "js",
    });
    await expect(getChatSessionWorkbenchFile(deps, "sess-1", "style.css")).resolves.toMatchObject({
      contentType: "text/css",
      language: "css",
    });
    await expect(getChatSessionWorkbenchFile(deps, "sess-1", "index.html")).resolves.toMatchObject({
      contentType: "text/html",
      language: "html",
    });
    await expect(getChatSessionWorkbenchFile(deps, "sess-1", "notes")).resolves.toMatchObject({
      contentType: "text/plain",
      language: "text",
    });
    await expect(getChatSessionWorkbenchFile(deps, "sess-1", "binary.dat")).rejects.toThrow(/binary/i);
  }, 30_000);

  it("returns original and modified content for changed and untracked file diffs", async () => {
    const { deps, projectRoot } = await createGitWorkbenchFixture();
    await fs.writeFile(path.join(projectRoot, "index.ts"), "export const demo = false;\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "new-file.ts"), "export const added = true;\n", "utf8");

    await expect(getChatSessionWorkbenchFileDiff(deps, "sess-1", "index.ts")).resolves.toMatchObject({
      path: "index.ts",
      changed: true,
      originalContent: "export const demo = true;\n",
      modifiedContent: "export const demo = false;\n",
    });
    await expect(getChatSessionWorkbenchFileDiff(deps, "sess-1", "new-file.ts")).resolves.toMatchObject({
      path: "new-file.ts",
      changed: true,
      originalContent: "",
      modifiedContent: "export const added = true;\n",
    });
  }, 30_000);

  it("returns unchanged file diffs from the current worktree content", async () => {
    const { deps } = await createGitWorkbenchFixture();

    const diff = await getChatSessionWorkbenchFileDiff(deps, "sess-1", "index.ts");

    expect(diff).toMatchObject({
      path: "index.ts",
      changed: false,
    });
    expect(diff.originalContent.replaceAll("\r\n", "\n")).toBe("export const demo = true;\n");
    expect(diff.modifiedContent.replaceAll("\r\n", "\n")).toBe("export const demo = true;\n");
  }, 30_000);

  it("throws failed patch output when a scoped patch cannot apply", async () => {
    const { deps } = await createGitWorkbenchFixture();
    const patch = [
      "diff --git a/workspace/demo/index.ts b/workspace/demo/index.ts",
      "--- a/workspace/demo/index.ts",
      "+++ b/workspace/demo/index.ts",
      "@@ -99,1 +99,1 @@",
      "-missing line",
      "+replacement line",
      "",
    ].join("\n");

    await expect(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch })).rejects.toThrow(/patch/i);
    expect(deps.storage.chatSessionWorkbench.ensure("sess-1").validationStatus).toBe("failed");
    expect(deps.publishRealtime).toHaveBeenLastCalledWith(
      "chat_workbench_updated",
      "chat",
      expect.objectContaining({ type: "chat_workbench_patch_checked", applied: false, checkOnly: true }),
      expect.anything(),
    );
  }, 30_000);

  it("guarded apply refuses when HEAD moved without touching files", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { patch, pin, worktreePath } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);
    run("git", ["commit", "--allow-empty", "-m", "moved"], worktreePath);
    const before = captureCodeModeGitWorktreeState(worktreePath, CODE_MODE_GIT_CAPTURE_TIMEOUT_MS);

    const refusal = await expectPatchRefusal(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch, ...pin }));
    expect(refusal.reason).toBe("head_moved");
    expect(refusal.code).toBe("STATE_CONFLICT");
    expect(refusal.details).toEqual({ reason: "head_moved" });
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = true;\n");
    expect(captureCodeModeGitWorktreeState(worktreePath, CODE_MODE_GIT_CAPTURE_TIMEOUT_MS).stateHash).toBe(
      before.stateHash,
    );
    expect(deps.publishRealtime).not.toHaveBeenCalled();
  }, 30_000);

  it("guarded apply refuses on dirty-state drift", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { patch, pin } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);
    await fs.writeFile(path.join(projectRoot, "stray.ts"), "export const stray = 1;\n", "utf8");

    const refusal = await expectPatchRefusal(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch, ...pin }));
    expect(refusal.reason).toBe("state_drift");
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = true;\n");
    expect(deps.publishRealtime).not.toHaveBeenCalled();
  }, 30_000);

  it("guarded apply refuses when the expected state hash is missing", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { patch, pin } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);

    const refusal = await expectPatchRefusal(
      applyChatSessionWorkbenchPatch(deps, "sess-1", { patch, expectedWorktreeHead: pin.expectedWorktreeHead }),
    );
    expect(refusal.reason).toBe("state_drift");
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = true;\n");
  }, 30_000);

  it("guarded apply runs git apply --check first and refuses a failing check without mutating the worktree", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { pin, worktreePath } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);
    const failingPatch = [
      "diff --git a/workspace/demo/index.ts b/workspace/demo/index.ts",
      "--- a/workspace/demo/index.ts",
      "+++ b/workspace/demo/index.ts",
      "@@ -99,1 +99,1 @@",
      "-missing line",
      "+replacement line",
      "",
    ].join("\n");

    const refusal = await expectPatchRefusal(
      applyChatSessionWorkbenchPatch(deps, "sess-1", { patch: failingPatch, ...pin }),
    );
    expect(refusal.reason).toBe("check_failed");
    expect(captureCodeModeGitWorktreeState(worktreePath, CODE_MODE_GIT_CAPTURE_TIMEOUT_MS).stateHash).toBe(
      pin.expectedWorktreeStateHash,
    );
    expect(deps.storage.chatSessionWorkbench.ensure("sess-1").validationStatus).toBe("idle");
    expect(deps.publishRealtime).not.toHaveBeenCalled();
  }, 30_000);

  it("guarded apply bounds a long git apply --check refusal message", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { pin } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);
    const failingPatch = Array.from({ length: 12 }, (_, index) => {
      const filePath = `workspace/demo/${"missing-".repeat(10)}${index}.ts`;
      return [
        `diff --git a/${filePath} b/${filePath}`,
        `--- a/${filePath}`,
        `+++ b/${filePath}`,
        "@@ -1,1 +1,1 @@",
        "-missing line",
        "+replacement line",
      ].join("\n");
    })
      .join("\n")
      .concat("\n");

    const refusal = await expectPatchRefusal(
      applyChatSessionWorkbenchPatch(deps, "sess-1", { patch: failingPatch, ...pin }),
    );
    expect(refusal.reason).toBe("check_failed");
    expect(refusal.message.length).toBeLessThanOrEqual(243);
  }, 30_000);

  it("guarded apply refuses an out-of-scope patch with a typed refusal", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { pin, worktreePath } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);
    const outOfScopePatch = [
      "diff --git a/../../escape.ts b/../../escape.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/../../escape.ts",
      "@@ -0,0 +1 @@",
      "+export const escaped = true;",
      "",
    ].join("\n");

    const refusal = await expectPatchRefusal(
      applyChatSessionWorkbenchPatch(deps, "sess-1", { patch: outOfScopePatch, ...pin }),
    );
    expect(refusal.reason).toBe("out_of_scope");
    expect(captureCodeModeGitWorktreeState(worktreePath, CODE_MODE_GIT_CAPTURE_TIMEOUT_MS).stateHash).toBe(
      pin.expectedWorktreeStateHash,
    );
  }, 30_000);

  it("guarded apply applies a scoped patch when the pin still holds", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { patch, pin } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);

    const applied = await applyChatSessionWorkbenchPatch(deps, "sess-1", { patch, ...pin });
    expect(applied.applied).toBe(true);
    expect(applied.changedFiles).toEqual(["index.ts"]);
    expect(await readNormalized(path.join(projectRoot, "index.ts"))).toBe("export const demo = false;\n");
  }, 30_000);

  it("guarded apply on a sub-scoped project refuses project-relative and outside-scope paths", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { patch, pin, worktreePath } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);
    expect(patch).toContain("diff --git a/workspace/demo/index.ts b/workspace/demo/index.ts");
    // Unguarded callers may send project-relative paths (rewritten with --directory); guarded mode never does.
    const projectRelative = patch.replaceAll("workspace/demo/index.ts", "index.ts");
    const outsideScope = [
      patch.trimEnd(),
      "diff --git a/workspace/other.ts b/workspace/other.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/workspace/other.ts",
      "@@ -0,0 +1 @@",
      "+export const other = true;",
      "",
    ].join("\n");

    for (const candidate of [projectRelative, outsideScope]) {
      const refusal = await expectPatchRefusal(
        applyChatSessionWorkbenchPatch(deps, "sess-1", { patch: candidate, ...pin }),
      );
      expect(refusal.reason).toBe("out_of_scope");
    }
    expect(captureCodeModeGitWorktreeState(worktreePath, CODE_MODE_GIT_CAPTURE_TIMEOUT_MS).stateHash).toBe(
      pin.expectedWorktreeStateHash,
    );
    expect(deps.publishRealtime).not.toHaveBeenCalled();
  }, 30_000);

  it("guarded apply turns pre-write errors into precondition_failed refusals", async () => {
    const { deps, projectRoot, rootDir } = await createGitWorkbenchFixture();
    const { patch, pin, worktreePath } = await preparePinnedWorkbenchPatch(deps, projectRoot, rootDir);
    const oversize = `${patch}${"+".repeat(4 * 1024 * 1024)}\n`;

    const tooLarge = await expectPatchRefusal(
      applyChatSessionWorkbenchPatch(deps, "sess-1", { patch: oversize, ...pin }),
    );
    expect(tooLarge.reason).toBe("precondition_failed");
    expect(tooLarge.message).toMatch(/4 MB workbench limit/);
    expect(tooLarge.message.length).toBeLessThan(400);

    const checkOnly = await expectPatchRefusal(
      applyChatSessionWorkbenchPatch(deps, "sess-1", { patch, ...pin, checkOnly: true }),
    );
    expect(checkOnly.reason).toBe("precondition_failed");

    vi.mocked(deps.requireChatSession).mockRejectedValueOnce(new Error("Chat session sess-1 was not found."));
    const missing = await expectPatchRefusal(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch, ...pin }));
    expect(missing.reason).toBe("precondition_failed");
    expect(missing.message).toMatch(/not found/);

    // Unguarded callers keep the plain errors.
    await expect(applyChatSessionWorkbenchPatch(deps, "sess-1", { patch: oversize })).rejects.not.toBeInstanceOf(
      ChatWorkbenchPatchRefusedError,
    );
    expect(captureCodeModeGitWorktreeState(worktreePath, CODE_MODE_GIT_CAPTURE_TIMEOUT_MS).stateHash).toBe(
      pin.expectedWorktreeStateHash,
    );
    expect(deps.publishRealtime).not.toHaveBeenCalled();
  }, 30_000);

  it("summarizes helper run output and maps latest helper status onto validation state", async () => {
    const { deps } = await createWorkbenchFixture();
    deps.storage.codeModeRuns.list = vi.fn(() => [
      {
        runId: "run-latest",
        sessionId: "sess-1",
        status: "failed",
        language: "typescript",
        requestedOutputIntent: "validate",
        stdoutPreview: "stdout tail",
        stderrPreview: "stderr tail",
        createdAt: "2026-04-10T00:02:00.000Z",
      },
      {
        runId: "run-other-session",
        sessionId: "other",
        status: "completed",
        language: "typescript",
        requestedOutputIntent: "validate",
        stdoutPreview: "hidden",
        stderrPreview: "",
        createdAt: "2026-04-10T00:01:00.000Z",
      },
    ]) as never;

    const output = await getChatSessionWorkbenchOutput(deps, "sess-1");

    expect(output.state.validationStatus).toBe("failed");
    expect(output.state.outputArtifactId).toBe("code-mode-run:run-latest");
    expect(output.state.worktreePath).toBe("./.worktrees/sess-1");
    expect(output.helperRuns).toHaveLength(1);
    expect(output.output).toContain("typescript helper");
    expect(output.output).toContain("stdout tail");
    expect(output.output).toContain("stderr tail");
  });

  it("uses hydrated session-scoped Code Mode runs for helper validation state", async () => {
    const { deps } = await createWorkbenchFixture();
    deps.storage.codeModeRuns.list = vi.fn(() => {
      throw new Error("global Code Mode listing should not be used");
    }) as never;
    deps.listCodeModeRuns = vi.fn(() => [
      {
        runId: "run-expired",
        sessionId: "sess-1",
        status: "expired",
        language: "typescript",
        requestedOutputIntent: "validate",
        stdoutPreview: "",
        stderrPreview: "approval expired",
        createdAt: "2026-04-10T00:03:00.000Z",
      },
    ]) as never;

    const output = await getChatSessionWorkbenchOutput(deps, "sess-1");

    expect(deps.listCodeModeRuns).toHaveBeenCalledWith({ sessionId: "sess-1", limit: 8 });
    expect(output.state.validationStatus).toBe("failed");
    expect(output.state.outputArtifactId).toBe("code-mode-run:run-expired");
    expect(output.output).toContain("typescript helper · expired");
    expect(output.output).toContain("approval expired");
  });

  it("reports idle and stored validation output when no helper runs exist", async () => {
    const { deps } = await createWorkbenchFixture();

    await expect(getChatSessionWorkbenchOutput(deps, "sess-1")).resolves.toEqual(
      expect.objectContaining({
        helperRuns: [],
        output: "No validation output yet.",
        state: expect.objectContaining({ validationStatus: "idle", worktreePath: "./.worktrees/sess-1" }),
      }),
    );

    deps.storage.chatSessionWorkbench.patch("sess-1", { validationStatus: "passed" });
    await expect(getChatSessionWorkbenchOutput(deps, "sess-1")).resolves.toEqual(
      expect.objectContaining({
        helperRuns: [],
        output: "Latest validation status: passed.",
        state: expect.objectContaining({ validationStatus: "passed" }),
      }),
    );
  });
});

describe("detectPackageManagerFromRoot", () => {
  it("returns pnpm when pnpm-lock.yaml is present", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-pm-pnpm-"));
    tempRoots.push(root);
    await fs.writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n", "utf8");
    expect(detectPackageManagerFromRoot(root)).toBe("pnpm");
  });

  it("returns npm when only package-lock.json is present", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-pm-npm-"));
    tempRoots.push(root);
    await fs.writeFile(path.join(root, "package-lock.json"), "{}", "utf8");
    expect(detectPackageManagerFromRoot(root)).toBe("npm");
  });

  it("returns yarn when only yarn.lock is present", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-pm-yarn-"));
    tempRoots.push(root);
    await fs.writeFile(path.join(root, "yarn.lock"), "# yarn lockfile\n", "utf8");
    expect(detectPackageManagerFromRoot(root)).toBe("yarn");
  });

  it("returns bun when only bun.lockb is present", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-pm-bun-"));
    tempRoots.push(root);
    await fs.writeFile(path.join(root, "bun.lockb"), "", "utf8");
    expect(detectPackageManagerFromRoot(root)).toBe("bun");
  });

  it("returns undefined when no recognized lockfile is present", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-pm-none-"));
    tempRoots.push(root);
    expect(detectPackageManagerFromRoot(root)).toBeUndefined();
  });

  it("prefers pnpm-lock.yaml when multiple lockfiles coexist", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-pm-priority-"));
    tempRoots.push(root);
    await fs.writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n", "utf8");
    await fs.writeFile(path.join(root, "package-lock.json"), "{}", "utf8");
    expect(detectPackageManagerFromRoot(root)).toBe("pnpm");
  });
});

describe("chat workbench package manager hydration", () => {
  it("hydrates packageManager from the project workspace lockfile", async () => {
    const { deps, rootDir } = await createGitWorkbenchFixture();
    await fs.writeFile(path.join(rootDir, "workspace", "demo", "package-lock.json"), "{}", "utf8");

    const state = await getChatSessionWorkbench(deps, "sess-1");

    expect(state.packageManager).toBe("npm");
  });

  it("falls back to repo-root lockfile when the project subpath has none", async () => {
    const { deps, rootDir } = await createGitWorkbenchFixture();
    await fs.writeFile(path.join(rootDir, "yarn.lock"), "# yarn lockfile\n", "utf8");

    const state = await getChatSessionWorkbench(deps, "sess-1");

    expect(state.packageManager).toBe("yarn");
  });

  it("leaves packageManager undefined when no lockfile exists at either root", async () => {
    const { deps } = await createGitWorkbenchFixture();

    const state = await getChatSessionWorkbench(deps, "sess-1");

    expect(state.packageManager).toBeUndefined();
  });

  it("keeps the cached packageManager when the lockfile changes mid-session", async () => {
    const { deps, rootDir } = await createGitWorkbenchFixture();
    const lockfilePath = path.join(rootDir, "workspace", "demo", "package-lock.json");
    await fs.writeFile(lockfilePath, "{}", "utf8");

    const initial = await getChatSessionWorkbench(deps, "sess-1");
    expect(initial.packageManager).toBe("npm");

    await fs.rm(lockfilePath, { force: true });
    await fs.writeFile(path.join(rootDir, "workspace", "demo", "yarn.lock"), "# yarn lockfile\n", "utf8");

    const afterChange = await getChatSessionWorkbench(deps, "sess-1");
    expect(afterChange.packageManager).toBe("npm");
  });
});

async function createWorkbenchFixture(
  options: { worktreeReady?: boolean; spawnEnvPassthrough?: string[] } = {},
): Promise<{ deps: ChatWorkbenchDependencies }> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-workbench-command-"));
  tempRoots.push(rootDir);
  const worktreePath = path.join(rootDir, ".worktrees", "sess-1");
  const projectRoot = path.join(worktreePath, "workspace", "demo");
  if (options.worktreeReady !== false) {
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.writeFile(path.join(worktreePath, ".git"), "gitdir: /tmp/demo/.git/worktrees/sess-1\n", "utf8");
    await fs.writeFile(
      path.join(projectRoot, "package.json"),
      JSON.stringify(
        {
          scripts: {
            "test:pass": "node -e \"process.stdout.write('ok'); process.stderr.write('warn');\"",
            "test:timeout": 'node -e "setTimeout(() => {}, 1000);"',
            "test:large-output": "node -e \"process.stdout.write('x'.repeat(70000));\"",
            "test:env":
              "node -e \"process.stdout.write([process.env.GOATCITADEL_WORKBENCH_FIXTURE_TOKEN, process.env.GOATCITADEL_WORKBENCH_FIXTURE_API_KEY, process.env.GOATCITADEL_WORKBENCH_FIXTURE_ORDINARY, process.env.GIT_DIR].map(Boolean).join(','));\"",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  let state: ChatSessionWorkbenchRecord = {
    sessionId: "sess-1",
    projectId: "proj-1",
    baseRef: "HEAD",
    worktreePath: options.worktreeReady === false ? undefined : worktreePath,
    worktreeStatus: options.worktreeReady === false ? ("uninitialized" as const) : ("ready" as const),
    activeFilePath: undefined as string | undefined,
    diffArtifactId: undefined as string | undefined,
    outputArtifactId: undefined as string | undefined,
    validationStatus: "idle" as const,
    createdAt: "2026-04-10T00:00:00.000Z",
    updatedAt: "2026-04-10T00:00:00.000Z",
  };

  const deps: ChatWorkbenchDependencies = {
    config: {
      rootDir,
      assistant: {
        workspaceDir: "workspace",
        worktreesDir: ".worktrees",
      },
      toolPolicy: {
        sandbox: {
          writeJailRoots: [rootDir],
          readOnlyRoots: [],
          ...(options.spawnEnvPassthrough ? { spawnEnvPassthrough: options.spawnEnvPassthrough } : {}),
        },
      },
    } as ChatWorkbenchDependencies["config"],
    storage: {
      chatProjects: {
        get: () => ({
          projectId: "proj-1",
          workspacePath: "demo",
        }),
      },
      chatSessionProjects: {
        get: () => ({
          sessionId: "sess-1",
          projectId: "proj-1",
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:00:00.000Z",
        }),
      },
      chatSessionWorkbench: {
        get: () => state,
        ensure: () => state,
        patch: (_sessionId: string, input: Partial<ChatSessionWorkbenchRecord>) => {
          state = {
            ...state,
            ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
            updatedAt: "2026-04-10T00:01:00.000Z",
          };
          return state;
        },
      },
      codeModeRuns: {
        list: () => [],
      },
    } as ChatWorkbenchDependencies["storage"],
    requireChatSession: vi.fn(),
    publishRealtime: vi.fn(),
  };
  return { deps };
}

async function createGitWorkbenchFixture(
  options: { worktreeReady?: boolean } = {},
): Promise<{ deps: ChatWorkbenchDependencies; projectRoot: string; rootDir: string }> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-workbench-git-"));
  tempRoots.push(rootDir);
  const sourceProjectRoot = path.join(rootDir, "workspace", "demo");
  await fs.mkdir(sourceProjectRoot, { recursive: true });
  run("git", ["init"], rootDir);
  run("git", ["config", "user.email", "test@example.com"], rootDir);
  run("git", ["config", "user.name", "Test User"], rootDir);
  await fs.writeFile(path.join(sourceProjectRoot, "index.ts"), "export const demo = true;\n", "utf8");
  run("git", ["add", "."], rootDir);
  run("git", ["commit", "-m", "initial"], rootDir);

  const worktreePath = path.join(rootDir, ".worktrees", "sess-1");
  if (options.worktreeReady !== false) {
    run("git", ["worktree", "add", worktreePath, "HEAD"], rootDir);
  }
  const projectRoot = path.join(worktreePath, "workspace", "demo");

  let state: ChatSessionWorkbenchRecord = {
    sessionId: "sess-1",
    projectId: "proj-1",
    baseRef: "HEAD",
    worktreePath: options.worktreeReady === false ? undefined : worktreePath,
    worktreeStatus: options.worktreeReady === false ? ("uninitialized" as const) : ("ready" as const),
    activeFilePath: undefined as string | undefined,
    diffArtifactId: undefined as string | undefined,
    outputArtifactId: undefined as string | undefined,
    validationStatus: "idle" as const,
    createdAt: "2026-04-10T00:00:00.000Z",
    updatedAt: "2026-04-10T00:00:00.000Z",
  };

  const deps: ChatWorkbenchDependencies = {
    config: {
      rootDir,
      assistant: {
        workspaceDir: "workspace",
        worktreesDir: ".worktrees",
      },
      toolPolicy: {
        sandbox: {
          writeJailRoots: [rootDir],
          readOnlyRoots: [],
        },
      },
    } as ChatWorkbenchDependencies["config"],
    storage: {
      chatProjects: {
        get: () => ({
          projectId: "proj-1",
          workspacePath: "demo",
        }),
      },
      chatSessionProjects: {
        get: () => ({
          sessionId: "sess-1",
          projectId: "proj-1",
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:00:00.000Z",
        }),
      },
      chatSessionWorkbench: {
        get: () => state,
        ensure: () => state,
        patch: (_sessionId: string, input: Partial<ChatSessionWorkbenchRecord>) => {
          state = {
            ...state,
            ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
            updatedAt: "2026-04-10T00:01:00.000Z",
          };
          return state;
        },
      },
      codeModeRuns: {
        list: () => [],
      },
    } as ChatWorkbenchDependencies["storage"],
    requireChatSession: vi.fn(),
    publishRealtime: vi.fn(),
  };
  return { deps, projectRoot, rootDir };
}

function run(command: string, args: string[], cwd: string): void {
  execFileSync(command, args, {
    cwd,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

async function preparePinnedWorkbenchPatch(
  deps: ChatWorkbenchDependencies,
  projectRoot: string,
  rootDir: string,
): Promise<{
  patch: string;
  worktreePath: string;
  pin: { expectedWorktreeHead: string; expectedWorktreeStateHash: string };
}> {
  const worktreePath = path.join(rootDir, ".worktrees", "sess-1");
  await fs.writeFile(path.join(projectRoot, "index.ts"), "export const demo = false;\n", "utf8");
  const exported = await exportChatSessionWorkbenchPatch(deps, "sess-1");
  await revertChatSessionWorkbenchFile(deps, "sess-1", { path: "index.ts", ...(await reviewedChanges(deps)) });
  vi.mocked(deps.publishRealtime).mockClear();
  const state = captureCodeModeGitWorktreeState(worktreePath, CODE_MODE_GIT_CAPTURE_TIMEOUT_MS);
  return {
    patch: exported.patch,
    worktreePath,
    pin: { expectedWorktreeHead: state.headHash, expectedWorktreeStateHash: state.stateHash },
  };
}

async function expectPatchRefusal(pending: Promise<unknown>): Promise<ChatWorkbenchPatchRefusedError> {
  const error = await pending.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ChatWorkbenchPatchRefusedError);
  return error as ChatWorkbenchPatchRefusedError;
}

async function readNormalized(filePath: string): Promise<string> {
  return (await fs.readFile(filePath, "utf8")).replaceAll("\r\n", "\n");
}

async function createDanglingFileSymlink(linkPath: string, targetPath: string): Promise<boolean> {
  try {
    await fs.symlink(targetPath, linkPath, "file");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") {
      return false;
    }
    throw error;
  }
}

async function createDirectorySymlink(linkPath: string, targetPath: string): Promise<boolean> {
  try {
    await fs.symlink(targetPath, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") {
      return false;
    }
    throw error;
  }
}

async function removeTestWorkspace(target: string): Promise<void> {
  const resolved = path.resolve(target);
  const ownedPrefix =
    path.basename(resolved).startsWith("goatcitadel-workbench-") ||
    path.basename(resolved).startsWith("goatcitadel-pm-");
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !ownedPrefix) {
    throw new Error("Refusing cleanup outside a task-owned temporary Workbench fixture.");
  }
  const transientCodes = new Set(["EBUSY", "ENOTEMPTY", "EPERM"]);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await fs.rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!transientCodes.has(String(code)) || attempt === 7) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}
