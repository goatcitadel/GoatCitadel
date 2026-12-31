// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Storage } from "happy-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "@goatcitadel/contracts";
let ChatBlockers: typeof import("./ChatBlockers").ChatBlockers;
let ChatApprovalRenderer: typeof import("./ChatApprovalRenderer").ChatApprovalRenderer;
let ApiRequestError: typeof import("@goatcitadel/mission-control-shared/api/http-internal").ApiRequestError;
const loader = vi.hoisted(() => ({ load: vi.fn<(kind: "decision" | "settlement") => Promise<void>>() }));
const grantLoads = vi.hoisted(() => ({ count: 0 }));
const identity = vi.hoisted(() => ({
  gateway: "http://gateway-a",
  caller: "caller-a",
  callerRevision: 1,
  accessRevision: 1,
  workspaceId: "workspace-a",
}));
const navigation = vi.hoisted(() => ({ revision: 1, listeners: new Set<() => void>() }));
vi.mock("../../app/cockpit-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/cockpit-history")>()),
  readCockpitHistory: () => `${navigation.revision}:${window.location.href}`,
  subscribeCockpitHistory: (listener: () => void) => {
    navigation.listeners.add(listener);
    return () => navigation.listeners.delete(listener);
  },
}));
const api = vi.hoisted(() => ({
  fetchApproval: vi.fn(),
  resolveApproval: vi.fn(),
  fetchApprovalReplay: vi.fn(),
  fetchRuntimeLifecycle: vi.fn(),
  fetchDurableRun: vi.fn(),
}));
const chatApi = vi.hoisted(() => ({ approveChatToolRepeatedly: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/chat", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/chat")>()),
  ...chatApi,
}));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/client", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/client-core", () => ({
  getGatewayApiBaseUrl: () => identity.gateway,
  getGatewayAccessRevision: () => identity.accessRevision,
}));
vi.mock("@goatcitadel/mission-control-shared/api/access-scope", () => ({
  getGatewayCallerScope: () => identity.caller,
  getGatewayCallerScopeRevision: () => identity.callerRevision,
  getGatewayAccessRevision: () => identity.accessRevision,
  subscribeGatewayCallerScope: () => () => {},
  subscribeGatewayAccessChange: () => () => {},
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: identity.workspaceId }),
}));
let root: Root, host: HTMLDivElement, client: QueryClient, record: ApprovalRequest;
const resolved = vi.fn(),
  invalidated = vi.fn(),
  submit = vi.fn();
// An owner change can start a retry that outlives its component. Drain all calls before resetting the mocks.
const bodyLoads = new Set<Promise<unknown>>();
vi.mock("./load-chat-approval-renderer", () => {
  function trackLoad<T>(kind: "decision" | "settlement", importCode: () => Promise<T>) {
    const load = (async () => {
      await loader.load(kind);
      return importCode();
    })();
    const drop = () => bodyLoads.delete(load);
    bodyLoads.add(load);
    void load.then(drop, drop);
    return load;
  }
  return {
    importChatApprovalRendererBody: () => trackLoad("decision", () => import("./ChatApprovalRendererBody")),
    importChatApprovalSettlement: () => trackLoad("settlement", () => import("../inbox/ApprovalSettlement")),
  };
});
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: Error) => void;
  const promise = new Promise<T>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { promise, resolve, reject };
}
function deferCode() {
  const value = deferred<void>();
  loader.load.mockImplementationOnce(() => value.promise);
  return value;
}
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label)!;
function makeRecord(approvalId = "approval-a", workspaceId = "workspace-a", sessionId = "session-a"): ApprovalRequest {
  return {
    approvalId,
    kind: "tool_invoke",
    status: "pending",
    riskLevel: "safe",
    payload: {},
    preview: { targets: ["safe-target.txt"] },
    linkage: { workspaceId, sessionId },
    createdAt: "2026-10-01T00:00:00Z",
    explanationStatus: "not_requested",
  };
}
function renderBlockers({
  approval = true,
  question = false,
  choice = false,
  secure = false,
  sessionId = "session-a",
} = {}) {
  const prompt = question
    ? {
        promptId: "question-a",
        turnId: "turn-a",
        kind: choice ? "single_select" : "text",
        title: "Current question",
        question: "Which direction?",
        required: true,
        secureConfiguration: secure
          ? {
              targetId: "fixture-target",
              targetLabel: "Fixture provider",
              secretFieldLabel: "Fixture secret",
              storage: "os_keychain",
              scope: "installation",
              verification: "live_probe",
            }
          : undefined,
        options: choice
          ? [
              { optionId: "left", label: "Left", description: "Keep the first direction." },
              { optionId: "right", label: "Right", description: "Use the second direction." },
            ]
          : undefined,
      }
    : null;
  root.render(
    <QueryClientProvider client={client}>
      <button type="button" id="outside">
        Outside
      </button>
      <ChatBlockers
        props={
          {
            pendingApproval: approval
              ? {
                  approvalId: record.approvalId,
                  kind: record.kind,
                  riskLevel: record.riskLevel,
                  affectedResources: ["safe-target.txt"],
                  reason: "Current request",
                  codePreview: "Exact preview",
                  expiresAt: "2030-01-01T00:00:00Z",
                }
              : null,
            pendingUserInput: prompt,
            selectedSessionId: sessionId,
            approvalPending: false,
            userInputPending: false,
            onApprovePending: vi.fn(),
            onDenyPending: vi.fn(),
            onRefreshThread: resolved,
            onSubmitUserInput: submit,
          } as Parameters<typeof ChatBlockers>[0]["props"]
        }
      />
    </QueryClientProvider>,
  );
}
function renderDirect({
  workspaceId = "workspace-a",
  sessionId = "session-a",
  approval = record,
  onResolved = resolved,
  connectionLost = false,
  inlineDangerReview = false,
  onTemporaryGrantResolved = undefined as (() => void) | undefined,
} = {}) {
  root.render(
    <QueryClientProvider client={client}>
      <button type="button" id="outside">
        Outside
      </button>
      <ChatApprovalRenderer
        approvalId={approval.approvalId}
        approval={approval}
        workspaceId={workspaceId}
        sessionId={sessionId}
        recordPending={false}
        onResolved={onResolved}
        onInvalidated={invalidated}
        connectionLost={connectionLost}
        inlineDangerReview={inlineDangerReview}
        onTemporaryGrantResolved={onTemporaryGrantResolved}
      />
    </QueryClientProvider>,
  );
}
beforeEach(async () => {
  vi.resetModules();
  grantLoads.count = 0;
  vi.doMock("./OutsideRootWriteGrantOptions", async (importOriginal) => {
    grantLoads.count += 1;
    return importOriginal<typeof import("./OutsideRootWriteGrantOptions")>();
  });
  navigation.revision = 1;
  navigation.listeners.clear();
  window.history.replaceState({ fixturePosition: 7 }, "", "/chat?sessionId=session-a&shell=cockpit#current");
  Object.assign(identity, {
    gateway: "http://gateway-a",
    caller: "caller-a",
    callerRevision: 1,
    accessRevision: 1,
    workspaceId: "workspace-a",
  });
  loader.load.mockReset().mockResolvedValue(undefined);
  Object.values(api).forEach((mock) => mock.mockReset());
  resolved.mockReset();
  invalidated.mockReset();
  submit.mockReset();
  record = makeRecord();
  api.fetchApproval.mockImplementation(async () => record);
  api.resolveApproval.mockImplementation(async () => {
    record = { ...record, status: "approved" };
    return { approval: record, effects: [] };
  });
  api.fetchApprovalReplay.mockImplementation(async () => ({ approval: record, effects: [], events: [] }));
  api.fetchRuntimeLifecycle.mockImplementation(async () => ({
    approval: record,
    canonical: { approvalId: record.approvalId },
    turns: [],
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const [blockers, renderer, errors] = await Promise.all([
    import("./ChatBlockers"),
    import("./ChatApprovalRenderer"),
    import("@goatcitadel/mission-control-shared/api/http-internal"),
  ]);
  ChatBlockers = blockers.ChatBlockers;
  ChatApprovalRenderer = renderer.ChatApprovalRenderer;
  ApiRequestError = errors.ApiRequestError;
});
afterEach(async () => {
  await act(async () => root.unmount());
  await Promise.allSettled([...bodyLoads]);
  host.remove();
  client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const shellRecord = () => ({
  ...makeRecord(),
  kind: "shell.exec",
  riskLevel: "danger" as const,
  preview: { command: "pnpm test", workingPath: "packages/other" },
});
const settleCode = () =>
  act(async () => {
    await Promise.all([...bodyLoads]);
  });
it("approves a danger action in one click once the exact action is on the card", async () => {
  record = shellRecord();
  api.fetchApproval.mockResolvedValue(record);
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await settleCode();
  await vi.waitFor(() => expect(button("Approve once")).toBeDefined());
  expect(host.querySelector('section[aria-label="Exact approval review"]')?.textContent).toContain("pnpm test");
  expect(button("Review danger approval")).toBeUndefined();
  expect(button("Deny")).toBeDefined();
  await act(async () => button("Approve once").click());
  // The click loads both the decision body and its submit module on a cold start.
  await settleCode();
  await act(async () => vi.dynamicImportSettled());
  await vi.waitFor(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "approve"));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it("asks for a review first when an older request did not record its folder", async () => {
  record = { ...shellRecord(), preview: { command: "pnpm test" } };
  api.fetchApproval.mockResolvedValue(record);
  await act(async () => renderDirect({ inlineDangerReview: true }));
  expect(button("Approve once")).toBeUndefined();
  await settleCode();
  await vi.waitFor(() => expect(button("Review danger approval")).toBeDefined());
  expect(button("Approve once")).toBeUndefined();
  expect(button("Deny")).toBeDefined();
});
it("shows the exact shell command and folder before any decision code loads", async () => {
  record = shellRecord();
  api.fetchApproval.mockResolvedValue(record);
  await act(async () => renderDirect({ inlineDangerReview: true }));
  const shown = host.querySelector('section[aria-label="Exact approval review"]')?.textContent;
  expect(shown).toContain("pnpm test");
  expect(shown).toContain("packages/other");
  expect(loader.load).not.toHaveBeenCalled();
  await act(async () => {
    button("Approve once").click();
    button("Approve once").click();
  });
  await settleCode();
  await vi.waitFor(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "approve"));
});
const rememberableShell = (floors: string[] = []) => ({
  ...shellRecord(),
  preview: {
    command: "pnpm test",
    workingPath: "packages/other",
    toolName: "shell.exec",
    rememberFacts: { floors, argsSha256: "a".repeat(64) },
  },
  linkage: {
    ...shellRecord().linkage,
    actionType: "tool.invoke",
    toolName: "shell.exec",
    turnId: "turn-a",
  },
});
it("offers to remember an exact command for this chat or this workspace, before any decision code loads", async () => {
  record = rememberableShell() as typeof record;
  await act(async () => renderDirect({ inlineDangerReview: true, onTemporaryGrantResolved: () => undefined }));
  expect(button("More approval options").getAttribute("aria-expanded")).toBe("false");
  expect(button("Allow for 30 days in this workspace")).toBeUndefined();
  await act(async () => button("More approval options").click());
  expect(host.textContent).toContain("Approve and remember this exact command in this folder");
  expect(button("Allow until this chat ends")).toBeDefined();
  expect(button("Allow for 30 days in this workspace")).toBeDefined();
  expect(host.textContent).not.toContain("1 hour");
  expect(loader.load).not.toHaveBeenCalled();
});
it.each([
  ["Allow until this chat ends", "session"],
  ["Allow for 30 days in this workspace", "workspace"],
])("%s approves and remembers the command once", async (label, scope) => {
  record = rememberableShell() as typeof record;
  api.fetchApproval.mockResolvedValue(record);
  const grant = {
    grantId: "grant-a",
    toolPattern: "shell.exec",
    decision: "allow",
    scope,
    scopeRef: scope === "workspace" ? "workspace-a" : "session-a",
    ...(scope === "workspace"
      ? { grantType: "ttl", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }
      : { grantType: "persistent" }),
  };
  chatApi.approveChatToolRepeatedly.mockReset().mockImplementation(async () => {
    record = { ...record, status: "approved" };
    api.fetchApproval.mockResolvedValue(record);
    return { approval: record, grant };
  });
  const onTemporaryGrantResolved = vi.fn();
  await act(async () => renderDirect({ inlineDangerReview: true, onTemporaryGrantResolved }));
  await act(async () => button("More approval options").click());
  await act(async () => {
    button(label).click();
    button(label).click();
  });
  await settleCode();
  await vi.waitFor(() => expect(chatApi.approveChatToolRepeatedly).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(chatApi.approveChatToolRepeatedly.mock.calls[0])).toContain(`"${scope}"`);
  await vi.waitFor(() => expect(onTemporaryGrantResolved).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(onTemporaryGrantResolved.mock.calls[0])).toContain("Approved and remembered");
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it("does not offer to remember a command that changed until it is reviewed again", async () => {
  record = rememberableShell() as typeof record;
  const props = { inlineDangerReview: true, onTemporaryGrantResolved: () => undefined };
  await act(async () => renderDirect(props));
  await act(async () => button("More approval options").click());
  expect(button("Allow until this chat ends")).toBeDefined();
  record = { ...record, preview: { ...record.preview, command: "pnpm deploy" } };
  await act(async () => renderDirect(props));
  await settleCode();
  await vi.waitFor(() => expect(button("Review danger approval")).toBeDefined());
  expect(button("Allow until this chat ends")).toBeUndefined();
  expect(button("Allow for 30 days in this workspace")).toBeUndefined();
  expect(button("More approval options")).toBeUndefined();
});
it("offers only one approval for a command that asks every time", async () => {
  record = rememberableShell(["risky_arguments"]) as typeof record;
  await act(async () => renderDirect({ inlineDangerReview: true, onTemporaryGrantResolved: () => undefined }));
  expect(host.textContent).toContain("GoatCitadel asks every time for this kind of command.");
  expect(button("More approval options")).toBeUndefined();
  expect(button("Approve once")).toBeDefined();
});
it("sends an early denial once", async () => {
  record = shellRecord();
  await act(async () => renderDirect({ inlineDangerReview: true }));
  const deny = button("Deny");
  await act(async () => {
    deny.click();
    deny.click();
  });
  await settleCode();
  await vi.waitFor(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "reject"));
});
it.each(["Approve once", "Deny"])("drops an early %s when the conversation changes during the import", async (name) => {
  record = shellRecord();
  const delayed = deferCode();
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await act(async () => button(name).click());
  await act(async () => renderDirect({ sessionId: "session-b", inlineDangerReview: true }));
  await act(async () => {
    delayed.resolve(undefined);
    await Promise.all([...bodyLoads]);
  });
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it.each(["Approve once", "Deny"])("drops an early %s when the connection is lost as its code arrives", async (name) => {
  record = shellRecord();
  const delayed = deferCode();
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await act(async () => button(name).click());
  // Both land in one commit: the decision bar mounts already paused.
  await act(async () => {
    delayed.resolve(undefined);
    await Promise.all([...bodyLoads]);
    renderDirect({ connectionLost: true, inlineDangerReview: true });
  });
  await settleCode();
  expect(button("Approve once")?.closest("fieldset")?.disabled).toBe(true);
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it("drops an early approval when the command changes during the import", async () => {
  record = shellRecord();
  const delayed = deferCode();
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await act(async () => button("Approve once").click());
  record = { ...record, preview: { command: "pnpm deploy" } };
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await act(async () => {
    delayed.resolve(undefined);
    await Promise.all([...bodyLoads]);
  });
  await vi.waitFor(() => expect(button("Review danger approval")).toBeDefined());
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it.each([
  ["Approve once", "approve"],
  ["Deny", "reject"],
])("keeps an early %s when only the explanation changes during the import", async (name, decision) => {
  record = { ...shellRecord(), explanationStatus: "pending" };
  const delayed = deferCode();
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await act(async () => button(name).click());
  record = {
    ...record,
    explanationStatus: "completed",
    explanation: { summary: "Runs tests", riskExplanation: "Low", generatedAt: "2026-10-01T00:00:05Z" },
  };
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await act(async () => {
    delayed.resolve(undefined);
    await Promise.all([...bodyLoads]);
  });
  await vi.waitFor(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", decision));
});
it("drops an early approval when only the payload changes during the import", async () => {
  record = shellRecord();
  const delayed = deferCode();
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await act(async () => button("Approve once").click());
  record = { ...record, payload: { ...record.payload, changed: true } };
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await act(async () => {
    delayed.resolve(undefined);
    await Promise.all([...bodyLoads]);
  });
  await settleCode();
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it("opens the full details of a shell command without deciding", async () => {
  record = shellRecord();
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await act(async () => button("More details").click());
  await settleCode();
  await vi.waitFor(() => expect(host.textContent).toContain("Action: Shell exec"));
  expect(button("Approve once")).toBeDefined();
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it("unfolds what a danger action would write before offering one click", async () => {
  record = {
    ...shellRecord(),
    kind: "fs.write",
    preview: { reviewKind: "content.operation", path: "notes.txt", newContent: "the exact new text" },
  };
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await settleCode();
  await vi.waitFor(() => expect(button("Approve once")).toBeDefined());
  const change = [...host.querySelectorAll("details")].find((item) => item.textContent?.includes("the exact new text"));
  expect(change?.open).toBe(true);
});
it("asks for a review again when the action changes while its card is open", async () => {
  record = shellRecord();
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await settleCode();
  await vi.waitFor(() => expect(button("Approve once")).toBeDefined());
  record = { ...record, preview: { command: "pnpm deploy" } };
  await act(async () => renderDirect({ inlineDangerReview: true }));
  expect(button("Approve once")).toBeUndefined();
  await act(async () => button("Review danger approval").click());
  expect(host.textContent).toContain("pnpm deploy");
  expect(button("Approve once")).toBeDefined();
});
it("keeps one click when only the background explanation arrives", async () => {
  record = { ...shellRecord(), explanationStatus: "pending" };
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await settleCode();
  await vi.waitFor(() => expect(button("Approve once")).toBeDefined());
  record = {
    ...record,
    explanationStatus: "completed",
    explanation: { summary: "Runs tests", riskExplanation: "Low", generatedAt: "2026-10-01T00:00:05Z" },
  };
  await act(async () => renderDirect({ inlineDangerReview: true }));
  expect(button("Approve once")).toBeDefined();
  expect(button("Review danger approval")).toBeUndefined();
});
it("asks for a review when the content is too long to show", async () => {
  record = {
    ...shellRecord(),
    kind: "fs.write",
    preview: { reviewKind: "content.operation", path: "big.txt", contentOmitted: true, summary: "Too long." },
  };
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await settleCode();
  await vi.waitFor(() => expect(button("Review danger approval")).toBeDefined());
  expect(button("Approve once")).toBeUndefined();
});
it("keeps the typed confirmation for a nuclear action", async () => {
  record = { ...shellRecord(), riskLevel: "nuclear" };
  await act(async () => renderDirect({ inlineDangerReview: true }));
  await settleCode();
  await vi.waitFor(() => expect(button("Review nuclear approval")).toBeDefined());
  expect(button("Approve once")).toBeUndefined();
});
it.each([{}, { outsideRootWrite: {} }, { outsideRootWrite: { kind: "outside_root_write", candidates: [] } }])(
  "keeps ordinary and malformed grant previews cold while ordinary decisions remain available %j",
  async (preview) => {
    record = { ...record, preview: { targets: ["safe-target.txt"], ...preview } };
    await act(async () => renderDirect());
    await act(async () => {
      expect(loader.load).toHaveBeenCalledOnce();
      await Promise.all([...bodyLoads]);
    });
    expect(button("Approve once")).toBeDefined();
    expect(grantLoads.count).toBe(0);
    expect(button("Deny")).toBeDefined();
    expect(api.resolveApproval).not.toHaveBeenCalled();
  },
);
it("pauses decisions while GoatCitadel is unreachable and resumes them by itself (U-CH-027)", async () => {
  await act(async () => renderDirect({ connectionLost: true }));
  await act(async () => {
    await Promise.all([...bodyLoads]);
  });
  expect(host.textContent).toContain(
    "GoatCitadel is unreachable, so this decision can't be sent. Approve and Deny come back when the connection returns.",
  );
  for (const label of ["Approve once", "Deny"]) {
    expect(button(label)?.closest("fieldset")?.disabled).toBe(true);
  }
  expect(host.querySelector("fieldset")?.getAttribute("aria-describedby")).toBeTruthy();
  await act(async () => renderDirect({ connectionLost: false }));
  expect(host.querySelector("fieldset")?.disabled).toBe(false);
  expect(host.querySelector("fieldset")?.hasAttribute("aria-describedby")).toBe(false);
  expect(host.textContent).not.toContain("GoatCitadel is unreachable");
  expect(button("Approve once")).toBeDefined();
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it("pauses the danger confirmation dialog opened before the connection dropped (U-CH-027)", async () => {
  record = { ...record, riskLevel: "danger", preview: { commands: ["pnpm test"] } };
  await act(async () => renderDirect());
  await act(async () => {
    await Promise.all([...bodyLoads]);
  });
  await vi.waitFor(() => expect(button("Review danger approval")).toBeDefined());
  // Load the dialog shell before testing the connection change inside the confirmation.
  const { preloadCockpitDialogRuntime } = await import("../../ui/Dialog");
  await preloadCockpitDialogRuntime();
  await act(async () => button("Review danger approval").click());
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(button("Approve once")).toBeDefined();
  expect(button("Approve once").disabled).toBe(false);
  await act(async () => renderDirect({ connectionLost: true }));
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(button("Approve once").disabled).toBe(true);
  expect(document.body.textContent).toContain("GoatCitadel is unreachable, so this decision can");
  await act(async () => renderDirect({ connectionLost: false }));
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(button("Approve once").disabled).toBe(false);
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it("loads grant code when current pending candidates are valid", async () => {
  record = {
    ...record,
    preview: {
      targets: ["C:/Scratch/report/out.txt"],
      outsideRootWrite: {
        kind: "outside_root_write",
        targets: ["C:/Scratch/report/out.txt"],
        candidates: [{ rootId: "owr_0123456789abcdef", path: "C:/Scratch/report" }],
        durations: ["15m", "1h", "8h"],
        defaultDuration: "1h",
      },
    },
  };
  await act(async () => renderDirect());
  await vi.waitFor(() => expect(host.textContent).toContain("Or approve and open a folder"));
  expect(grantLoads.count).toBe(1);
  expect(button("Deny")).toBeDefined();
});
it("does not import approval renderers or read an approval without a pending signal", async () => {
  await act(async () => renderBlockers({ approval: false, question: true }));
  expect(loader.load).not.toHaveBeenCalled();
  expect(api.fetchApproval).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Which direction?");
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it("preserves signal facts while the canonical GET is held and loads only pending decision code for the current record", async () => {
  const code = deferCode(),
    read = deferred<ApprovalRequest>();
  record = { ...record, preview: { targets: ["canonical-only-target.txt"] } };
  api.fetchApproval.mockImplementationOnce(() => read.promise);
  await act(async () => renderBlockers());
  await vi.waitFor(() => {
    expect(api.fetchApproval).toHaveBeenCalledExactlyOnceWith(record.approvalId, {
      workspaceId: "workspace-a",
      signal: expect.any(AbortSignal),
    });
  });
  expect(loader.load).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Current request");
  expect(host.textContent).toContain("Touches: safe-target.txt");
  expect(host.textContent).toContain("Exact preview");
  expect(host.textContent).toContain("Checking the current approval");
  expect(button("Approve once")).toBeUndefined();
  await act(async () => read.resolve(record));
  await vi.waitFor(() => expect(host.textContent).toContain("Loading approval controls"));
  expect(loader.load).toHaveBeenCalledExactlyOnceWith("decision");
  // Stream facts remain visible; full canonical review is still behind the missing code, so no decision is admitted.
  expect(host.textContent).not.toContain("canonical-only-target.txt");
  expect(host.querySelector('section[aria-label="Approval scope and consequences"]')).toBeNull();
  expect(api.resolveApproval).not.toHaveBeenCalled();
  await act(async () => {
    code.resolve();
    await import("./ChatApprovalRendererBody");
    await vi.dynamicImportSettled();
  });
  await vi.waitFor(() => expect(button("Approve once")?.disabled).toBe(false));
  const canonicalReview = host.querySelector('section[aria-label="Approval scope and consequences"]')!;
  expect(canonicalReview.textContent).toContain("canonical-only-target.txt");
  expect(canonicalReview.textContent).toContain(" · one linked conversation.");
  expect(canonicalReview.textContent).not.toContain("Scope: workspace workspace-a");
  expect(canonicalReview.textContent).toContain("Consequence:");
  // Hold the settled card's follow-on read. Chat refreshes once for the decision, then once more when the
  // follow-on outcome lands (#542); counting before that read settled made this test flaky.
  const followOn = deferred<{ approval: ApprovalRequest; effects: never[]; events: never[] }>();
  api.fetchApprovalReplay.mockImplementation(() => followOn.promise);
  await act(async () => {
    button("Approve once").click();
    await vi.dynamicImportSettled();
  });
  expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "approve");
  expect(api.fetchApproval).toHaveBeenCalledWith("approval-a", { workspaceId: "workspace-a" });
  expect(resolved).toHaveBeenCalledTimes(1);
  expect(host.textContent).not.toContain("Work completed");
  await act(async () => followOn.resolve({ approval: record, effects: [], events: [] }));
  await vi.waitFor(() => expect(resolved).toHaveBeenCalledTimes(2));
});
it.each([404, 401, 403, "foreign"] as const)(
  "keeps canonical %s records unavailable after code finishes",
  async (outcome) => {
    const code = deferCode();
    if (outcome === "foreign") api.fetchApproval.mockResolvedValue({ ...record, approvalId: "foreign-record" });
    else
      api.fetchApproval.mockRejectedValue(
        new ApiRequestError("fixture unavailable", {
          kind: "http",
          method: "GET",
          path: "/api/approvals/approval-a",
          status: outcome,
        }),
      );
    await act(async () => renderBlockers());
    // CH-02: a failed read and a missing record are distinct, and both keep Retry and Deny available.
    await vi.waitFor(() =>
      expect(host.textContent).toContain(
        outcome === 401 || outcome === 403 ? "The approval record couldn’t load" : "The approval record wasn’t found",
      ),
    );
    expect(button(outcome === 401 || outcome === 403 ? "Try again" : "Check again")).toBeDefined();
    expect(button("Deny")).toBeDefined();
    await act(async () => code.resolve());
    expect(button("Approve once")).toBeUndefined();
    expect(button("Review approval")).toBeUndefined();
    expect(api.resolveApproval).not.toHaveBeenCalled();
    const continuation = [...host.querySelectorAll("a")].find((link) => link.textContent === "Review in Inbox")!;
    expect(continuation).toBeDefined();
    const target = new URL(continuation.href);
    expect(target.pathname).toBe("/inbox");
    expect(target.searchParams.get("approvalId")).toBe("approval-a");
    expect(target.searchParams.get("workspaceId")).toBe("workspace-a");
    expect(target.searchParams.get("sessionId")).toBe("session-a");
    expect(target.searchParams.get("shell")).toBe("cockpit");
    expect(target.searchParams.has("shellScope")).toBe(false);
    expect(target.hash).toBe("#current");
  },
);
it.each(["caller-return", "access", "gateway", "workspace-return", "session-return", "record-return"])(
  "uses only the current canonical props and callback after %s during code loading",
  async (transition) => {
    const code = deferCode(),
      oldResolved = vi.fn(),
      otherResolved = vi.fn(),
      currentResolved = vi.fn();
    await act(async () => renderDirect({ onResolved: oldResolved }));
    await vi.waitFor(() => expect(loader.load).toHaveBeenCalledTimes(1));
    if (transition === "caller-return") identity.callerRevision += 2;
    if (transition === "access") identity.accessRevision++;
    if (transition === "gateway") identity.gateway = "http://gateway-b";
    if (transition.endsWith("-return") && transition !== "caller-return") {
      await act(async () =>
        renderDirect({
          workspaceId: transition === "workspace-return" ? "workspace-b" : "workspace-a",
          sessionId: transition === "session-return" ? "session-b" : "session-a",
          approval: transition === "record-return" ? makeRecord("approval-b") : record,
          onResolved: otherResolved,
        }),
      );
    }
    record = { ...record, preview: { targets: ["current-target.txt"] } };
    await act(async () => renderDirect({ onResolved: currentResolved }));
    const outside = host.querySelector<HTMLButtonElement>("#outside")!;
    outside.focus();
    await act(async () => code.resolve());
    await vi.waitFor(() => expect(button("Approve once")?.disabled).toBe(false));
    expect(host.textContent).toContain("current-target.txt");
    expect(document.activeElement).toBe(outside);
    await act(async () => button("Approve once").click());
    expect(oldResolved).not.toHaveBeenCalled();
    expect(otherResolved).not.toHaveBeenCalled();
    expect(currentResolved).toHaveBeenCalledTimes(1);
    expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "approve");
  },
);
it("discards an old-owner loading failure when no approval remains", async () => {
  const code = deferCode();
  await act(async () => renderBlockers({ question: true }));
  await vi.waitFor(() => expect(loader.load).toHaveBeenCalledTimes(1));
  identity.callerRevision += 2;
  await act(async () => renderBlockers({ approval: false, question: true }));
  await act(async () => code.reject(new Error("private fixture chunk path")));
  expect(host.textContent).not.toContain("could not load");
  expect(host.textContent).not.toContain("private fixture");
  expect(host.textContent).toContain("Which direction?");
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it("preserves the recorded decision while canonical follow-on code loads", async () => {
  const code = deferCode();
  record = { ...record, status: "approved" };
  api.fetchRuntimeLifecycle.mockResolvedValueOnce({
    approval: record,
    canonical: { approvalId: record.approvalId, runId: "original-run-a" },
    turns: [],
  });
  api.fetchDurableRun.mockResolvedValueOnce({
    runId: "original-run-a",
    workflowKey: "fixture.original",
    status: "running",
    payload: { workspaceId: "workspace-a" },
  });
  await act(async () => renderBlockers());
  await vi.waitFor(() => expect(host.textContent).toContain("Decision recorded"));
  expect(host.textContent).toContain("Loading follow-on work");
  expect(loader.load).toHaveBeenCalledExactlyOnceWith("settlement");
  expect(button("Approve once")).toBeUndefined();
  expect(api.fetchApprovalReplay).not.toHaveBeenCalled();
  await act(async () => code.resolve());
  await vi.waitFor(() =>
    expect(host.querySelector('section[aria-label="Decision and follow-on work"]')).not.toBeNull(),
  );
  await vi.waitFor(() => expect(api.fetchApprovalReplay).toHaveBeenCalledExactlyOnceWith("approval-a"));
  await vi.waitFor(() => expect(host.textContent).toContain("Original linked work"));
  expect(api.fetchDurableRun).toHaveBeenCalledExactlyOnceWith("original-run-a");
  expect(host.textContent).not.toContain("Work completed");
  expect(api.resolveApproval).not.toHaveBeenCalled();
});

it("ignores a pending chunk failure when the same approval has settled", async () => {
  const decision = deferCode();
  await act(async () => renderDirect());
  await vi.waitFor(() => expect(loader.load).toHaveBeenCalledExactlyOnceWith("decision"));
  const settlement = deferCode();
  record = { ...record, status: "approved" };
  await act(async () => renderDirect());
  await vi.waitFor(() => expect(loader.load).toHaveBeenNthCalledWith(2, "settlement"));
  await act(async () => decision.reject(new Error("old pending code failed")));
  expect(host.textContent).toContain("Decision recorded");
  expect(host.textContent).toContain("Loading follow-on work");
  expect(button("Reload app")).toBeUndefined();
  expect(button("Approve once")).toBeUndefined();
  await act(async () => settlement.resolve());
  await vi.waitFor(() => expect(api.fetchApprovalReplay).toHaveBeenCalledExactlyOnceWith("approval-a"));
  expect(api.resolveApproval).not.toHaveBeenCalled();
});

function dialog() {
  return document.querySelector<HTMLDivElement>('[role="dialog"]');
}
function dialogButton(label: string) {
  return [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label)!;
}
async function failedCode({ question = false, choice = false, secure = false } = {}) {
  const code = deferCode();
  await act(async () => renderBlockers({ question, choice, secure }));
  await vi.waitFor(() => expect(loader.load).toHaveBeenCalledTimes(1));
  await act(async () => code.reject(new TypeError("Failed to fetch dynamically imported module: fixture-only")));
  await vi.waitFor(() => expect(button("Reload app")).toBeDefined());
}
async function openReload() {
  const trigger = button("Reload app");
  trigger.focus();
  await act(async () => trigger.click());
  await vi.waitFor(() =>
    expect(dialog()?.textContent).toContain("Unsent question answers and unsaved edits may be lost"),
  );
  await vi.waitFor(() => expect(dialogButton("Cancel")).toBeDefined());
  return trigger;
}
it("exposes truthful code-load recovery without automatic reload, another import, decision or raw exception", async () => {
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
  await failedCode();
  expect(host.textContent).toContain("Approval details could not load");
  expect(host.textContent).not.toContain("fixture-only");
  expect(button("Retry approval details")).toBeUndefined();
  await openReload();
  expect(document.activeElement).toBe(dialogButton("Cancel"));
  expect(dialog()?.textContent).toContain("Reloading does not submit an answer or an approval decision");
  expect(reload).not.toHaveBeenCalled();
  expect(loader.load).toHaveBeenCalledTimes(1);
  expect(api.resolveApproval).not.toHaveBeenCalled();
});
it.each(["text", "choice", "secure"] as const)(
  "keeps the real %s question DOM and answer across reload Cancel and Escape",
  async (kind) => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    await failedCode({ question: true, choice: kind === "choice", secure: kind === "secure" });
    await vi.waitFor(() => expect(host.querySelector('form[aria-label="Pending question"]')).not.toBeNull());
    const form = host.querySelector<HTMLFormElement>('form[aria-label="Pending question"]')!;
    const input = form.querySelector<HTMLInputElement>(
      kind === "choice" ? 'input[value="right"]' : kind === "secure" ? 'input[type="password"]' : 'input[type="text"]',
    )!;
    await act(async () => {
      input.focus();
      if (kind === "choice") input.click();
      else {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "s".repeat(23));
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    const assertRetained = () => {
      expect(host.querySelector('form[aria-label="Pending question"]')).toBe(form);
      expect(input.isConnected).toBe(true);
      // Do not capture or print secure input material in failure diagnostics.
      expect(kind === "choice" ? input.checked : input.value.length).toBe(kind === "choice" ? true : 23);
      expect(submit).not.toHaveBeenCalled();
      expect(api.resolveApproval).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    };
    const trigger = await openReload();
    assertRetained();
    await act(async () => dialogButton("Cancel").click());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    assertRetained();
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    await openReload();
    await act(async () =>
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }),
      ),
    );
    await vi.waitFor(() => expect(dialog()).toBeNull());
    assertRetained();
    expect(loader.load).toHaveBeenCalledTimes(1);
    expect(button("Submit response").disabled).toBe(false);
  },
);
it("consumes explicit current-document consent once without submitting inputs, deciding or writing draft storage", async () => {
  vi.stubGlobal("localStorage", new Storage());
  vi.stubGlobal("sessionStorage", new Storage());
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
  await failedCode({ question: true, choice: true });
  await vi.waitFor(() => expect(host.querySelector('form[aria-label="Pending question"]')).not.toBeNull());
  const form = host.querySelector('form[aria-label="Pending question"]')!;
  await openReload();
  const confirm = dialogButton("Reload app");
  const localWrite = vi.spyOn(window.localStorage, "setItem"),
    sessionWrite = vi.spyOn(window.sessionStorage, "setItem");
  const url = window.location.href,
    state = window.history.state;
  await act(async () => {
    confirm.click();
    confirm.click();
  });
  expect(reload).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
  expect(api.resolveApproval).not.toHaveBeenCalled();
  expect(localWrite).not.toHaveBeenCalled();
  expect(sessionWrite).not.toHaveBeenCalled();
  expect(window.location.href).toBe(url);
  expect(window.history.state).toEqual(state);
  // The unit reload spy leaves this document in place; real reload/canonical recovery is a separate browser proof.
  expect(host.querySelector('form[aria-label="Pending question"]')).toBe(form);
});
it.each(["caller", "access", "gateway", "url", "history-aba"] as const)(
  "refuses a still-connected confirmation after uncommitted %s departure",
  async (departure) => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    await failedCode();
    await openReload();
    const confirm = dialogButton("Reload app");
    if (departure === "caller") identity.callerRevision += 2;
    if (departure === "access") identity.accessRevision++;
    if (departure === "gateway") identity.gateway = "http://gateway-b";
    if (departure === "url")
      window.history.replaceState(window.history.state, "", "/chat?sessionId=session-b&shell=cockpit");
    if (departure === "history-aba") navigation.revision += 2;
    expect(confirm.isConnected).toBe(true);
    await act(async () => confirm.click());
    expect(reload).not.toHaveBeenCalled();
    expect(api.resolveApproval).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  },
);
it.each(["caller-return", "workspace-return", "session-return", "record-return", "history-return"] as const)(
  "invalidates reload consent through committed %s and preserves outside focus",
  async (departure) => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    await failedCode();
    await openReload();
    const stale = dialogButton("Reload app");
    if (departure === "caller-return") identity.callerRevision += 2;
    if (departure === "history-return") {
      navigation.revision += 2;
      await act(async () => navigation.listeners.forEach((listener) => listener()));
    }
    if (departure === "workspace-return") identity.workspaceId = "workspace-b";
    if (departure === "record-return") record = makeRecord("approval-b");
    await act(async () => renderBlockers({ sessionId: departure === "session-return" ? "session-b" : "session-a" }));
    identity.workspaceId = "workspace-a";
    record = makeRecord();
    await act(async () => renderBlockers());
    const outside = host.querySelector<HTMLButtonElement>("#outside")!;
    outside.focus();
    await act(async () => stale.click());
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(outside);
    expect(reload).not.toHaveBeenCalled();
    expect(api.resolveApproval).not.toHaveBeenCalled();
  },
);
