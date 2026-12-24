// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  MissionThreadedContextDockProps,
  MissionThreadedRenderSurfaceInput,
} from "@goatcitadel/threaded-surface-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The unchanged evidence/editor owner is covered here; code readiness has a separate held-loader proof.
import { ChatInspector } from "./ChatInspectorBody";
// Catalog labels read the query cache; these tests exercise the controls, so the model id stands in for its name.
vi.mock("../../data/use-model-label", () => ({
  useModelLabel: (_providerId?: string, modelId?: string) => modelId ?? "Unknown model",
  useProviderLabelLookup: () => () => undefined,
  useProviderAuthMode: () => undefined,
}));
vi.mock("./ChatContextUsage", () => ({ ChatContextFullNotice: () => null, ChatContextUsagePanel: () => null }));
vi.mock("./use-chat-model-labels", () => ({ useChatModelLabels: () => (modelId: string) => modelId }));
// The feature switches read Settings through the query cache, which these tests do not provide; not yet read stands in.
vi.mock("../settings/feature-switches", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings/feature-switches")>()),
  useFeatureSwitchOn: () => undefined,
}));

const { documentsPanel } = vi.hoisted(() => ({ documentsPanel: vi.fn() }));
vi.mock("../../../features/threaded-surface/ThreadedDocumentsPanel", () => ({
  ThreadedDocumentsPanel: ({ props }: { props: MissionThreadedContextDockProps }) => {
    documentsPanel(props);
    return <p>Shared documents editor</p>;
  },
}));

vi.mock("./SessionControlManager", () => ({
  SessionControlManager: ({ sessionId }: { sessionId: string }) => <p>Session control for {sessionId}</p>,
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  documentsPanel.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function fixture(): MissionThreadedRenderSurfaceInput {
  return {
    sessionRail: { selectedSessionId: "session-1" },
    activeSessionSurfaceProps: {
      selectedSessionId: "session-1",
      selectedTurnId: "turn-1",
      thread: {
        turns: [
          {
            turnId: "turn-1",
            branch: { isSelectedPath: true },
            trace: {
              sessionId: "session-1",
              turnId: "turn-1",
              status: "completed",
              model: "example-model",
              completion: { latencyMs: 2100, usage: { costUsd: 0.0123, costSource: "provider_reported" } },
            },
            toolRuns: [{ toolRunId: "tool-1", toolName: "search", status: "executed" }],
            citations: [
              { citationId: "source-1", title: "Evidence", url: "https://example.com/evidence", sourceType: "web" },
            ],
          },
        ],
      },
      selectedContextTurnIds: [],
      onReviewRunDetails: vi.fn(),
      onOpenRunDetails: vi.fn(),
    },
    contextDockProps: {
      selectedSessionId: "session-1",
      selectedSession: { sessionId: "session-1", workspaceId: "workspace-1", title: "Selected conversation" },
      documents: { includedRefs: [] },
      prefs: { memoryMode: "auto" },
    },
  } as unknown as MissionThreadedRenderSurfaceInput;
}

describe("conversation inspector", () => {
  it("shows captured turn evidence, safe sources, and the shared document editor", async () => {
    const input = fixture();
    await act(async () => root.render(<ChatInspector input={input} />));
    await act(async () =>
      (container.querySelector('[role="tab"][aria-controls="cockpit-inspector-turn"]') as HTMLButtonElement).click(),
    );
    expect(container.textContent).toContain("example-model");
    expect(container.textContent).toContain("$0.01");
    const panel = container.querySelector('[role="tabpanel"]')!;
    expect(panel.getAttribute("aria-labelledby")).toBe("cockpit-inspector-tab-turn");
    expect(panel.hasAttribute("aria-label")).toBe(false);
    await act(async () =>
      (container.querySelector('[role="tab"][aria-controls="cockpit-inspector-sources"]') as HTMLButtonElement).click(),
    );
    expect(container.querySelector('a[href="https://example.com/evidence"]')?.textContent).toBe("Evidence");
    await act(async () =>
      (container.querySelector('[role="tab"][aria-controls="cockpit-inspector-files"]') as HTMLButtonElement).click(),
    );
    expect(container.textContent).toContain("Shared documents editor");
    expect(documentsPanel).toHaveBeenLastCalledWith(input.contextDockProps);
    expect(documentsPanel.mock.calls.at(-1)?.[0]).toBe(input.contextDockProps);
    expect(container.querySelector('.cockpit-chat-documents .mc-next-context-drawer[data-mode="chat"]')).not.toBeNull();
  });

  it("preserves the shared document conflict notices and exact retry/discard callbacks", async () => {
    const input = fixture();
    const dock = input.contextDockProps!;
    dock.preferenceConflictDraft = { memoryMode: "off", expectedRevision: 2 };
    dock.onRetryPreferenceConflictDraft = vi.fn(async () => undefined);
    dock.onDiscardPreferenceConflictDraft = vi.fn();
    dock.proactivePolicyConflict = true;
    dock.proactivePolicyDraft = { proactiveMode: "off" };
    dock.onProactivePolicyPatch = vi.fn(async () => undefined);
    await act(async () => root.render(<ChatInspector input={input} initialTab="files" />));
    expect(container.textContent).toContain("Pending: memory mode.");
    expect(container.textContent).toContain("Unsaved policy draft");
    const click = async (label: string) =>
      act(async () => {
        const button = Array.from(container.querySelectorAll("button")).find((item) => item.textContent === label);
        expect(button).toBeDefined();
        button!.click();
      });
    await click("Retry preference changes");
    await click("Discard preference draft");
    await click("Retry preserved changes");
    expect(dock.onRetryPreferenceConflictDraft).toHaveBeenCalledTimes(1);
    expect(dock.onDiscardPreferenceConflictDraft).toHaveBeenCalledTimes(1);
    expect(dock.onProactivePolicyPatch).toHaveBeenCalledWith(dock.proactivePolicyDraft);
    expect(documentsPanel.mock.calls.at(-1)?.[0]).toBe(dock);
  });

  it("does not associate another turn's delegation with the selected turn", async () => {
    const input = fixture();
    input.activeSessionSurfaceProps!.delegationRun = {
      attachedTurnId: "older-turn",
      label: "Older delegation",
      objective: "Older work",
      steps: [],
    } as never;
    await act(async () => root.render(<ChatInspector input={input} />));
    expect(container.textContent).toContain("No delegated work is linked to this response");
    expect(container.textContent).not.toContain("Older delegation");
  });

  it("keeps recorded step output inspectable and renders it as text", async () => {
    const input = fixture();
    input.activeSessionSurfaceProps!.delegationRun = {
      attachedTurnId: "turn-1",
      label: "Delegation",
      objective: "Recorded work",
      status: "partial",
      steps: [
        {
          stepId: "step-1",
          index: 0,
          label: "Review",
          status: "failed",
          summary: "Partial review",
          error: "Verification failed",
          output: "<script>unsafeFixture()</script>\nRecorded review details",
        },
      ],
    } as never;
    await act(async () => root.render(<ChatInspector input={input} />));
    expect(container.textContent).toContain("Partial review");
    expect(container.textContent).toContain("Verification failed");
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toBe("Recorded output");
    expect(details.textContent).toContain("<script>unsafeFixture()</script>");
    expect(container.querySelector("script")).toBeNull();
    input.activeSessionSurfaceProps!.selectedTurnId = "other-turn";
    await act(async () => root.render(<ChatInspector input={input} targetTurnId="turn-1" />));
    expect(container.textContent).toContain("Recorded review details");
    input.activeSessionSurfaceProps!.thread!.turns[0]!.branch.isSelectedPath = false;
    await act(async () => root.render(<ChatInspector input={input} />));
    expect(container.textContent).not.toContain("Recorded review details");
  });

  it("does not substitute the newest turn when an explicitly requested turn is unavailable", async () => {
    const input = fixture();
    await act(async () => root.render(<ChatInspector input={input} targetTurnId="stale-turn" initialTab="turn" />));
    const panel = container.querySelector('[role="tabpanel"]');
    expect(panel?.textContent).toContain("Recorded details for this message are unavailable");
    expect(panel?.querySelector("dl")).toBeNull();
  });

  it("passes the selected turn and exact output to the scoped opener without switching tabs early", async () => {
    const input = fixture();
    const onOpenArtifact = vi.fn();
    input.activeSessionSurfaceProps!.thread!.turns[0]!.generatedArtifacts = [
      {
        artifactId: "artifact-b",
        title: "Brief",
        kind: "markdown",
        version: 1,
        sourceSurface: "chat",
        createdAt: "2026-11-16T00:00:00Z",
      },
    ];
    await act(async () =>
      root.render(
        <ChatInspector input={input} targetTurnId="turn-1" initialTab="turn" onOpenArtifact={onOpenArtifact} />,
      ),
    );
    const open = [...container.querySelectorAll("button")].find((button) => button.textContent === "Open Brief")!;
    await act(async () => open.click());
    expect(onOpenArtifact).toHaveBeenCalledExactlyOnceWith("turn-1", "artifact-b");
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Message");
  });

  it.each(["verified", "admission_verified"] as const)(
    "separates recorded turn context and scopes %s source inspection",
    async (status) => {
      const input = fixture();
      const turn = input.activeSessionSurfaceProps!.thread!.turns[0]!;
      turn.trace.sessionId = "session-1";
      turn.trace.turnId = "turn-1";
      turn.trace.memoryMode = "on";
      turn.trace.webMode = "auto";
      turn.trace.capabilityProfileId = status === "verified" ? "profile-1" : undefined;
      turn.trace.capabilityProfileHash = status === "verified" ? "profile-hash-1" : undefined;
      turn.trace.guidance = {
        workspaceId: "workspace-1",
        globalFilesUsed: ["global.md"],
        workspaceFilesUsed: ["workspace.md"],
        truncated: false,
      };
      turn.trace.routing = {
        promptContextBudget: { tokenEstimates: { total: 780 } },
        routedContext: {
          snapshotId: "snapshot-1",
          snapshotHash: "abcdef0123456789",
          sourceRequestHash: "request-hash",
          contentHash: "content-hash",
        },
      } as never;
      input.contextDockProps!.selectedSessionId = "session-1";
      input.contextDockProps!.selectedTurn = turn;
      input.contextDockProps!.prefs = { memoryMode: "off" } as never;
      input.contextDockProps!.capabilityProfileInspection = {
        status,
        profile: status === "verified" ? ({} as never) : null,
        mismatchFields: [],
        expectedProfileId: turn.trace.capabilityProfileId,
        expectedProfileHash: turn.trace.capabilityProfileHash,
        routedContext: {
          snapshotId: "snapshot-1",
          snapshotHash: "abcdef0123456789",
          sourceRequestHash: "request-hash",
          contentHash: "content-hash",
          includedCount: 1,
          truncatedCount: 0,
          omittedCount: 0,
          budget: { usedTokens: 240, effectiveBudgetTokens: 1000 },
          entries: [{ index: 0, sourceHash: "source-hash", label: "Scoped document", disposition: "included" }],
        },
      } as never;

      await act(async () => root.render(<ChatInspector input={input} initialTab="context" />));
      expect(container.querySelector('[aria-label="Recorded message context"]')?.textContent).toContain(
        "Memory modeOn",
      );
      expect(container.querySelector('[aria-label="Recorded message context"]')?.textContent).toContain(
        "780 tokens (estimated)",
      );
      expect(container.querySelector('[aria-label="Current context selection"]')?.textContent).toContain(
        "Memory modeOff",
      );
      expect(container.querySelector('[aria-label="Verified routed context"]')?.textContent).toContain(
        "Scoped document",
      );

      input.contextDockProps!.selectedTurn = { turnId: "another-turn" } as never;
      await act(async () => root.render(<ChatInspector input={input} initialTab="context" />));
      expect(container.querySelector('[aria-label="Verified routed context"]')).toBeNull();
      expect(container.textContent).toContain("Scoped source details are unavailable");

      input.contextDockProps!.selectedSessionId = "another-session";
      await act(async () => root.render(<ChatInspector input={input} initialTab="context" />));
      expect(container.querySelector('[aria-label="Current context selection"]')?.textContent).toContain(
        "unavailable until this session is selected",
      );
      expect(container.querySelector('[aria-label="Recorded message context"]')?.textContent).toContain(
        "Select a message",
      );
      expect(container.textContent).not.toContain("Scoped document");
    },
  );

  it("can reach the last tab with the keyboard when a conversation opens after the inspector did", async () => {
    const empty = { ...fixture(), activeSessionSurfaceProps: null } as unknown as MissionThreadedRenderSurfaceInput;
    await act(async () => root.render(<ChatInspector input={empty} />));
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    await act(async () => root.render(<ChatInspector input={fixture()} />));
    const strip = container.querySelector<HTMLElement>('[role="tablist"]')!;
    const first = strip.querySelector<HTMLButtonElement>('[role="tab"][tabindex="0"]')!;
    first.focus();
    await act(async () => first.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(document.activeElement?.textContent).toBe("Background");
    expect(document.activeElement?.getAttribute("aria-selected")).toBe("true");
  });

  it("offers session control for the selected conversation", async () => {
    const input = fixture();
    // The Conversation tab shows the current planning and web preferences.
    Object.assign(input.contextDockProps!.prefs as object, { planningMode: "auto", webMode: "off" });
    await act(async () => root.render(<ChatInspector input={input} initialTab="thread" />));
    expect(container.textContent).toContain("Session control for session-1");
    expect(container.textContent).toContain("Conversation context actions are not available right now.");
    expect(container.querySelector('[aria-label="Conversation execution settings"]')).not.toBeNull();
  });

  it("shows the saved tool autonomy, not the last message's, so it agrees with the control below it (#501)", async () => {
    const input = fixture();
    // The last message ran under Manual; the operator has since switched this conversation to Safe Auto.
    input.contextDockProps!.effectiveToolAutonomy = "manual";
    Object.assign(input.contextDockProps!.prefs as object, {
      planningMode: "off",
      webMode: "off",
      toolAutonomy: "safe_auto",
    });
    await act(async () => root.render(<ChatInspector input={input} initialTab="thread" />));
    const autonomyRow = [...container.querySelectorAll("dt")].find((term) => term.textContent === "Tool autonomy");
    expect(autonomyRow?.nextElementSibling?.textContent).toBe("Safe Auto (approvals still apply)");
    // Advisory planning sends no tools whatever is saved, so the row says Manual.
    Object.assign(input.contextDockProps!.prefs as object, { planningMode: "advisory" });
    await act(async () => root.render(<ChatInspector input={input} initialTab="thread" />));
    expect(autonomyRow?.nextElementSibling?.textContent).toBe("Manual (tools off)");
  });

  it("hides execution mutations for historical or mismatched conversation selections", async () => {
    const input = fixture();
    Object.assign(input.contextDockProps!.prefs as object, { planningMode: "auto", webMode: "off" });
    input.activeSessionSurfaceProps!.historicalReadOnly = true;
    await act(async () => root.render(<ChatInspector input={input} initialTab="thread" />));
    expect(container.querySelector('[aria-label="Conversation execution settings"]')).toBeNull();
    input.activeSessionSurfaceProps!.historicalReadOnly = false;
    input.contextDockProps!.selectedSessionId = "another-session";
    await act(async () => root.render(<ChatInspector input={input} initialTab="thread" />));
    expect(container.querySelector('[aria-label="Conversation execution settings"]')).toBeNull();
  });

  it("shows next-turn context in a selected conversation with no turns yet", async () => {
    const input = fixture();
    input.activeSessionSurfaceProps!.thread = { turns: [] } as never;
    input.activeSessionSurfaceProps!.selectedTurnId = null;
    await act(async () => root.render(<ChatInspector input={input} initialTab="context" />));
    expect(container.querySelector('[aria-label="Recorded message context"]')?.textContent).toContain(
      "Select a message",
    );
    expect(container.querySelector('[aria-label="Current context selection"]')?.textContent).toContain(
      "Memory modeAuto",
    );
  });

  it("shows the opened artifact content only for its selected session and turn", async () => {
    const input = fixture();
    input.contextDockProps!.selectedSessionId = "session-1";
    input.contextDockProps!.activeGeneratedArtifact = {
      artifactId: "artifact-1",
      sessionId: "session-1",
      turnId: "turn-1",
      title: "Saved note",
      kind: "text",
      content: "Verified artifact body",
      sourceSurface: "chat",
      version: 1,
      createdAt: "2026-09-29T00:00:00.000Z",
    } as never;
    await act(async () => root.render(<ChatInspector input={input} initialTab="files" />));
    expect(container.querySelector('[aria-label="Selected artifact"]')?.textContent).toContain(
      "Verified artifact body",
    );

    input.contextDockProps!.selectedSessionId = "session-2";
    await act(async () => root.render(<ChatInspector input={input} initialTab="files" />));
    expect(container.querySelector('[aria-label="Selected artifact"]')).toBeNull();
  });
});
