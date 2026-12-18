import { setGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import { freshReadsActive } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { __resetWorkbenchSessionDraftsForTests } from "./workbench-session-drafts";
import React from "react";
import { act, create as createRenderer, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeWorkbenchActionError, useChatWorkbench } from "./useChatWorkbench";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiMocks = vi.hoisted(() => ({
  applyChatSessionWorkbenchPatch: vi.fn(),
  createChatSessionWorkbenchWorktree: vi.fn(),
  exportChatSessionWorkbenchPatch: vi.fn(),
  fetchChatSessionWorkbench: vi.fn(),
  fetchChatSessionWorkbenchDiff: vi.fn(),
  fetchChatSessionWorkbenchFile: vi.fn(),
  fetchChatSessionWorkbenchFileDiff: vi.fn(),
  fetchChatSessionWorkbenchOutput: vi.fn(),
  fetchChatSessionWorkbenchTree: vi.fn(),
  revertChatSessionWorkbenchChanges: vi.fn(),
  revertChatSessionWorkbenchFile: vi.fn(),
  runChatSessionWorkbenchCommand: vi.fn(),
  previewChatSessionWorkbenchFileOperation: vi.fn(),
  runChatSessionWorkbenchFileOperation: vi.fn(),
  saveChatSessionWorkbenchFile: vi.fn(),
}));

const hookMocks = vi.hoisted(() => ({
  useRefreshSubscription: vi.fn(),
}));

vi.mock("@goatcitadel/mission-control-shared/api/chat", () => ({
  applyChatSessionWorkbenchPatch: apiMocks.applyChatSessionWorkbenchPatch,
  createChatSessionWorkbenchWorktree: apiMocks.createChatSessionWorkbenchWorktree,
  exportChatSessionWorkbenchPatch: apiMocks.exportChatSessionWorkbenchPatch,
  fetchChatSessionWorkbench: apiMocks.fetchChatSessionWorkbench,
  fetchChatSessionWorkbenchDiff: apiMocks.fetchChatSessionWorkbenchDiff,
  fetchChatSessionWorkbenchFile: apiMocks.fetchChatSessionWorkbenchFile,
  fetchChatSessionWorkbenchFileDiff: apiMocks.fetchChatSessionWorkbenchFileDiff,
  fetchChatSessionWorkbenchOutput: apiMocks.fetchChatSessionWorkbenchOutput,
  fetchChatSessionWorkbenchTree: apiMocks.fetchChatSessionWorkbenchTree,
  revertChatSessionWorkbenchChanges: apiMocks.revertChatSessionWorkbenchChanges,
  revertChatSessionWorkbenchFile: apiMocks.revertChatSessionWorkbenchFile,
  runChatSessionWorkbenchCommand: apiMocks.runChatSessionWorkbenchCommand,
  previewChatSessionWorkbenchFileOperation: apiMocks.previewChatSessionWorkbenchFileOperation,
  runChatSessionWorkbenchFileOperation: apiMocks.runChatSessionWorkbenchFileOperation,
  saveChatSessionWorkbenchFile: apiMocks.saveChatSessionWorkbenchFile,
}));

vi.mock("@goatcitadel/mission-control-shared/api/chat-workbench-operations", () => ({
  fetchChatSessionWorkbench: apiMocks.fetchChatSessionWorkbench,
  fetchChatSessionWorkbenchTree: apiMocks.fetchChatSessionWorkbenchTree,
  fetchChatSessionWorkbenchFile: apiMocks.fetchChatSessionWorkbenchFile,
  fetchChatSessionWorkbenchFileDiff: apiMocks.fetchChatSessionWorkbenchFileDiff,
  fetchChatSessionWorkbenchDiff: apiMocks.fetchChatSessionWorkbenchDiff,
  fetchChatSessionWorkbenchOutput: apiMocks.fetchChatSessionWorkbenchOutput,
  createChatSessionWorkbenchWorktree: apiMocks.createChatSessionWorkbenchWorktree,
  saveChatSessionWorkbenchFile: apiMocks.saveChatSessionWorkbenchFile,
  previewChatSessionWorkbenchFileOperation: apiMocks.previewChatSessionWorkbenchFileOperation,
  runChatSessionWorkbenchFileOperation: apiMocks.runChatSessionWorkbenchFileOperation,
  runChatSessionWorkbenchCommand: apiMocks.runChatSessionWorkbenchCommand,
  applyChatSessionWorkbenchPatch: apiMocks.applyChatSessionWorkbenchPatch,
  exportChatSessionWorkbenchPatch: apiMocks.exportChatSessionWorkbenchPatch,
  revertChatSessionWorkbenchFile: apiMocks.revertChatSessionWorkbenchFile,
  revertChatSessionWorkbenchChanges: apiMocks.revertChatSessionWorkbenchChanges,
}));
vi.mock("@goatcitadel/mission-control-shared/api/client-core", () => ({
  getGatewayApiBaseUrl: () => "http://gateway-test",
}));

vi.mock("@goatcitadel/mission-control-shared/hooks/useRefreshSubscription", () => ({
  useRefreshSubscription: hookMocks.useRefreshSubscription,
}));

const workbenchState = {
  sessionId: "session-1",
  worktreeStatus: "ready",
  activeFilePath: "src/index.ts",
  branchName: "coverage",
  baseRef: "main",
};

const workbenchTree = {
  state: workbenchState,
  changedFiles: ["src/index.ts", "README.md"],
  items: [
    { path: "README.md", kind: "file" },
    { path: "src", kind: "directory" },
    { path: "src/index.ts", kind: "file" },
  ],
};

const workbenchDiff = { state: workbenchState, revision: "c".repeat(64), patch: "diff --git" };
const workbenchOutput = { state: workbenchState, output: "ok" };
const workbenchFile = {
  revision: "a".repeat(64),
  state: workbenchState,
  path: "src/index.ts",
  content: "export const value = 1;",
};
const workbenchFileDiff = { state: workbenchState, path: "src/index.ts", patch: "@@ diff" };

const renderers: ReactTestRenderer[] = [];
function create(...args: Parameters<typeof createRenderer>) {
  const result = createRenderer(...args);
  renderers.push(result);
  return result;
}
afterEach(async () => {
  await act(async () => {
    for (const renderer of renderers.splice(0)) renderer.unmount();
  });
});

let latest: ReturnType<typeof useChatWorkbench> | null = null;
let storage = new Map<string, string>();
const addEventListener = vi.fn();
const removeEventListener = vi.fn();

function installWindow() {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
      },
      addEventListener,
      removeEventListener,
    },
  });
}

function Harness(props: { sessionId?: string | null; enabled?: boolean }) {
  latest = useChatWorkbench({
    sessionId: props.sessionId === undefined ? "session-1" : props.sessionId,
    enabled: props.enabled ?? true,
  });
  return null;
}

async function flushAsyncEffects(cycles = 4) {
  await vi.dynamicImportSettled();
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve();
  }
}

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function primeSuccessMocks() {
  apiMocks.fetchChatSessionWorkbench.mockResolvedValue({ state: workbenchState });
  apiMocks.fetchChatSessionWorkbenchTree.mockResolvedValue(workbenchTree);
  apiMocks.fetchChatSessionWorkbenchDiff.mockResolvedValue(workbenchDiff);
  apiMocks.fetchChatSessionWorkbenchOutput.mockResolvedValue(workbenchOutput);
  apiMocks.fetchChatSessionWorkbenchFile.mockImplementation(async (sessionId, path) => ({
    ...workbenchFile,
    path,
    state: { ...workbenchState, sessionId },
  }));
  apiMocks.fetchChatSessionWorkbenchFileDiff.mockImplementation(async (sessionId, path) => ({
    ...workbenchFileDiff,
    path,
    state: { ...workbenchState, sessionId },
  }));
  apiMocks.saveChatSessionWorkbenchFile.mockResolvedValue({ ...workbenchFile, content: "changed" });
  apiMocks.createChatSessionWorkbenchWorktree.mockResolvedValue({ state: workbenchState });
  apiMocks.runChatSessionWorkbenchCommand.mockResolvedValue({
    state: workbenchState,
    output: { state: workbenchState, output: "tests passed" },
  });
  apiMocks.runChatSessionWorkbenchFileOperation.mockResolvedValue({
    state: { ...workbenchState, activeFilePath: "src/new.ts" },
    operation: "create_file",
    path: "src/new.ts",
    changedFiles: ["src/new.ts"],
    tree: {
      ...workbenchTree,
      changedFiles: ["src/new.ts"],
      items: [...workbenchTree.items, { path: "src/new.ts", kind: "file" }],
    },
    output: { state: workbenchState, output: "Created file src/new.ts." },
  });
  apiMocks.applyChatSessionWorkbenchPatch.mockResolvedValue({
    state: workbenchState,
    output: { state: workbenchState, output: "patch applied" },
    applied: true,
  });
  apiMocks.exportChatSessionWorkbenchPatch.mockResolvedValue({
    state: workbenchState,
    patch: "diff --git exported",
  });
  apiMocks.revertChatSessionWorkbenchFile.mockResolvedValue({
    state: workbenchState,
    output: { state: workbenchState, output: "file reverted" },
  });
  apiMocks.revertChatSessionWorkbenchChanges.mockResolvedValue({
    state: workbenchState,
    output: { state: workbenchState, output: "all reverted" },
  });
}

describe("useChatWorkbench", () => {
  beforeEach(() => {
    setGatewayCallerScope("");
    __resetWorkbenchSessionDraftsForTests();
    latest = null;
    storage = new Map<string, string>();
    addEventListener.mockClear();
    removeEventListener.mockClear();
    Object.values(apiMocks).forEach((mock) => mock.mockReset());
    hookMocks.useRefreshSubscription.mockReset();
    primeSuccessMocks();
    installWindow();
  });

  it("hydrates workbench state, persisted UI state, selected file, and refresh subscription", async () => {
    storage.set(
      "goatcitadel.chat.workbench.ui.session-1",
      JSON.stringify({ expandedPaths: [" src ", "src"], selectedFilePath: " src/index.ts " }),
    );

    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });

    // Mount effects start the first optional read import after the initial act callback.
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    expect(apiMocks.fetchChatSessionWorkbench).toHaveBeenCalledWith("session-1");
    expect(apiMocks.fetchChatSessionWorkbenchFile).toHaveBeenCalledWith("session-1", "src/index.ts");
    expect(latest!.workbenchState).toEqual(workbenchState);
    expect(latest!.workbenchTree).toEqual(workbenchTree);
    expect(latest!.selectedWorkbenchFile).toEqual(workbenchFile);
    expect(latest!.selectedWorkbenchFileDiff).toEqual(workbenchFileDiff);
    expect(latest!.workbenchDraftContent).toBe("export const value = 1;");
    expect(latest!.workbenchExpandedPaths).toEqual(["src"]);
    expect(latest!.workbenchError).toBeNull();
    expect(hookMocks.useRefreshSubscription).toHaveBeenCalledWith(
      "chat",
      expect.any(Function),
      expect.objectContaining({ enabled: true, coalesceMs: 900 }),
    );
  });

  it("reviews without applying and ignores a pending review after the active session changes", async () => {
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Harness sessionId="path-review-a" />);
      await flushAsyncEffects();
    });
    const input = { operation: "rename" as const, path: "src/index.ts", targetPath: "src/next.ts" };
    const review = { input, revision: "a".repeat(64), sourceKind: "file" as const, affectedPaths: [], totalBytes: 0 };
    apiMocks.previewChatSessionWorkbenchFileOperation.mockResolvedValueOnce(review);
    await act(async () => {
      await expect(latest!.previewWorkbenchFileOperation(input)).resolves.toEqual(review);
    });
    expect(apiMocks.previewChatSessionWorkbenchFileOperation).toHaveBeenCalledWith("path-review-a", input);
    expect(apiMocks.runChatSessionWorkbenchFileOperation).not.toHaveBeenCalled();
    const pending = deferred<typeof review>();
    apiMocks.previewChatSessionWorkbenchFileOperation.mockReturnValueOnce(pending.promise);
    let result!: ReturnType<NonNullable<typeof latest>["previewWorkbenchFileOperation"]>;
    await act(async () => {
      result = latest!.previewWorkbenchFileOperation(input);
      renderer.update(<Harness sessionId="path-review-b" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      pending.resolve(review);
      await expect(result).resolves.toBeNull();
    });
    expect(latest!.workbenchError).toBeNull();
  });

  it("keeps a rejected path operation visible without automatically reviewing or retrying it", async () => {
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    apiMocks.runChatSessionWorkbenchFileOperation.mockRejectedValueOnce(
      Object.assign(new Error("API error 409"), { status: 409 }),
    );
    await act(async () => {
      await expect(
        latest!.runWorkbenchFileOperation({
          operation: "delete",
          path: "src/index.ts",
          expectedRevision: "a".repeat(64),
        }),
      ).resolves.toBe(false);
    });
    expect(latest!.workbenchError).toContain("Review the action again");
    expect(latest!.workbenchError).not.toContain("API error");
    expect(apiMocks.previewChatSessionWorkbenchFileOperation).not.toHaveBeenCalled();
    expect(apiMocks.runChatSessionWorkbenchFileOperation).toHaveBeenCalledTimes(1);
    expect(latest!.selectedWorkbenchFile).toEqual(workbenchFile);
  });

  it("rehydrates a ready workbench and changed files after a reload remount", async () => {
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });

    expect(latest!.workbenchState).toEqual(workbenchState);
    expect(latest!.workbenchTree?.changedFiles).toEqual(["src/index.ts", "README.md"]);

    await act(async () => {
      renderer.unmount();
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });

    expect(apiMocks.fetchChatSessionWorkbench).toHaveBeenCalledTimes(2);
    expect(apiMocks.fetchChatSessionWorkbench).toHaveBeenLastCalledWith("session-1");
    expect(latest!.workbenchState?.worktreeStatus).toBe("ready");
    expect(latest!.workbenchTree?.changedFiles).toEqual(["src/index.ts", "README.md"]);
  });

  it("normalizes workbench action error causes", () => {
    expect(describeWorkbenchActionError(new Error("specific failure"), "fallback")).toBe("specific failure");
    expect(describeWorkbenchActionError("string failure", "fallback")).toBe("fallback");
    expect(describeWorkbenchActionError(null, "fallback")).toBe("fallback");
  });

  it("saves dirty drafts and protects unsaved work with beforeunload", async () => {
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });

    act(() => {
      latest!.setWorkbenchDraftContent("changed");
    });
    expect(latest!.hasDirtyWorkbenchDraft).toBe(true);
    expect(addEventListener).toHaveBeenCalledWith("beforeunload", expect.any(Function));

    await act(async () => {
      await expect(latest!.saveWorkbenchFile()).resolves.toBe(true);
      await flushAsyncEffects();
    });

    expect(apiMocks.saveChatSessionWorkbenchFile).toHaveBeenCalledWith("session-1", {
      path: "src/index.ts",
      content: "changed",
      expectedRevision: workbenchFile.revision,
    });
    expect(latest!.workbenchDraftContent).toBe("changed");
    expect(latest!.hasDirtyWorkbenchDraft).toBe(false);
  });

  it("discards a refresh's stale tree and blocks old-path reads during a rename", async () => {
    act(() => {
      create(<Harness />);
    });
    // Let the initial lazy read finish before holding a second refresh open.
    await act(async () => {
      await flushAsyncEffects();
    });
    const oldPath = "src/index.ts";
    expect(apiMocks.fetchChatSessionWorkbenchTree).toHaveBeenCalledOnce();
    expect(latest!.selectedWorkbenchFile?.path).toBe(oldPath);
    const newPath = "src/renamed.ts";
    const oldTree = deferred<typeof workbenchTree>();
    const renamed = deferred<Awaited<ReturnType<typeof apiMocks.runChatSessionWorkbenchFileOperation>>>();
    apiMocks.fetchChatSessionWorkbenchTree.mockImplementationOnce(() => oldTree.promise);
    apiMocks.runChatSessionWorkbenchFileOperation.mockImplementationOnce(() => renamed.promise);
    apiMocks.fetchChatSessionWorkbenchFile.mockClear();
    apiMocks.fetchChatSessionWorkbenchFileDiff.mockClear();

    let refresh!: Promise<void>;
    await act(async () => {
      refresh = latest!.refreshWorkbench();
    });
    await vi.waitFor(() => expect(apiMocks.fetchChatSessionWorkbenchTree).toHaveBeenCalledTimes(2));

    let operation!: Promise<boolean>;
    await act(async () => {
      operation = latest!.runWorkbenchFileOperation({
        operation: "rename",
        path: oldPath,
        targetPath: newPath,
        expectedRevision: "a".repeat(64),
      });
    });
    await vi.waitFor(() => expect(apiMocks.runChatSessionWorkbenchFileOperation).toHaveBeenCalledOnce());
    await act(async () => {
      oldTree.resolve(workbenchTree);
      await refresh;
      await expect(latest!.openWorkbenchFile(oldPath)).resolves.toBe(false);
      expect(apiMocks.fetchChatSessionWorkbenchFile).not.toHaveBeenCalled();
      expect(apiMocks.fetchChatSessionWorkbenchFileDiff).not.toHaveBeenCalled();

      renamed.resolve({
        state: { ...workbenchState, activeFilePath: newPath },
        operation: "rename",
        path: oldPath,
        targetPath: newPath,
        changedFiles: [newPath],
        tree: {
          ...workbenchTree,
          changedFiles: [newPath],
          items: workbenchTree.items.map((item) => (item.path === oldPath ? { ...item, path: newPath } : item)),
        },
        output: workbenchOutput,
      });
      await expect(operation).resolves.toBe(true);
    });
    expect(apiMocks.fetchChatSessionWorkbenchFile).toHaveBeenCalledExactlyOnceWith("session-1", newPath);
    expect(apiMocks.fetchChatSessionWorkbenchFileDiff).toHaveBeenCalledExactlyOnceWith("session-1", newPath);
    expect(latest!.selectedWorkbenchFile?.path).toBe(newPath);
    expect(latest!.workbenchLoading).toBe(false);
  });

  it.each(["patch", "file", "all"] as const)(
    "refreshes uncertain %s writes once and keeps the recovery message",
    async (operation) => {
      act(() => {
        create(<Harness />);
      });
      await act(async () => {
        await flushAsyncEffects();
      });
      expect(latest!.workbenchDiff?.revision).toBe(workbenchDiff.revision);
      const message = "Refresh and inspect the files before retrying.";
      const failure = new ApiRequestError("API error 500: internal details", {
        kind: "http",
        method: "POST",
        path: "/workbench",
        status: 500,
        body: { error: message, code: "TOOL_EXEC_FAILED", details: { reason: "WORKBENCH_WRITE_UNCONFIRMED" } },
      });
      const [write, submit] = (
        {
          patch: [apiMocks.applyChatSessionWorkbenchPatch, () => latest!.applyWorkbenchPatch("diff --git")],
          file: [apiMocks.revertChatSessionWorkbenchFile, () => latest!.revertWorkbenchFile("src/index.ts")],
          all: [apiMocks.revertChatSessionWorkbenchChanges, () => latest!.revertWorkbenchAll()],
        } as const
      )[operation];
      write.mockRejectedValueOnce(failure);
      apiMocks.fetchChatSessionWorkbenchDiff
        .mockClear()
        .mockResolvedValueOnce({ ...workbenchDiff, revision: "d".repeat(64) });
      await act(async () => {
        await expect(submit()).resolves.toBe(false);
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(apiMocks.fetchChatSessionWorkbenchDiff).toHaveBeenCalledTimes(1);
      expect(latest!.workbenchDiff?.revision).toBe("d".repeat(64));
      expect(latest!.workbenchError).toBe(message);

      const backgroundRefresh = hookMocks.useRefreshSubscription.mock.calls.at(-1)![1] as () => Promise<void>;
      apiMocks.fetchChatSessionWorkbench.mockRejectedValueOnce(new Error("background unavailable"));
      await act(async () => {
        await backgroundRefresh();
      });
      expect(latest!.workbenchError).toBe(message);
      await act(async () => {
        await backgroundRefresh();
      });
      expect(latest!.workbenchDiff?.revision).toBe(workbenchDiff.revision);
      expect(latest!.workbenchError).toBe(message);
      await act(async () => {
        await latest!.refreshWorkbench();
      });
      expect(latest!.workbenchError).toBeNull();
      expect(write).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["recovered", "refresh failed", "revision conflict"])(
    "ignores a refresh that predates the rejected review (%s)",
    async (outcome) => {
      act(() => {
        create(<Harness />);
      });
      await act(async () => {
        await flushAsyncEffects();
      });
      const lateOutput = deferred<typeof workbenchOutput>();
      apiMocks.fetchChatSessionWorkbenchOutput.mockReturnValueOnce(lateOutput.promise);
      apiMocks.fetchChatSessionWorkbenchDiff.mockClear().mockResolvedValueOnce(workbenchDiff);
      let earlier!: Promise<void>;
      await act(async () => {
        earlier = latest!.refreshWorkbench();
        await flushAsyncEffects();
      });
      expect(apiMocks.fetchChatSessionWorkbenchDiff).toHaveBeenCalledTimes(1);

      const conflict = outcome === "revision conflict";
      const reason = conflict ? "WORKBENCH_REVERT_REVISION_CONFLICT" : "WORKBENCH_WRITE_UNCONFIRMED";
      const message = conflict
        ? "The worktree changed. Review the changes again."
        : "Inspect the files before retrying.";
      apiMocks.revertChatSessionWorkbenchChanges.mockRejectedValueOnce(
        new ApiRequestError(conflict ? message : "API error", {
          kind: "http",
          method: "POST",
          path: "/workbench/revert-all",
          status: conflict ? 409 : 500,
          body: { error: message, details: { reason } },
        }),
      );
      const recovered = outcome === "refresh failed" ? null : { ...workbenchDiff, revision: "e".repeat(64) };
      apiMocks.fetchChatSessionWorkbenchDiff.mockImplementationOnce(async () => {
        // The shared HTTP client otherwise joins an in-flight GET for the same path.
        if (!freshReadsActive()) return workbenchDiff;
        if (!recovered) throw new Error("read failed");
        return recovered;
      });
      await act(async () => {
        await expect(latest!.revertWorkbenchAll()).resolves.toBe(false);
      });
      await act(async () => {
        lateOutput.resolve(workbenchOutput);
        await earlier;
      });
      expect(freshReadsActive()).toBe(false);
      expect(latest!.workbenchDiff).toEqual(recovered);
      expect(latest!.workbenchError).toBe(message);
      expect(latest!.workbenchLoading).toBe(false);
      expect(apiMocks.fetchChatSessionWorkbenchDiff).toHaveBeenCalledTimes(2);
      expect(apiMocks.revertChatSessionWorkbenchChanges).toHaveBeenCalledTimes(1);
    },
  );

  it("refreshes a rejected file revision without retrying and keeps lock contention separate", async () => {
    act(() => {
      create(<Harness />);
    });
    await act(async () => {
      await flushAsyncEffects();
    });
    const conflict = (reason: string) =>
      new ApiRequestError("API error 409", {
        kind: "http",
        method: "POST",
        path: "/workbench/revert-file",
        status: 409,
        body: { error: "Review the current files.", details: { reason } },
      });
    apiMocks.fetchChatSessionWorkbenchDiff
      .mockClear()
      .mockResolvedValueOnce({ ...workbenchDiff, revision: "f".repeat(64) });
    apiMocks.revertChatSessionWorkbenchFile
      .mockRejectedValueOnce(conflict("WORKBENCH_WRITE_LOCK_BUSY"))
      .mockRejectedValueOnce(conflict("WORKBENCH_REVERT_REVISION_CONFLICT"));
    await act(async () => {
      await expect(latest!.revertWorkbenchFile("src/index.ts")).resolves.toBe(false);
    });
    expect(latest!.workbenchDiff).toEqual(workbenchDiff);
    expect(apiMocks.fetchChatSessionWorkbenchDiff).not.toHaveBeenCalled();
    await act(async () => {
      await expect(latest!.revertWorkbenchFile("src/index.ts")).resolves.toBe(false);
    });
    expect(latest!.workbenchDiff?.revision).toBe("f".repeat(64));
    expect(apiMocks.fetchChatSessionWorkbenchDiff).toHaveBeenCalledTimes(1);
    expect(apiMocks.revertChatSessionWorkbenchFile).toHaveBeenCalledTimes(2);
  });

  it("drops the obsolete revision even if the recovery refresh fails", async () => {
    act(() => {
      create(<Harness />);
    });
    await act(async () => {
      await flushAsyncEffects();
    });
    const message = "Inspect the worktree before retrying.";
    apiMocks.revertChatSessionWorkbenchChanges.mockRejectedValueOnce(
      new ApiRequestError("API error 500", {
        kind: "http",
        method: "POST",
        path: "/workbench/revert-all",
        status: 500,
        body: { error: message, details: { reason: "WORKBENCH_WRITE_UNCONFIRMED" } },
      }),
    );
    apiMocks.fetchChatSessionWorkbenchDiff.mockRejectedValueOnce(new Error("read unavailable"));
    await act(async () => {
      await expect(latest!.revertWorkbenchAll()).resolves.toBe(false);
    });
    expect(latest!.workbenchDiff).toBeNull();
    expect(latest!.workbenchError).toBe(message);
    await expect(latest!.revertWorkbenchAll()).resolves.toBe(false);
    expect(apiMocks.revertChatSessionWorkbenchChanges).toHaveBeenCalledTimes(1);
  });

  it("runs worktree, validation, patch, export, and revert operations through the session workbench", async () => {
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });

    await act(async () => {
      await latest!.createWorkbenchWorktree("main");
      await flushAsyncEffects();
    });
    expect(apiMocks.createChatSessionWorkbenchWorktree).toHaveBeenCalledWith("session-1", { baseRef: "main" });

    await act(async () => {
      await expect(latest!.runWorkbenchValidationCommand({ command: "pnpm", args: ["test"] })).resolves.toBe(true);
      await expect(latest!.applyWorkbenchPatch("diff --git")).resolves.toBe(true);
      await expect(latest!.exportWorkbenchPatch()).resolves.toEqual({
        state: workbenchState,
        patch: "diff --git exported",
      });
      await expect(
        latest!.runWorkbenchFileOperation({
          operation: "create_file",
          path: "src/new.ts",
          expectedRevision: "a".repeat(64),
        }),
      ).resolves.toBe(true);
      await flushAsyncEffects();
    });
    // The operator confirms against the newly displayed file after the creation renders.
    await act(async () => {
      await expect(latest!.revertWorkbenchFile()).resolves.toBe(true);
      await expect(latest!.revertWorkbenchFile("README.md")).resolves.toBe(true);
      await expect(latest!.revertWorkbenchAll()).resolves.toBe(true);
      await flushAsyncEffects();
    });

    expect(apiMocks.runChatSessionWorkbenchCommand).toHaveBeenCalledWith("session-1", {
      command: "pnpm",
      args: ["test"],
    });
    expect(apiMocks.applyChatSessionWorkbenchPatch).toHaveBeenCalledWith("session-1", { patch: "diff --git" });
    expect(apiMocks.exportChatSessionWorkbenchPatch).toHaveBeenCalledWith("session-1");
    expect(apiMocks.runChatSessionWorkbenchFileOperation).toHaveBeenCalledWith("session-1", {
      expectedRevision: "a".repeat(64),
      operation: "create_file",
      path: "src/new.ts",
    });
    expect(apiMocks.revertChatSessionWorkbenchFile).toHaveBeenCalledWith("session-1", {
      path: "src/new.ts",
      expectedRevision: workbenchDiff.revision,
      expectedFileRevision: workbenchFile.revision,
    });
    expect(apiMocks.revertChatSessionWorkbenchFile).toHaveBeenCalledWith("session-1", {
      path: "README.md",
      expectedRevision: workbenchDiff.revision,
    });
    expect(apiMocks.revertChatSessionWorkbenchChanges).toHaveBeenCalledWith("session-1", {
      expectedRevision: workbenchDiff.revision,
    });
  });

  it("resets when disabled and returns guard values without a session", async () => {
    await act(async () => {
      create(<Harness enabled={false} sessionId={null} />);
      await flushAsyncEffects();
    });

    expect(latest!.workbenchState).toBeNull();
    expect(apiMocks.fetchChatSessionWorkbench).not.toHaveBeenCalled();
    await expect(latest!.refreshWorkbench()).resolves.toBeUndefined();
    await expect(latest!.createWorkbenchWorktree("main")).resolves.toBeUndefined();
    await expect(latest!.openWorkbenchFile("src/index.ts")).resolves.toBe(false);
    await expect(latest!.saveWorkbenchFile()).resolves.toBe(false);
    await expect(latest!.runWorkbenchValidationCommand({ command: "pnpm" })).resolves.toBe(false);
    await expect(latest!.applyWorkbenchPatch("diff --git")).resolves.toBe(false);
    await expect(latest!.applyWorkbenchPatch("   ")).resolves.toBe(false);
    await expect(latest!.exportWorkbenchPatch()).resolves.toBeNull();
    await expect(latest!.revertWorkbenchFile()).resolves.toBe(false);
    await expect(latest!.revertWorkbenchAll()).resolves.toBe(false);
  });

  it("surfaces refresh and action errors only for the active session", async () => {
    apiMocks.fetchChatSessionWorkbench.mockRejectedValueOnce(new Error("refresh failed"));
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    expect(latest!.workbenchError).toBe("refresh failed");

    apiMocks.fetchChatSessionWorkbench.mockResolvedValue({ state: workbenchState });
    await act(async () => {
      await latest!.refreshWorkbench();
      await flushAsyncEffects();
    });
    apiMocks.fetchChatSessionWorkbenchFile.mockRejectedValueOnce(new Error("file failed"));
    await act(async () => {
      await expect(latest!.openWorkbenchFile("missing.ts")).resolves.toBe(false);
    });
    expect(latest!.workbenchError).toBe("file failed");

    apiMocks.fetchChatSessionWorkbenchFile.mockResolvedValueOnce({
      ...workbenchFile,
      path: "README.md",
      content: "# Readme",
    });
    apiMocks.fetchChatSessionWorkbenchFileDiff.mockResolvedValueOnce({
      ...workbenchFileDiff,
      path: "README.md",
      patch: "@@ readme",
    });
    await act(async () => {
      await expect(latest!.openWorkbenchFile("README.md")).resolves.toBe(true);
      await flushAsyncEffects();
    });
    expect(latest!.workbenchError).toBeNull();

    act(() => {
      latest!.discardWorkbenchDraft();
    });
    expect(latest!.workbenchError).toBeNull();
  });

  it("handles invalid storage, non-ready worktrees, missing candidates, and candidate fallback", async () => {
    storage.set("goatcitadel.chat.workbench.ui.session-1", "{not-json");
    apiMocks.fetchChatSessionWorkbench.mockResolvedValueOnce({
      state: { ...workbenchState, worktreeStatus: "allocating" },
    });
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    expect(latest!.workbenchTree).toBeNull();
    expect(latest!.selectedWorkbenchFile).toBeNull();
    expect(latest!.workbenchDraftContent).toBe("");
    await act(async () => {
      for (const renderer of renderers.splice(0)) renderer.unmount();
    });

    apiMocks.fetchChatSessionWorkbench.mockResolvedValue({ state: workbenchState });
    apiMocks.fetchChatSessionWorkbenchTree.mockResolvedValueOnce({
      state: workbenchState,
      changedFiles: [],
      items: [{ path: "src", kind: "directory" }],
    });
    apiMocks.fetchChatSessionWorkbenchOutput.mockResolvedValueOnce({
      state: { ...workbenchState, activeFilePath: "" },
      output: "",
    });
    await act(async () => {
      create(<Harness sessionId="session-no-file" />);
      await flushAsyncEffects();
    });
    expect(latest!.selectedWorkbenchFile).toBeNull();
    await act(async () => {
      for (const renderer of renderers.splice(0)) renderer.unmount();
    });

    apiMocks.fetchChatSessionWorkbenchTree.mockResolvedValueOnce({
      state: workbenchState,
      changedFiles: ["bad.ts", "src/index.ts"],
      items: [
        { path: "bad.ts", kind: "file" },
        { path: "src/index.ts", kind: "file" },
      ],
    });
    apiMocks.fetchChatSessionWorkbenchOutput.mockResolvedValueOnce({
      ...workbenchOutput,
      state: { ...workbenchState, activeFilePath: "bad.ts" },
    });
    apiMocks.fetchChatSessionWorkbenchFile.mockRejectedValueOnce(new Error("bad candidate"));
    apiMocks.fetchChatSessionWorkbenchFile.mockResolvedValueOnce({
      ...workbenchFile,
      state: { ...workbenchState, sessionId: "session-fallback" },
    });
    await act(async () => {
      create(<Harness sessionId="session-fallback" />);
      await flushAsyncEffects(16);
    });
    expect(apiMocks.fetchChatSessionWorkbenchFile).toHaveBeenCalledWith("session-fallback", "bad.ts");
    expect(apiMocks.fetchChatSessionWorkbenchFile).toHaveBeenCalledWith("session-fallback", "src/index.ts");
    expect(latest!.workbenchError).toBeNull();
    expect(latest!.selectedWorkbenchFile?.path).toBe("src/index.ts");
  });

  it("normalizes sparse persisted UI state without selecting a blank file path", async () => {
    storage.set(
      "goatcitadel.chat.workbench.ui.session-1",
      JSON.stringify({ expandedPaths: "not-an-array", selectedFilePath: "   " }),
    );
    apiMocks.fetchChatSessionWorkbenchTree.mockResolvedValueOnce({
      state: { ...workbenchState, activeFilePath: "" },
      changedFiles: [],
      items: [{ path: "README.md", kind: "file" }],
    });
    apiMocks.fetchChatSessionWorkbenchOutput.mockResolvedValueOnce({
      state: { ...workbenchState, activeFilePath: "" },
      output: "",
    });

    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });

    expect(latest!.workbenchExpandedPaths).toEqual([]);
    expect(latest!.selectedWorkbenchFile?.path).toBe("README.md");
  });

  it("rejects file evidence from a different session or path", async () => {
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    for (const response of [
      { ...workbenchFile, path: "other.ts" },
      { ...workbenchFile, state: { ...workbenchState, sessionId: "other-session" } },
    ]) {
      apiMocks.fetchChatSessionWorkbenchFile.mockResolvedValueOnce(response);
      await act(async () => {
        await expect(latest!.openWorkbenchFile("src/index.ts")).resolves.toBe(false);
      });
      expect(latest!.workbenchError).toContain("does not match");
      expect(latest!.selectedWorkbenchFile).toEqual(workbenchFile);
    }
    expect(apiMocks.saveChatSessionWorkbenchFile).not.toHaveBeenCalled();
  });

  it("clears file state and reports the last candidate error when all file candidates fail", async () => {
    apiMocks.fetchChatSessionWorkbenchTree.mockResolvedValueOnce({
      state: workbenchState,
      changedFiles: ["bad.ts", "worse.ts"],
      items: [
        { path: "bad.ts", kind: "file" },
        { path: "worse.ts", kind: "file" },
      ],
    });
    apiMocks.fetchChatSessionWorkbenchOutput.mockResolvedValueOnce({
      state: { ...workbenchState, activeFilePath: "bad.ts" },
      output: "",
    });
    apiMocks.fetchChatSessionWorkbenchFile.mockRejectedValueOnce(new Error("bad candidate"));
    apiMocks.fetchChatSessionWorkbenchFile.mockRejectedValueOnce(new Error("worse candidate"));

    await act(async () => {
      create(<Harness sessionId="session-all-candidates-fail" />);
      await flushAsyncEffects(8);
    });

    expect(latest!.selectedWorkbenchFile).toBeNull();
    expect(latest!.selectedWorkbenchFileDiff).toBeNull();
    expect(latest!.workbenchDraftContent).toBe("");
    expect(latest!.workbenchError).toBe("worse candidate");
  });

  it("surfaces action failures and works without a browser storage object", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: undefined,
    });
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    expect(latest!.workbenchExpandedPaths).toEqual(["src"]);

    apiMocks.saveChatSessionWorkbenchFile.mockRejectedValueOnce(new Error("save failed"));
    await act(async () => {
      latest!.setWorkbenchDraftContent("changed again");
      await expect(latest!.saveWorkbenchFile()).resolves.toBe(false);
    });
    expect(latest!.workbenchError).toBe("save failed");

    apiMocks.createChatSessionWorkbenchWorktree.mockRejectedValueOnce(new Error("create failed"));
    await act(async () => {
      await latest!.createWorkbenchWorktree("feature");
    });
    expect(latest!.workbenchError).toBe("create failed");

    apiMocks.runChatSessionWorkbenchCommand.mockRejectedValueOnce(new Error("command failed"));
    apiMocks.applyChatSessionWorkbenchPatch.mockRejectedValueOnce(new Error("patch failed"));
    apiMocks.exportChatSessionWorkbenchPatch.mockRejectedValueOnce(new Error("export failed"));
    apiMocks.revertChatSessionWorkbenchFile.mockRejectedValueOnce(new Error("revert file failed"));
    apiMocks.revertChatSessionWorkbenchChanges.mockRejectedValueOnce(new Error("revert all failed"));
    await act(async () => {
      await expect(latest!.runWorkbenchValidationCommand({ command: "pnpm test" })).resolves.toBe(false);
      await expect(latest!.applyWorkbenchPatch("diff --git")).resolves.toBe(false);
      await expect(latest!.exportWorkbenchPatch()).resolves.toBeNull();
      await expect(latest!.revertWorkbenchFile("src/index.ts")).resolves.toBe(false);
      await expect(latest!.revertWorkbenchAll()).resolves.toBe(false);
    });
    expect(latest!.workbenchError).toBe("revert all failed");
  });

  it("persists sorted UI state, executes refresh subscriptions, and handles beforeunload events", async () => {
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });

    act(() => {
      latest!.setWorkbenchExpandedPaths([" z ", "a", "z"]);
      latest!.setWorkbenchDraftContent("dirty");
    });
    expect(JSON.parse(storage.get("goatcitadel.chat.workbench.ui.session-1") ?? "{}")).toEqual(
      expect.objectContaining({ expandedPaths: ["a", "z"] }),
    );
    const beforeUnloadHandler = addEventListener.mock.calls.find((call) => call[0] === "beforeunload")?.[1] as
      | ((event: BeforeUnloadEvent) => void)
      | undefined;
    const event = { preventDefault: vi.fn(), returnValue: "keep" } as unknown as BeforeUnloadEvent;
    beforeUnloadHandler?.(event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.returnValue).toBe("");

    const refreshCallback = hookMocks.useRefreshSubscription.mock.calls.at(-1)?.[1] as
      | (() => Promise<void>)
      | undefined;
    await act(async () => {
      await refreshCallback?.();
      await flushAsyncEffects();
    });
    expect(apiMocks.fetchChatSessionWorkbench).toHaveBeenCalled();
  });

  it("keeps stale async completions from mutating a newer session", async () => {
    let resolveInitialWorkbench!: (value: unknown) => void;
    apiMocks.fetchChatSessionWorkbench.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInitialWorkbench = resolve;
      }),
    );
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Harness sessionId="session-stale-a" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(<Harness sessionId="session-stale-b" />);
      resolveInitialWorkbench({ state: workbenchState });
      await flushAsyncEffects(8);
    });
    expect(latest!.workbenchState?.sessionId).toBe("session-stale-b");

    let resolveTree!: (value: unknown) => void;
    apiMocks.fetchChatSessionWorkbench.mockResolvedValueOnce({ state: workbenchState });
    apiMocks.fetchChatSessionWorkbenchTree.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveTree = resolve;
      }),
    );
    await act(async () => {
      renderer.update(<Harness sessionId="session-stale-tree-a" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(<Harness sessionId="session-stale-tree-b" />);
      resolveTree(workbenchTree);
      await flushAsyncEffects(8);
    });
    expect(latest!.workbenchError).toBeNull();

    let resolveFile!: (value: unknown) => void;
    apiMocks.fetchChatSessionWorkbenchFile.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFile = resolve;
      }),
    );
    let openPromise!: Promise<boolean>;
    await act(async () => {
      openPromise = latest!.openWorkbenchFile("src/index.ts");
      renderer.update(<Harness sessionId="session-file-stale" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      resolveFile(workbenchFile);
      await expect(openPromise).resolves.toBe(false);
      await flushAsyncEffects(8);
    });

    let resolveRefreshWorkbench!: (value: unknown) => void;
    apiMocks.fetchChatSessionWorkbench.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefreshWorkbench = resolve;
      }),
    );
    let refreshPromise!: Promise<void>;
    await act(async () => {
      refreshPromise = latest!.refreshWorkbench();
      renderer.update(<Harness sessionId="session-refresh-stale" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      resolveRefreshWorkbench({ state: workbenchState });
      await refreshPromise;
      await flushAsyncEffects(8);
    });

    let resolveRefreshTree!: (value: unknown) => void;
    apiMocks.fetchChatSessionWorkbench.mockResolvedValueOnce({ state: workbenchState });
    apiMocks.fetchChatSessionWorkbenchTree.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefreshTree = resolve;
      }),
    );
    let treeRefreshPromise!: Promise<void>;
    await act(async () => {
      treeRefreshPromise = latest!.refreshWorkbench();
      renderer.update(<Harness sessionId="session-refresh-tree-stale" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      resolveRefreshTree(workbenchTree);
      await treeRefreshPromise;
      await flushAsyncEffects(8);
    });
  });

  it("ignores stale mutating action completions after the active session changes", async () => {
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Harness sessionId="session-action-a" />);
      await flushAsyncEffects();
    });

    act(() => {
      latest!.setWorkbenchDraftContent("changed");
    });

    const save = deferred<typeof workbenchFile>();
    apiMocks.saveChatSessionWorkbenchFile.mockReturnValueOnce(save.promise);
    let saveResult!: Promise<boolean>;
    await act(async () => {
      saveResult = latest!.saveWorkbenchFile();
      renderer.update(<Harness sessionId="session-action-b" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      save.resolve({ ...workbenchFile, content: "changed" });
      await expect(saveResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });

    const createWorktree = deferred<{ state: typeof workbenchState }>();
    apiMocks.createChatSessionWorkbenchWorktree.mockReturnValueOnce(createWorktree.promise);
    let createResult!: Promise<void>;
    await act(async () => {
      createResult = latest!.createWorkbenchWorktree("main");
      renderer.update(<Harness sessionId="session-action-c" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      createWorktree.resolve({ state: workbenchState });
      await createResult;
      await flushAsyncEffects(8);
    });

    const run = deferred<{ state: typeof workbenchState; output: typeof workbenchOutput }>();
    apiMocks.runChatSessionWorkbenchCommand.mockReturnValueOnce(run.promise);
    let runResult!: Promise<boolean>;
    await act(async () => {
      runResult = latest!.runWorkbenchValidationCommand({ command: "pnpm" });
      renderer.update(<Harness sessionId="session-action-d" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      run.resolve({ state: workbenchState, output: workbenchOutput });
      await expect(runResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });

    const patch = deferred<{ state: typeof workbenchState; output: typeof workbenchOutput; applied: boolean }>();
    apiMocks.applyChatSessionWorkbenchPatch.mockReturnValueOnce(patch.promise);
    let patchResult!: Promise<boolean>;
    await act(async () => {
      patchResult = latest!.applyWorkbenchPatch("diff --git");
      renderer.update(<Harness sessionId="session-action-e" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      patch.resolve({ state: workbenchState, output: workbenchOutput, applied: true });
      await expect(patchResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });

    const exported = deferred<{ state: typeof workbenchState; patch: string }>();
    apiMocks.exportChatSessionWorkbenchPatch.mockReturnValueOnce(exported.promise);
    let exportResult!: Promise<{ state: typeof workbenchState; patch: string } | null>;
    await act(async () => {
      exportResult = latest!.exportWorkbenchPatch();
      renderer.update(<Harness sessionId="session-action-f" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      exported.resolve({ state: workbenchState, patch: "diff --git" });
      await expect(exportResult).resolves.toBeNull();
      await flushAsyncEffects(8);
    });

    const revertFile = deferred<{ state: typeof workbenchState; output: typeof workbenchOutput }>();
    apiMocks.revertChatSessionWorkbenchFile.mockReturnValueOnce(revertFile.promise);
    let revertFileResult!: Promise<boolean>;
    await act(async () => {
      revertFileResult = latest!.revertWorkbenchFile("src/index.ts");
      renderer.update(<Harness sessionId="session-action-g" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      revertFile.resolve({ state: workbenchState, output: workbenchOutput });
      await expect(revertFileResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });

    const revertAll = deferred<{ state: typeof workbenchState; output: typeof workbenchOutput }>();
    apiMocks.revertChatSessionWorkbenchChanges.mockReturnValueOnce(revertAll.promise);
    let revertAllResult!: Promise<boolean>;
    await act(async () => {
      revertAllResult = latest!.revertWorkbenchAll();
      renderer.update(<Harness sessionId="session-action-h" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      revertAll.resolve({ state: workbenchState, output: workbenchOutput });
      await expect(revertAllResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });
  });

  it("ignores mutating action refresh completions after the active session changes", async () => {
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Harness sessionId="session-refresh-action-a" />);
      await flushAsyncEffects();
    });

    act(() => {
      latest!.setWorkbenchDraftContent("changed");
    });

    const saveTree = deferred<typeof workbenchTree>();
    apiMocks.fetchChatSessionWorkbenchTree.mockReturnValueOnce(saveTree.promise);
    let saveResult!: Promise<boolean>;
    await act(async () => {
      saveResult = latest!.saveWorkbenchFile();
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(<Harness sessionId="session-refresh-action-b" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      saveTree.resolve(workbenchTree);
      await expect(saveResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });

    const runRefresh = deferred<{ state: typeof workbenchState }>();
    apiMocks.fetchChatSessionWorkbench.mockReturnValueOnce(runRefresh.promise);
    let runResult!: Promise<boolean>;
    await act(async () => {
      runResult = latest!.runWorkbenchValidationCommand({ command: "pnpm" });
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(<Harness sessionId="session-refresh-action-c" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      runRefresh.resolve({ state: workbenchState });
      await expect(runResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });

    const patchRefresh = deferred<{ state: typeof workbenchState }>();
    apiMocks.fetchChatSessionWorkbench.mockReturnValueOnce(patchRefresh.promise);
    let patchResult!: Promise<boolean>;
    await act(async () => {
      patchResult = latest!.applyWorkbenchPatch("diff --git");
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(<Harness sessionId="session-refresh-action-d" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      patchRefresh.resolve({ state: workbenchState });
      await expect(patchResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });

    const revertFileRefresh = deferred<{ state: typeof workbenchState }>();
    apiMocks.fetchChatSessionWorkbench.mockReturnValueOnce(revertFileRefresh.promise);
    let revertFileResult!: Promise<boolean>;
    await act(async () => {
      revertFileResult = latest!.revertWorkbenchFile("src/index.ts");
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(<Harness sessionId="session-refresh-action-e" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      revertFileRefresh.resolve({ state: workbenchState });
      await expect(revertFileResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });

    const revertAllRefresh = deferred<{ state: typeof workbenchState }>();
    apiMocks.fetchChatSessionWorkbench.mockReturnValueOnce(revertAllRefresh.promise);
    let revertAllResult!: Promise<boolean>;
    await act(async () => {
      revertAllResult = latest!.revertWorkbenchAll();
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(<Harness sessionId="session-refresh-action-f" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      revertAllRefresh.resolve({ state: workbenchState });
      await expect(revertAllResult).resolves.toBe(false);
      await flushAsyncEffects(8);
    });
    await act(async () => {
      renderer.unmount();
      await flushAsyncEffects();
    });
  });

  it("covers guard writes and missing-session expansion helpers", async () => {
    await act(async () => {
      create(<Harness sessionId={null} enabled={false} />);
      await flushAsyncEffects();
    });
    storage.clear();
    const existingStorageSize = storage.size;
    act(() => {
      latest!.setWorkbenchExpandedPaths(["src"]);
    });
    expect(storage.size).toBe(existingStorageSize);
  });
  it("retains drafts and their base content across refresh, session changes and reopening", async () => {
    let renderer: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => latest!.setWorkbenchDraftContent("my draft"));
    apiMocks.fetchChatSessionWorkbenchFile.mockResolvedValue({ ...workbenchFile, content: "remote change" });
    await act(async () => latest!.refreshWorkbench());
    expect(latest!.workbenchDraftContent).toBe("my draft");
    expect(latest!.workbenchHasRemoteChanges).toBe(true);
    await act(async () => renderer.update(<Harness sessionId="session-2" />));
    await act(async () => renderer.update(<Harness />));
    await act(async () => {
      await flushAsyncEffects();
    });
    expect(latest!.workbenchDraftContent).toBe("my draft");
    await act(async () => {
      expect(await latest!.saveWorkbenchFile()).toBe(false);
    });
    expect(apiMocks.saveChatSessionWorkbenchFile).not.toHaveBeenCalled();
    await act(async () => latest!.rebaseWorkbenchDraft());
    expect(latest!.workbenchHasRemoteChanges).toBe(false);
    expect(latest!.workbenchDraftContent).toBe("my draft");
  });
  it("keeps a new session's save guard when the previous session's save finishes", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    const previous = deferred<typeof workbenchFile>();
    const current = deferred<typeof workbenchFile>();
    apiMocks.saveChatSessionWorkbenchFile.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    let previousSave!: Promise<boolean>;
    await act(async () => {
      latest!.setWorkbenchDraftContent("previous draft");
      previousSave = latest!.saveWorkbenchFile();
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(<Harness sessionId="session-2" />);
      await flushAsyncEffects();
    });
    let currentSave!: Promise<boolean>;
    await act(async () => {
      latest!.setWorkbenchDraftContent("current draft");
      currentSave = latest!.saveWorkbenchFile();
      await flushAsyncEffects();
    });
    expect(apiMocks.saveChatSessionWorkbenchFile).toHaveBeenCalledTimes(2);
    await act(async () => {
      previous.resolve({ ...workbenchFile, content: "previous draft" });
      await expect(previousSave).resolves.toBe(true);
      await expect(latest!.saveWorkbenchFile()).resolves.toBe(false);
      expect(apiMocks.saveChatSessionWorkbenchFile).toHaveBeenCalledTimes(2);
      current.resolve({ ...workbenchFile, content: "current draft" });
      await currentSave;
    });
  });

  it("preserves newer input and does not call a confirmed file save a failure when evidence refresh fails", async () => {
    const pending = deferred<typeof workbenchFile>();
    let saving: Promise<boolean>;
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => latest!.setWorkbenchDraftContent("submitted"));
    apiMocks.saveChatSessionWorkbenchFile.mockReturnValueOnce(pending.promise);
    await act(async () => {
      saving = latest!.saveWorkbenchFile();
      await flushAsyncEffects();
    });
    await act(async () => latest!.setWorkbenchDraftContent("newer input"));
    apiMocks.fetchChatSessionWorkbenchTree.mockRejectedValueOnce(new Error("Evidence unavailable"));
    await act(async () => {
      pending.resolve({ ...workbenchFile, content: "submitted" });
      expect(await saving!).toBe(false);
    });
    expect(latest!.workbenchDraftContent).toBe("newer input");
    expect(latest!.hasDirtyWorkbenchDraft).toBe(true);
    expect(latest!.workbenchError).toContain("File saved.");
    expect(apiMocks.saveChatSessionWorkbenchFile).toHaveBeenCalledTimes(1);
  });
  it("reopens a retained draft even when its file is unavailable", async () => {
    let renderer: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => latest!.setWorkbenchDraftContent("keep this"));
    await act(async () => renderer.unmount());
    apiMocks.fetchChatSessionWorkbenchFile.mockRejectedValue(new Error("Missing file"));
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    expect(latest!.workbenchDraftPaths).toContain(workbenchFile.path);
    await act(async () => latest!.openWorkbenchFile(workbenchFile.path));
    expect(latest!.workbenchDraftContent).toBe("keep this");
    expect(latest!.workbenchError).toContain("Current file unavailable");
    await act(async () => {
      expect(await latest!.saveWorkbenchFile()).toBe(false);
    });
    expect(apiMocks.saveChatSessionWorkbenchFile).not.toHaveBeenCalled();
  });

  it("retains the draft on a Gateway conflict after preflight and saves only the explicitly reviewed revision", async () => {
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => latest!.setWorkbenchDraftContent("operator draft"));
    const winner = { ...workbenchFile, revision: "b".repeat(64), content: "concurrent writer" };
    apiMocks.saveChatSessionWorkbenchFile.mockImplementationOnce(async () => {
      apiMocks.fetchChatSessionWorkbenchFile.mockResolvedValue(winner);
      throw Object.assign(new Error('API error 409: {"error":"conflict"}'), { status: 409 });
    });
    await act(async () => {
      expect(await latest!.saveWorkbenchFile()).toBe(false);
    });
    expect(apiMocks.saveChatSessionWorkbenchFile).toHaveBeenLastCalledWith("session-1", {
      path: workbenchFile.path,
      content: "operator draft",
      expectedRevision: workbenchFile.revision,
    });
    expect(latest!.workbenchDraftContent).toBe("operator draft");
    expect(latest!.workbenchHasRemoteChanges).toBe(true);
    expect(latest!.workbenchError).not.toContain("API error");
    await act(async () => {
      expect(await latest!.saveWorkbenchFile()).toBe(false);
    });
    expect(apiMocks.saveChatSessionWorkbenchFile).toHaveBeenCalledTimes(1);
    await act(async () => latest!.rebaseWorkbenchDraft());
    apiMocks.saveChatSessionWorkbenchFile.mockResolvedValueOnce({
      ...winner,
      revision: "c".repeat(64),
      content: "operator draft",
    });
    await act(async () => {
      expect(await latest!.saveWorkbenchFile()).toBe(true);
    });
    expect(apiMocks.saveChatSessionWorkbenchFile).toHaveBeenLastCalledWith("session-1", {
      path: workbenchFile.path,
      content: "operator draft",
      expectedRevision: winner.revision,
    });
    expect(latest!.hasDirtyWorkbenchDraft).toBe(false);
  });

  it("detects a new file identity even when its contents match the draft's original version", async () => {
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => latest!.setWorkbenchDraftContent("local draft"));
    apiMocks.fetchChatSessionWorkbenchFile.mockResolvedValue({ ...workbenchFile, revision: "b".repeat(64) });
    await act(async () => {
      expect(await latest!.saveWorkbenchFile()).toBe(false);
    });
    expect(latest!.workbenchHasRemoteChanges).toBe(true);
    expect(latest!.workbenchDraftContent).toBe("local draft");
    expect(apiMocks.saveChatSessionWorkbenchFile).not.toHaveBeenCalled();
  });

  it("isolates retained workbench input by server caller and restores only the original caller draft", async () => {
    setGatewayCallerScope("actor-a");
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => latest!.setWorkbenchDraftContent("actor A draft"));
    await act(async () => renderer.unmount());
    setGatewayCallerScope("actor-b");
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    expect(latest!.workbenchDraftContent).not.toBe("actor A draft");
    expect(latest!.hasDirtyWorkbenchDraft).toBe(false);
    await act(async () => renderer.unmount());
    setGatewayCallerScope("actor-a");
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    expect(latest!.workbenchDraftContent).toBe("actor A draft");
    await act(async () => renderer.unmount());
    setGatewayCallerScope("");
  });
});
