import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@goatcitadel/mission-control-shared/components/AgenticRuntimeVisibilityPanel", () => ({
  AgenticRuntimeVisibilityPanel: () => null,
}));

vi.mock("@goatcitadel/mission-control-shared/components/MonacoDiffEditor", () => ({
  MonacoDiffEditor: () => null,
}));

vi.mock("@goatcitadel/mission-control-shared/components/WorkbenchMonacoEditor", () => ({
  WorkbenchMonacoEditor: () => null,
}));

vi.mock("@goatcitadel/mission-control-shared/components/WorkbenchFileTree", () => ({
  WorkbenchFileTree: () => null,
}));

vi.mock("@goatcitadel/mission-control-shared/components/chat/GeneratedArtifactViewer", () => ({
  GeneratedArtifactViewer: () => null,
}));

vi.mock("@goatcitadel/mission-control-shared/api/capabilities", () => ({
  compareCodeModeRuns: vi.fn(async () => null),
  fetchCapabilityCatalogSnapshot: vi.fn(async () => null),
  fetchCodeModeExecutionBackends: vi.fn(async () => ({
    generatedAt: "2026-07-13T00:00:00.000Z",
    readOnly: true,
    mutationSemantics: "none",
    defaultBackendId: "trusted_code",
    activeBackendId: "trusted_code",
    items: [],
  })),
  fetchCodeModeRun: vi.fn(async () => null),
  fetchCodeModeRunArtifact: vi.fn(async () => null),
  fetchCodeModeRunVerificationEvidence: vi.fn(async () => ({ items: [] })),
  fetchCodeModeRuns: vi.fn(async () => ({ items: [] })),
  verifyCodeModeRun: vi.fn(async () => null),
}));

vi.mock("@goatcitadel/mission-control-shared/api/agentic", () => ({
  fetchAgenticChannelDeliveries: vi.fn(async () => ({ items: [] })),
  fetchAgenticRuntimeAvailability: vi.fn(async () => null),
}));

import { NextCodeWorkbenchPanel, summarizeCapabilitySnapshotProfile } from "./CodeWorkbenchPanel";
import {
  fetchCodeModeRun,
  fetchCodeModeRunVerificationEvidence,
  fetchCodeModeRuns,
  verifyCodeModeRun,
} from "@goatcitadel/mission-control-shared/api/capabilities";
import type { CodeModeRunRecord, CodeModeVerificationEvidenceRecord } from "@goatcitadel/contracts";

function buildCodePanel(overrides: Record<string, unknown> = {}) {
  const noop = vi.fn();
  return {
    kind: "code" as const,
    props: {
      workspaceId: "default",
      selectedTurn: null,
      projectName: "demo-project",
      needsProjectBinding: false,
      workbenchState: null,
      workbenchTree: null,
      selectedFile: null,
      selectedFileDiff: null,
      draftContent: "",
      expandedPaths: [],
      diff: null,
      output: null,
      loading: false,
      busy: false,
      saving: false,
      error: null,
      hasDirtyDraft: false,
      generatedArtifact: null,
      onCloseGeneratedArtifact: noop,
      availableProjects: [],
      selectedProjectCandidateId: undefined,
      sourceBindingBusy: false,
      onBindExistingProject: noop,
      onImportProjectSource: noop,
      onCreateWorktree: noop,
      onSelectFile: noop,
      onDraftChange: noop,
      onExpandedPathsChange: noop,
      onRefresh: noop,
      onSaveFile: noop,
      onFileOperation: noop,
      onDiscardDraft: noop,
      onRunValidationCommand: noop,
      onApplyPatch: noop,
      onExportPatch: noop,
      onRevertFile: noop,
      onRevertAll: noop,
      onRunHelperSnippet: noop,
      onOpenApprovals: noop,
      ...overrides,
    },
  };
}

function findButtonByAriaLabel(root: ReactTestInstance, ariaLabel: string): ReactTestInstance {
  return root.findByProps({ "aria-label": ariaLabel });
}

it("keeps file actions unavailable until the workbench owner is ready and exposes import retry", async () => {
  const onRefresh = vi.fn();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<NextCodeWorkbenchPanel panel={buildCodePanel({ workbenchRuntimeStatus: "loading" })} />);
  });
  expect(renderer.root.findByProps({ role: "status" }).children).toEqual(["Opening build editor…"]);
  expect(renderer.root.findAllByType("button")).toHaveLength(0);
  await act(async () => {
    renderer.update(
      <NextCodeWorkbenchPanel panel={buildCodePanel({ workbenchRuntimeStatus: "unavailable", onRefresh })} />,
    );
  });
  expect(renderer.root.findByProps({ role: "alert" }).children.join("")).toContain("couldn’t load");
  const buttons = renderer.root.findAllByType("button");
  expect(buttons).toHaveLength(1);
  act(() => {
    buttons[0]!.props.onClick();
  });
  expect(onRefresh).toHaveBeenCalledOnce();
  await act(async () => {
    renderer.unmount();
  });
});

describe("NextCodeWorkbenchPanel more-menu Escape handling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
  });

  it("places the build editor directly under the Chat title and preserves Classic nesting", async () => {
    vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const panel = buildCodePanel();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NextCodeWorkbenchPanel panel={panel} inChat />);
    });
    try {
      expect(renderer.root.findByType("h2").children).toEqual(["Build editor"]);
      await act(async () => renderer.update(<NextCodeWorkbenchPanel panel={panel} />));
      expect(renderer.root.findByType("h4").children).toEqual(["Build editor"]);
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  it("claims Escape to close the more-menu without leaking it to the document-bubble stream-stop hook", async () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    vi.stubGlobal("document", {
      activeElement: null,
      contains: () => false,
      querySelector: () => null,
      addEventListener,
      removeEventListener,
    });

    const panel = buildCodePanel();

    let renderer: ReactTestRenderer | null = null;
    await act(async () => {
      renderer = create(<NextCodeWorkbenchPanel panel={panel} />);
      await Promise.resolve();
    });

    await act(async () => {
      findButtonByAriaLabel(renderer!.root, "More workbench actions").props.onClick();
      await Promise.resolve();
    });
    expect(renderer!.root.findAllByProps({ className: "mc-next-workbench-more-popover" })).toHaveLength(1);

    const keydownCall = addEventListener.mock.calls.find(([type]) => type === "keydown");
    expect(keydownCall).toBeDefined();
    const escapeHandler = keydownCall?.[1] as
      | ((event: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void)
      | undefined;
    expect(escapeHandler).toBeTypeOf("function");

    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    await act(async () => {
      escapeHandler?.({ key: "Escape", preventDefault, stopPropagation });
    });

    // The menu closed...
    expect(renderer!.root.findAllByProps({ className: "mc-next-workbench-more-popover" })).toHaveLength(0);
    // ...and claimed the event so the document-bubble useEscapeToStopStream
    // hook (which only fires when `!event.defaultPrevented`) would skip it.
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
  });

  it("does not touch the Escape event when the more-menu is closed", async () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    vi.stubGlobal("document", {
      activeElement: null,
      contains: () => false,
      querySelector: () => null,
      addEventListener,
      removeEventListener,
    });

    const panel = buildCodePanel();

    await act(async () => {
      create(<NextCodeWorkbenchPanel panel={panel} />);
      await Promise.resolve();
    });

    // The more-menu was never opened, so its `useEffect` never registers a
    // "keydown" listener at all (it early-returns while `moreMenuOpen` is false).
    expect(addEventListener.mock.calls.find(([type]) => type === "keydown")).toBeUndefined();
  });
});

describe("NextCodeWorkbenchPanel inspector disclosures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
  });

  it("connects each inspector summary to its controlled detail region", async () => {
    let renderer: ReactTestRenderer | null = null;
    await act(async () => {
      renderer = create(<NextCodeWorkbenchPanel panel={buildCodePanel()} />);
      await Promise.resolve();
    });

    expect(renderer!.root.findAllByProps({ className: "mc-next-code-session-inspector-section" })).toHaveLength(0);
    await act(async () => {
      renderer!.root.findByProps({ className: "mc-next-panel-button mc-next-code-inspector-open" }).props.onClick();
    });
    const disclosures = renderer!.root.findAllByProps({ className: "mc-next-code-session-inspector-section" });
    expect(disclosures.length).toBeGreaterThan(0);

    for (const disclosure of disclosures) {
      const summary = disclosure.findByType("summary");
      const controlsId = summary.props["aria-controls"] as string;
      expect(summary.props["aria-expanded"]).toBe(Boolean(disclosure.props.open));
      expect(controlsId).toBeTruthy();
      expect(renderer!.root.findByProps({ id: controlsId }).type).toBe("div");
    }
  });

  it("connects the inspector drawer and workbench action menu to their popups", async () => {
    let renderer: ReactTestRenderer | null = null;
    await act(async () => {
      renderer = create(<NextCodeWorkbenchPanel panel={buildCodePanel()} />);
      await Promise.resolve();
    });

    const inspectorTrigger = renderer!.root.findByProps({
      className: "mc-next-panel-button mc-next-code-inspector-open",
    });
    const inspectorDrawerId = inspectorTrigger.props["aria-controls"] as string;
    expect(inspectorDrawerId).toBeTruthy();
    expect(inspectorTrigger.props["aria-expanded"]).toBe(false);

    await act(async () => {
      inspectorTrigger.props.onClick();
      await Promise.resolve();
    });
    expect(inspectorTrigger.props["aria-expanded"]).toBe(true);
    expect(
      renderer!.root.findByProps({ id: inspectorDrawerId }).findByProps({ className: "mc-next-detail-inspector" }).props
        .role,
    ).toBe("region");

    const moreMenuTrigger = findButtonByAriaLabel(renderer!.root, "More workbench actions");
    const moreMenuId = moreMenuTrigger.props["aria-controls"] as string;
    expect(moreMenuId).toBeTruthy();
    expect(moreMenuTrigger.props["aria-expanded"]).toBe(false);

    await act(async () => {
      moreMenuTrigger.props.onClick();
      await Promise.resolve();
    });
    expect(moreMenuTrigger.props["aria-expanded"]).toBe(true);
    expect(renderer!.root.findByProps({ id: moreMenuId }).props.role).toBe("menu");
  });
});

describe("summarizeCapabilitySnapshotProfile", () => {
  it("summarizes frozen callable and inspect-only catalog evidence", () => {
    expect(
      summarizeCapabilitySnapshotProfile({
        snapshotId: "cap-snap-1",
        createdAt: "2026-07-04T12:00:00.000Z",
        callableEntries: [
          {
            capabilityId: "tool:fs.read",
            kind: "tool",
            category: "built_in",
            title: "fs.read",
            summary: "Read files",
            callable: true,
          },
          {
            capabilityId: "skill:review",
            kind: "skill",
            category: "project_local",
            title: "Review",
            summary: "Review code",
            callable: true,
          },
        ],
        inspectableEntries: [
          {
            capabilityId: "tool:fs.read",
            kind: "tool",
            category: "built_in",
            title: "fs.read",
            summary: "Read files",
            callable: true,
          },
          {
            capabilityId: "skill:review",
            kind: "skill",
            category: "project_local",
            title: "Review",
            summary: "Review code",
            callable: true,
          },
          {
            capabilityId: "proposal:write",
            kind: "proposal",
            category: "self_generated",
            title: "Write helper",
            summary: "Pending proposal",
            callable: false,
            reviewWarning: "Inspectable only until activation.",
          },
        ],
      }),
    ).toMatchObject({
      snapshotId: "cap-snap-1",
      inspectableCount: 3,
      callableCount: 2,
      callableToolCount: 1,
      callableSkillCount: 1,
      inspectableOnlyCount: 1,
      reviewWarningCount: 1,
    });
  });
});

describe("NextCodeWorkbenchPanel Code Mode verification truth", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.mocked(fetchCodeModeRuns).mockReset();
    vi.mocked(fetchCodeModeRun).mockReset();
    vi.mocked(fetchCodeModeRunVerificationEvidence).mockReset();
    vi.mocked(verifyCodeModeRun).mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps execution, artifact integrity, and named semantic proof distinct", async () => {
    const unverifiedRun = buildCompletedCodeModeRun();
    const verifiedEvidence = buildVerifiedEvidence();
    const verifiedRun: CodeModeRunRecord = {
      ...unverifiedRun,
      verification: {
        status: "verified",
        evidenceId: verifiedEvidence.evidenceId,
        subjectHash: verifiedEvidence.subject.subjectHash,
        updatedAt: verifiedEvidence.createdAt,
      },
    };
    vi.mocked(fetchCodeModeRuns).mockResolvedValue({ items: [unverifiedRun] });
    vi.mocked(fetchCodeModeRun).mockResolvedValue(unverifiedRun);
    vi.mocked(fetchCodeModeRunVerificationEvidence).mockResolvedValue({ items: [] });
    vi.mocked(verifyCodeModeRun).mockResolvedValue({ run: verifiedRun, evidence: verifiedEvidence });

    let renderer: ReactTestRenderer | null = null;
    await act(async () => {
      renderer = create(
        <NextCodeWorkbenchPanel
          panel={buildCodePanel({
            workbenchState: {
              sessionId: "session-a",
              worktreeStatus: "ready",
              validationStatus: "idle",
              createdAt: "2026-07-13T00:00:00.000Z",
              updatedAt: "2026-07-13T00:00:00.000Z",
            },
          })}
        />,
      );
      await flushPromises();
    });
    await act(async () => {
      renderer!.root
        .findAllByProps({ role: "tab" })
        .find((tab) => renderedText(tab) === "Run log")!
        .props.onClick();
      await flushPromises();
    });

    expect(renderedText(renderer!.root)).toContain("Execution: completed");
    expect(renderedText(renderer!.root)).toContain("Verification: completed_unverified");
    expect(renderedText(renderer!.root)).toContain("Artifact integrity: hashes matched");
    expect(renderedText(renderer!.root)).toContain("no fresh durable named semantic proof");

    await act(async () => {
      renderer!.root.findByProps({ "aria-label": "Guarded Code Mode verification command" }).props.onChange({
        target: { value: "typecheck" },
      });
      await flushPromises();
    });
    const proofButton = renderer!.root
      .findAllByType("button")
      .find((button) => renderedText(button) === "Run named proof");
    expect(proofButton).toBeDefined();

    await act(async () => {
      proofButton!.props.onClick();
      await flushPromises();
    });

    expect(verifyCodeModeRun).toHaveBeenCalledWith(
      "run-a",
      { commandName: "typecheck" },
      { sessionId: "session-a", turnId: "turn-a", workspaceId: "default" },
    );
    expect(renderedText(renderer!.root)).toContain("Verification: verified");
    expect(renderedText(renderer!.root)).toContain("Fresh named proof passed: pnpm run typecheck (targeted scope)");
    expect(renderedText(renderer!.root)).toContain("does not establish hostile-code sandboxing");
  });

  it("refreshes the run ledger after the helper submission settles", async () => {
    const approvalPendingRun: CodeModeRunRecord = {
      ...buildCompletedCodeModeRun(),
      runId: "run-pending",
      status: "approval_pending",
      approvalId: "approval-pending",
      requestedOutputIntent: "workbench_helper",
      startedAt: undefined,
      finishedAt: undefined,
    };
    let resolveHelperSubmission: () => void = () => undefined;
    const helperSubmission = new Promise<void>((resolve) => {
      resolveHelperSubmission = resolve;
    });
    const onRunHelperSnippet = vi.fn(() => helperSubmission);
    vi.mocked(fetchCodeModeRuns)
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValue({ items: [approvalPendingRun] });
    vi.mocked(fetchCodeModeRun).mockResolvedValue(approvalPendingRun);
    vi.mocked(fetchCodeModeRunVerificationEvidence).mockResolvedValue({ items: [] });

    let renderer: ReactTestRenderer | null = null;
    await act(async () => {
      renderer = create(
        <NextCodeWorkbenchPanel
          panel={buildCodePanel({
            selectedTurn: {
              turnId: "turn-a",
              userMessage: { content: "Run this helper." },
              assistantMessage: { content: "```ts\nconsole.log('snippet');\n```" },
              trace: { sessionId: "session-a", toolRuns: [] },
            },
            workbenchState: {
              sessionId: "session-a",
              worktreeStatus: "ready",
              validationStatus: "idle",
              createdAt: "2026-07-30T00:00:00.000Z",
              updatedAt: "2026-07-30T00:00:00.000Z",
            },
            onRunHelperSnippet,
          })}
        />,
      );
      await flushPromises();
    });
    expect(fetchCodeModeRuns).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer!.root
        .findAllByProps({ role: "tab" })
        .find((tab) => renderedText(tab) === "Snippets")!
        .props.onClick();
      await flushPromises();
    });
    await act(async () => {
      renderer!.root
        .findAllByType("button")
        .find((button) => renderedText(button) === "Run helper snippet")!
        .props.onClick();
      await flushPromises();
    });

    expect(onRunHelperSnippet).toHaveBeenCalledWith("ts", "console.log('snippet');");
    expect(fetchCodeModeRuns).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveHelperSubmission();
      await flushPromises();
    });

    expect(fetchCodeModeRuns).toHaveBeenCalledTimes(2);
    expect(fetchCodeModeRuns).toHaveBeenLastCalledWith({
      sessionId: "session-a",
      workspaceId: "default",
      turnId: "turn-a",
      limit: 25,
    });
    await act(async () => {
      renderer!.root
        .findAllByProps({ role: "tab" })
        .find((tab) => renderedText(tab) === "Run log")!
        .props.onClick();
      await flushPromises();
    });
    expect(renderedText(renderer!.root)).toContain("1 Code Mode runs");
    expect(renderedText(renderer!.root)).toContain("approval_pending");
    expect(renderedText(renderer!.root)).toContain("workbench_helper");
  });
});

function buildCompletedCodeModeRun(): CodeModeRunRecord {
  const sourceArtifact = {
    artifactId: "source-a",
    relPath: ".assistant/code-mode-artifacts/run-a/source.ts",
    sha256: "a".repeat(64),
    bytes: 10,
    mimeType: "text/typescript",
    createdAt: "2026-07-13T00:00:00.000Z",
  };
  const wrapperArtifact = {
    ...sourceArtifact,
    artifactId: "wrapper-a",
    relPath: ".assistant/code-mode-artifacts/run-a/wrapper.json",
    sha256: "b".repeat(64),
    mimeType: "application/json",
  };
  const policyArtifact = {
    ...sourceArtifact,
    artifactId: "policy-a",
    relPath: ".assistant/code-mode-artifacts/run-a/policy.json",
    sha256: "c".repeat(64),
    mimeType: "application/json",
  };
  return {
    runId: "run-a",
    status: "completed",
    language: "typescript",
    workspaceId: "default",
    sessionId: "session-a",
    turnId: "turn-a",
    saveCandidateOnSuccess: false,
    capabilitySnapshotId: "snapshot-a",
    codeModeInputHash: "input-a",
    wrapperManifestHash: "wrapper-a",
    policySnapshotHash: "policy-a",
    codeHash: sourceArtifact.sha256,
    executionRecovery: {
      generation: 1,
      phase: "terminal",
      disposition: "terminal",
      finalTranscriptEventId: "code-mode-final:run-a",
    },
    codeArtifact: sourceArtifact,
    wrapperManifestArtifact: wrapperArtifact,
    policySnapshotArtifact: policyArtifact,
    stdoutTruncated: false,
    stderrTruncated: false,
    trustedCodeWriteVerification: {
      mode: "trusted_code_artifact_hash_check",
      claimBoundary: "trusted_code_artifact_integrity_not_hostile_sandbox",
      verifiedAt: "2026-07-13T00:00:02.000Z",
      artifacts: [
        {
          artifactKind: "source",
          artifactId: sourceArtifact.artifactId,
          relPath: sourceArtifact.relPath,
          expectedSha256: sourceArtifact.sha256,
          actualSha256: sourceArtifact.sha256,
          verified: true,
        },
      ],
      notes: ["Artifact integrity is distinct from semantic verification."],
    },
    verification: {
      status: "completed_unverified",
      updatedAt: "2026-07-13T00:00:02.000Z",
    },
    createdAt: "2026-07-13T00:00:00.000Z",
    startedAt: "2026-07-13T00:00:01.000Z",
    finishedAt: "2026-07-13T00:00:02.000Z",
  };
}

function buildVerifiedEvidence(): CodeModeVerificationEvidenceRecord {
  return {
    evidenceId: "proof-a",
    runId: "run-a",
    status: "verified",
    workspaceId: "default",
    sessionId: "session-a",
    turnId: "turn-a",
    commandName: "typecheck",
    commandLabel: "pnpm run typecheck",
    command: "pnpm",
    args: ["run", "typecheck"],
    scope: "targeted",
    commandRunId: "command-a",
    commandStatus: "passed",
    exitCode: 0,
    startedAt: "2026-07-13T00:00:02.000Z",
    finishedAt: "2026-07-13T00:00:03.000Z",
    stdoutTruncated: false,
    stderrTruncated: false,
    outputArtifactRefs: ["workbench-output:command-a"],
    subject: {
      subjectHash: "d".repeat(64),
      codeModeInputHash: "input-a",
      codeHash: "a".repeat(64),
      wrapperManifestHash: "wrapper-a",
      policySnapshotHash: "policy-a",
      worktreeIdentityHash: "e".repeat(64),
      worktreeStateHash: "f".repeat(64),
      changedFiles: [],
      changedFilesTruncated: false,
      artifacts: [],
    },
    createdAt: "2026-07-13T00:00:03.000Z",
  };
}

function renderedText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" || typeof child === "number" ? String(child) : renderedText(child)))
    .join("");
}

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
}

describe("NextCodeWorkbenchPanel clipboard lifecycle", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function openRunLog(output: string) {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NextCodeWorkbenchPanel panel={buildCodePanel({ output: { output, helperRuns: [] } })} />);
      await flushPromises();
    });
    await act(async () => {
      renderer.root
        .findAllByProps({ role: "tab" })
        .find((tab) => renderedText(tab) === "Run log")!
        .props.onClick();
    });
    return renderer;
  }

  it.each(["success", "failure"] as const)(
    "reports a mounted clipboard %s after its actual promise settles",
    async (outcome) => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const writeText = vi.fn(
        () =>
          new Promise<void>((done, fail) => {
            resolve = done;
            reject = fail;
          }),
      );
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const renderer = await openRunLog("Exact run log A");
      await act(async () => {
        renderer.root
          .findAllByType("button")
          .find((button) => renderedText(button) === "Copy")!
          .props.onClick();
      });
      expect(writeText).toHaveBeenCalledExactlyOnceWith("Exact run log A");
      expect(renderedText(renderer.root)).not.toContain("Run log copied.");
      await act(async () => {
        if (outcome === "success") resolve();
        else reject(new Error("Clipboard unavailable"));
        await flushPromises();
      });
      expect(renderedText(renderer.root)).toContain(outcome === "success" ? "Run log copied." : "Run log copy failed.");
      await act(async () => renderer.unmount());
    },
  );

  it.each(["success", "failure"] as const)(
    "settles a late clipboard %s after unmount without changing the new panel",
    async (outcome) => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const writeText = vi.fn(
        () =>
          new Promise<void>((done, fail) => {
            resolve = done;
            reject = fail;
          }),
      );
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const first = await openRunLog("Exact run log A");
      await act(async () => {
        first.root
          .findAllByType("button")
          .find((button) => renderedText(button) === "Copy")!
          .props.onClick();
      });
      await act(async () => first.unmount());
      const current = await openRunLog("Different run log B");
      await act(async () => {
        if (outcome === "success") resolve();
        else reject(new Error("Clipboard unavailable"));
        await flushPromises();
      });
      expect(writeText).toHaveBeenCalledExactlyOnceWith("Exact run log A");
      expect(renderedText(current.root)).not.toContain("Run log copied.");
      expect(renderedText(current.root)).not.toContain("Run log copy failed.");
      await act(async () => current.unmount());
    },
  );
});

describe("NextCodeWorkbenchPanel first step", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(overrides: Record<string, unknown>) {
    const panel = buildCodePanel(overrides);
    let renderer: ReactTestRenderer | null = null;
    await act(async () => {
      renderer = create(<NextCodeWorkbenchPanel panel={panel} />);
      await Promise.resolve();
    });
    return { panel, renderer: renderer! as ReactTestRenderer };
  }

  it("shows Create worktree next to the sentence that asks for it (U-CH-038)", async () => {
    const { panel, renderer } = await render({ workbenchState: null });
    const buttons = renderer.root
      .findAllByType("button")
      .filter((button) => renderedText(button) === "Create worktree");
    expect(buttons).toHaveLength(1);
    let node: ReactTestInstance | null = buttons[0]!;
    while (node) {
      expect(node.type).not.toBe("details");
      node = node.parent;
    }
    await act(async () => buttons[0]!.props.onClick());
    expect(panel.props.onCreateWorktree).toHaveBeenCalledTimes(1);
  });

  it("explains a failed worktree creation in a sentence (U-CH-043)", async () => {
    const error =
      'API error 400: {"error":"Command failed: git worktree add --detach C:\\runtime\\.worktrees\\s1 HEAD fatal: not a git repository (or any of the parent directories): .git"}';
    const { renderer } = await render({ error, workbenchState: null });
    const banner = renderer.root.findByProps({ className: "mc-next-panel-banner warning" });
    expect(renderedText(banner)).toContain("This project's folder isn't a git repository");
    const details = banner.findByType("details");
    expect(renderedText(details)).toContain("API error 400");
    const outside = banner.children
      .filter((child) => typeof child !== "string" && child.type !== "details")
      .map((child) => renderedText(child as ReactTestInstance))
      .join("");
    expect(outside).not.toContain("API error 400");
  });

  it("gives the same text from a ready worktree the generic sentence", async () => {
    const error = 'API error 400: {"error":"fatal: not a git repository"}';
    const { renderer } = await render({ error, workbenchState: { worktreeStatus: "ready" } });
    const banner = renderer.root.findByProps({ className: "mc-next-panel-banner warning" });
    expect(renderedText(banner)).not.toContain("Create worktree");
  });

  it("explains an incomplete export alongside the disabled control, including on touch devices", async () => {
    const reason = "A patch would leave out staged or untracked changes.";
    const { renderer } = await render({
      workbenchState: { worktreeStatus: "ready" },
      diff: {
        revision: "d".repeat(64),
        diff: "diff --git a/a b/a",
        changedFiles: ["a", "b"],
        exportBlockedReason: reason,
      },
    });
    const button = renderer.root.findAllByType("button").find((item) => renderedText(item) === "Export")!;
    expect(button.props.disabled).toBe(true);
    const description = renderer.root.findByProps({ id: button.props["aria-describedby"] });
    expect(renderedText(description)).toBe(reason);
  });

  it("explains the review, ignored files, concurrent saves and lack of undo for Revert all (U-CH-012)", async () => {
    const { renderer } = await render({
      workbenchState: { worktreeStatus: "ready" },
      workbenchTree: { items: [], changedFiles: ["a.ts", "folder/"] },
      diff: { revision: "d".repeat(64), diff: "", changedFiles: ["a.ts", "folder/b.ts", "folder/c.ts", "folder/d.ts"] },
    });
    await act(async () => {
      findButtonByAriaLabel(renderer.root, "More workbench actions").props.onClick();
    });
    const revertAll = renderer.root.findAllByType("button").find((button) => renderedText(button) === "Revert all")!;
    await act(async () => revertAll.props.onClick());
    const modal = renderer.root.findAll(
      (node) => node.props.title === "Revert all worktree changes?" && typeof node.props.message === "string",
    )[0]!;
    expect(modal.props.open).toBe(true);
    expect(modal.props.message).toBe(
      "This review covers 4 files in this conversation's worktree. Reverting discards staged and unstaged changes. It removes untracked files unless restored ignore rules protect them. A file saved by another app during the revert can be overwritten or deleted. You can't undo this here.",
    );
  });
});
