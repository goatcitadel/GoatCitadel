import { afterEach, describe, expect, it, vi } from "vitest";
import { createThreadedWorkflowPanel } from "./create-threaded-workflow-panel";

function exportPanel(patch: string, changedFiles: string[], revision: string | null = "a".repeat(64)) {
  const notice = vi.fn();
  const click = vi.fn();
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("window", { URL: { createObjectURL: () => "blob:test", revokeObjectURL } });
  vi.stubGlobal("document", {
    createElement: () => ({ click, remove: vi.fn() }),
    body: { appendChild: vi.fn() },
  });
  const panel = createThreadedWorkflowPanel({
    selectedSession: { sessionId: "session-1" },
    isChatSurface: true,
    pushLocalNotice: notice,
    workbenchController: {
      workbenchDiff: { revision: "a".repeat(64) },
      exportWorkbenchPatch: async () => ({
        generatedAt: "2026-01-01",
        patch,
        changedFiles,
        revision: revision ?? undefined,
      }),
    },
  } as unknown as Parameters<typeof createThreadedWorkflowPanel>[0]);
  if (panel?.kind !== "code") throw new Error("Expected a Workbench panel");
  return { start: panel.props.onExportPatch!, notice, click, revokeObjectURL };
}

describe("Workbench patch downloads", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["", "diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new\n"])(
    "refuses a partial export from an older Gateway",
    async (patch) => {
      const { start, notice, click } = exportPanel(patch, ["a", "b", "c"]);
      await start();
      expect(click).not.toHaveBeenCalled();
      expect(notice).toHaveBeenCalledWith(expect.stringMatching(/every changed file/), "warning");
    },
  );

  it.each([null, "b".repeat(64)])("blocks an unverified or stale one-file export (%s)", async (revision) => {
    const { start, notice, click } = exportPanel("diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new\n", ["a"], revision);
    await start();
    expect(click).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(expect.stringMatching(/reviewed changes/), "warning");
  });

  it("reports just the download it started and releases the blob", async () => {
    const { start, notice, click, revokeObjectURL } = exportPanel("diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new\n", [
      "a",
    ]);
    await start();
    expect(click).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith("Started patch download for 1 changed file.", "success");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:test");
  });
});
