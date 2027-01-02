import { describe, expect, it, vi } from "vitest";
import type {
  ChatCompletionRequest,
  ChatSendMessageRequest,
  ChatSessionPrefsRecord,
  CodeModeReadiness,
  ToolCatalogEntry,
  ToolPolicyActorContext,
} from "@goatcitadel/contracts";
import { HEARTBEAT_PERMISSION_PROFILE_ID, SCHEDULED_TURN_PERMISSION_PROFILE_ID } from "@goatcitadel/contracts";
import { CODE_MODE_REQUEST_PROMPT_LINE } from "./base-agent-system-prompt.js";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage } from "./chat-turn-agent-runner-test-fixtures.js";
import { prepareAgentChatTurn, type ChatTurnPrepHost } from "./chat-turn-prep-service.js";

// A delegated child's admission authority has its own suite; here it only has to let the child turn through.
vi.mock("./chat-local-delegation-authority.js", () => ({
  assertLocalDelegationTurnAuthority: vi.fn(async () => undefined),
}));

const CATALOG = ["fs.read", "docs.extract_text", "code_mode.request"];
const READY: CodeModeReadiness = { enabled: true, sandboxEnabled: true, sandboxSupported: true, canRun: true };
const UNSUPPORTED: CodeModeReadiness = {
  enabled: false,
  sandboxEnabled: false,
  sandboxSupported: false,
  canRun: false,
  reason: "sandbox_unsupported",
};

function createHost(readiness: CodeModeReadiness | "missing" | "throws") {
  let guidance: ChatCompletionRequest["messages"][number]["content"] | undefined;
  const historyOptions: Array<{ codeModeRequestEligible?: boolean } | undefined> = [];
  const prefs = {
    sessionId: "session-1",
    mode: "chat",
    planningMode: "off",
    providerId: "openai",
    model: "gpt-5.4-mini",
    webMode: "auto",
    memoryMode: "auto",
    thinkingLevel: "standard",
    toolAutonomy: "safe_auto",
    proactiveMode: "off",
    speedMode: "standard",
    subagentPolicy: "ask_when_useful",
    createdAt: "2026-10-31T00:00:00.000Z",
    updatedAt: "2026-10-31T00:00:00.000Z",
  } as ChatSessionPrefsRecord;
  const autonomy = { proactiveMode: "off", retrievalMode: "standard", reflectionMode: "off" };
  const meta = { sessionId: "session-1", workspaceId: "default", lifecycleStatus: "active" };
  const getCodeModeReadiness = vi.fn(async () => {
    if (readiness === "throws") throw new Error("readiness unavailable");
    return readiness as CodeModeReadiness;
  });
  const host = {
    storage: {
      chatSessionMeta: { get: vi.fn(() => meta), ensure: vi.fn(() => meta), patch: vi.fn() },
      chatAttachments: { listByIds: vi.fn(() => []) },
      agentNotes: { hasUsedNotes: async () => false },
      chatSessionPrefs: { ensure: vi.fn(() => prefs), patch: vi.fn(() => prefs) },
      chatSessionProjects: { get: vi.fn(() => undefined) },
      chatFanoutInvocations: { listActive: vi.fn(() => []) },
      chatSideChats: { getByChildSession: vi.fn(() => undefined) },
      chatSpecialistCandidates: { listAutoRoutable: vi.fn(() => []) },
      workspaces: { find: vi.fn(() => undefined) },
      systemSettings: { get: vi.fn(() => undefined) },
    },
    llmService: { getRuntimeConfig: vi.fn(() => ({ providers: [] })) },
    getSession: vi.fn(() => ({ sessionId: "session-1" })),
    ensureChatSessionRuntimeGrants: vi.fn(),
    maybeAutoTitleChatSession: vi.fn(),
    normalizeWorkspaceId: vi.fn((workspaceId?: string) => workspaceId ?? "default"),
    routeFromSession: vi.fn(() => ({ channel: "chat", account: "operator" })),
    ingestEvent: vi.fn(async () => undefined),
    patchSessionAutonomyPrefs: vi.fn(() => autonomy),
    ensureChatSessionModelDefaults: vi.fn(() => prefs),
    getSessionAutonomyPrefs: vi.fn(() => autonomy),
    buildDefaultChatPersonalityOverlay: vi.fn(() => undefined),
    resolveRuntimeGuidance: vi.fn(async () => ({
      workspaceId: "default",
      systemInstruction: "",
      globalFilesUsed: [],
      workspaceFilesUsed: [],
      truncated: false,
    })),
    resolveThreadKnowledgeContext: vi.fn(async () => ({ citations: [] })),
    loadChatTurnSessionState: vi.fn(async () => ({
      traces: [],
      tracesById: new Map(),
      messages: [],
      messagesById: new Map(),
      childrenByTurnId: new Map(),
      turnLineageById: new Map(),
    })),
    buildLlmMessagesFromBranchPath: vi.fn(
      async (
        _sessionId: string,
        _pathTurnIds: string[],
        _userMessage: unknown,
        options?: { guidanceSystemInstruction?: typeof guidance; codeModeRequestEligible?: boolean },
      ) => {
        guidance = options?.guidanceSystemInstruction;
        historyOptions.push(options);
        return [];
      },
    ),
    createChatCompletion: vi.fn(async () => ({ id: "completion-1", message: { role: "assistant", content: "" } })),
    isFeatureEnabled: vi.fn(() => false),
    resolveBasePromptCapabilityCatalog: vi.fn(async () => ({ toolNames: CATALOG })),
    ...(readiness === "missing" ? {} : { getCodeModeReadiness }),
  } as unknown as ChatTurnPrepHost;
  return {
    host,
    getCodeModeReadiness,
    historyOptions,
    readGuidance: () =>
      typeof guidance === "string"
        ? guidance
        : Array.isArray(guidance)
          ? guidance.map((block) => String((block as { text?: unknown }).text ?? "")).join("\n\n")
          : "",
  };
}

async function prepare(
  readiness: CodeModeReadiness | "missing" | "throws",
  request: Partial<ChatSendMessageRequest> & { policyContext?: ToolPolicyActorContext } = {},
) {
  const harness = createHost(readiness);
  await prepareAgentChatTurn(harness.host, "session-1", { content: "read the attached plan", ...request });
  return harness;
}

describe("prepareAgentChatTurn Code Mode tool catalog", () => {
  it("grounds the native reminder recovery in the live timer feature flag", async () => {
    for (const enabled of [true, false]) {
      const harness = createHost(READY);
      harness.host.isFeatureEnabled = vi.fn(async (flag) => flag === "chatTimersV1Enabled" && enabled);
      await prepareAgentChatTurn(harness.host, "session-1", { content: "set a five-minute reminder" });
      expect(harness.readGuidance().includes("/timer")).toBe(enabled);
    }
  });

  it("lists no Code Mode tool on a machine that cannot run the sandbox", async () => {
    const harness = await prepare(UNSUPPORTED, { authActorSource: "token" });
    const guidance = harness.readGuidance();

    expect(guidance).toContain("fs.read");
    expect(guidance).not.toContain("docs.extract_text");
    expect(guidance).not.toContain("code_mode.request");
    expect(guidance).not.toContain(CODE_MODE_REQUEST_PROMPT_LINE);
    expect(harness.historyOptions.every((options) => options?.codeModeRequestEligible === false)).toBe(true);
  });

  it("lists code_mode.request and its section on an operator Chat turn that can run Code Mode, never the script tools", async () => {
    const harness = await prepare(READY, { authActorSource: "token" });
    const guidance = harness.readGuidance();

    expect(guidance).toContain("code_mode.request");
    expect(guidance).toContain(CODE_MODE_REQUEST_PROMPT_LINE);
    expect(guidance).not.toContain("docs.");
    expect(harness.historyOptions.length).toBeGreaterThan(0);
    expect(harness.historyOptions.every((options) => options?.codeModeRequestEligible === true)).toBe(true);
  });

  it("leaves code_mode.request out of a delegated child turn", async () => {
    const harness = await prepare(READY, {
      authActorSource: "token",
      parentDelegationStepId: "step-1",
      policyRunId: "run-1",
      policyTaskId: "task-1",
    });
    const guidance = harness.readGuidance();

    expect(guidance).toContain("fs.read");
    expect(guidance).not.toContain("code_mode.request");
    expect(guidance).not.toContain("docs.extract_text");
    expect(harness.getCodeModeReadiness).not.toHaveBeenCalled();
  });

  it("leaves code_mode.request out of a scheduled turn", async () => {
    const harness = await prepare(READY, {
      authActorSource: "none",
      permissionProfileId: SCHEDULED_TURN_PERMISSION_PROFILE_ID,
    });

    expect(harness.readGuidance()).not.toContain("code_mode.request");
  });

  it("fails closed when readiness cannot be read", async () => {
    for (const readiness of ["missing", "throws"] as const) {
      const harness = await prepare(readiness, { authActorSource: "token" });
      const guidance = harness.readGuidance();

      expect(guidance).toContain("fs.read");
      expect(guidance).not.toContain("code_mode.request");
      expect(guidance).not.toContain("docs.extract_text");
      expect(harness.historyOptions.every((options) => options?.codeModeRequestEligible === false)).toBe(true);
    }
  });
});

/**
 * Turn preparation tells the model which tools it can call; the runner builds the step schema it is actually offered.
 * For every turn shape both drive, the two must agree on `code_mode.request`, or the prompt names a tool the step
 * never offers (or hides one it does).
 */
describe("code_mode.request eligibility parity between turn preparation and the runner", () => {
  const OFF: CodeModeReadiness = {
    enabled: false,
    sandboxEnabled: true,
    sandboxSupported: true,
    canRun: false,
    reason: "code_mode_off",
  };
  const delegated = { parentDelegationStepId: "step-1", policyRunId: "run-1", policyTaskId: "task-1" };
  type ParityRequest = Partial<ChatSendMessageRequest> & { policyContext?: ToolPolicyActorContext };
  type Row = { name: string; readiness: CodeModeReadiness; request: ParityRequest; expected: boolean };
  const rows: Row[] = [
    { name: "operator chat (token)", readiness: READY, request: { authActorSource: "token" }, expected: true },
    { name: "operator chat (no actor)", readiness: READY, request: {}, expected: true },
    { name: "operator turn-on path", readiness: OFF, request: { authActorSource: "loopback" }, expected: true },
    { name: "turn-on path without an operator", readiness: OFF, request: {}, expected: false },
    {
      name: "local Chat with authentication off",
      readiness: OFF,
      request: { authActorSource: "none" },
      expected: false,
    },
    { name: "turn-on path for an sse actor", readiness: OFF, request: { authActorSource: "sse" }, expected: false },
    {
      name: "operator actor only in the policy context",
      readiness: OFF,
      request: { policyContext: { authActorSource: "device" } },
      expected: true,
    },
    {
      name: "excluded actor only in the policy context",
      readiness: READY,
      request: { policyContext: { authActorSource: "companion" } },
      expected: false,
    },
    { name: "delegated child", readiness: READY, request: { authActorSource: "token", ...delegated }, expected: false },
    {
      name: "scheduled profile",
      readiness: READY,
      request: { authActorSource: "none", permissionProfileId: SCHEDULED_TURN_PERMISSION_PROFILE_ID },
      expected: false,
    },
    {
      name: "heartbeat profile",
      readiness: READY,
      request: { authActorSource: "none", permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID },
      expected: false,
    },
    ...(["companion", "a2a_peer", "mesh_node"] as const).map((authActorSource) => ({
      name: `excluded actor ${authActorSource}`,
      readiness: READY,
      request: { authActorSource },
      expected: false,
    })),
  ];

  async function runnerOffers(readiness: CodeModeReadiness, request: ParityRequest): Promise<boolean> {
    const catalog = ["fs.read", "code_mode.request"].map((toolName) => ({
      toolName,
      description: "Useful operation",
      category: "knowledge",
      pack: "core",
      riskLevel: "safe",
      requiresApproval: toolName === "code_mode.request",
      argSchema: { type: "object", properties: {} },
      examples: [],
    })) as ToolCatalogEntry[];
    const runner = new ChatTurnAgentRunner({
      storage: createMockStorage() as never,
      listToolCatalog: () => catalog,
      inspectToolAccess: vi.fn(async () => ({ allowed: true, requiresApproval: false, reasonCodes: [] })),
      getCodeModeReadiness: async () => readiness,
      createChatCompletion: vi.fn(),
      invokeTool: vi.fn(),
    });
    const content = "read the attached plan";
    const input: ChatTurnAgentRunnerInput = {
      sessionId: "session-1",
      turnId: "turn-1",
      userMessageId: "message-1",
      content,
      // Turn preparation always prepares a Chat turn (resolvePreparedTurnMode), so the runner it hands off to sees "chat".
      mode: "chat",
      providerId: "openai",
      model: "gpt-5.4-mini",
      webMode: "auto",
      memoryMode: "off",
      thinkingLevel: "standard",
      toolAutonomy: "safe_auto",
      historyMessages: [{ role: "user", content }],
      executionProfile: "standard",
      ...(request.authActorSource ? { authActorSource: request.authActorSource } : {}),
      ...(request.permissionProfileId ? { permissionProfileId: request.permissionProfileId } : {}),
      ...(request.parentDelegationStepId ? { parentDelegationStepId: request.parentDelegationStepId } : {}),
      ...(request.policyContext ? { policyContext: request.policyContext } : {}),
    };
    const schema = await runner.resolveCapabilityToolSchema(input);
    return schema.canonicalToModel.has("code_mode.request");
  }

  it.each(rows)("$name", async ({ readiness, request, expected }) => {
    const harness = await prepare(readiness, request);
    expect(harness.historyOptions.length).toBeGreaterThan(0);
    const prepEligible = harness.historyOptions[0]?.codeModeRequestEligible === true;
    if (readiness === OFF && request.authActorSource === "none") {
      expect(harness.readGuidance()).toContain("no authenticated operator who can approve");
    }
    expect(harness.historyOptions.every((options) => options?.codeModeRequestEligible === prepEligible)).toBe(true);

    const runnerEligible = await runnerOffers(readiness, request);

    expect({ prepEligible, runnerEligible }).toEqual({ prepEligible: expected, runnerEligible: expected });
  });
});
