import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  HEARTBEAT_PERMISSION_PROFILE_ID,
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  type ChatCompletionMessage,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatToolRunRecord,
  type ToolCatalogEntry,
  type ToolInvokeResult,
} from "@goatcitadel/contracts";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage, namedToolCallCompletion } from "./chat-turn-agent-runner-test-fixtures.js";
import { compactToolResultForTurn, type PersistedToolArtifactSummary } from "./chat-agent-tool-result-compaction.js";
import { attachToolReferences } from "./chat-tool-references.js";

function tool(toolName: string): ToolCatalogEntry {
  return {
    toolName,
    description: `Run ${toolName}`,
    category: "knowledge",
    pack: "core",
    riskLevel: "safe",
    requiresApproval: false,
    argSchema: { type: "object", properties: {} },
    examples: [],
  };
}

const CORE = ["capabilities.search", "capabilities.describe", "skills.read"];
const FIXTURES = Array.from({ length: 16 }, (_, index) => `fixture.tool_${String(index).padStart(2, "0")}`);

function turnInput(content: string, overrides: Partial<ChatTurnAgentRunnerInput> = {}): ChatTurnAgentRunnerInput {
  return {
    sessionId: "session",
    turnId: overrides.turnId ?? randomUUID(),
    userMessageId: "message",
    content,
    mode: "chat",
    providerId: "anthropic",
    model: "claude-sonnet-5-5",
    webMode: "off",
    memoryMode: "off",
    thinkingLevel: "off",
    toolAutonomy: "safe_auto",
    retrievalMode: "standard",
    historyMessages: [{ role: "user", content }],
    ...overrides,
  };
}

const finalAnswer: ChatCompletionResponse = {
  model: "claude-sonnet-5-5",
  choices: [{ index: 0, message: { role: "assistant", content: "Done." } }],
};

function discoveryResult(names: string[]): Record<string, unknown> {
  return {
    discoveryOnly: true,
    capabilities: names.map((name) => ({ kind: "tool", capabilityId: name, toolName: name })),
  };
}

function harness(options: {
  steps: ChatCompletionResponse[];
  nominated?: string[];
  denied?: string[];
  needsApproval?: string[];
  extraTools?: string[];
  deferred?: boolean;
  storage?: ReturnType<typeof createMockStorage>;
  deniedWhen?: (toolName: string) => boolean;
  onFirstCompletion?: () => void;
}) {
  const staticDenied = new Set(options.denied ?? []);
  const isDenied = (name: string) => staticDenied.has(name) || options.deniedWhen?.(name) === true;
  const requests: ChatCompletionRequest[] = [];
  const createChatCompletion = vi.fn(async (request: ChatCompletionRequest) => {
    requests.push(structuredClone({ ...request, signal: undefined }));
    if (requests.length === 1) options.onFirstCompletion?.();
    return options.steps[requests.length - 1] ?? finalAnswer;
  });
  const invokeTool = vi.fn(
    async ({ toolName }: { toolName: string }): Promise<ToolInvokeResult> => ({
      outcome: "executed",
      policyReason: "allowed",
      auditEventId: `audit-${toolName}`,
      result: toolName.startsWith("capabilities.") ? discoveryResult(options.nominated ?? []) : { ok: true },
    }),
  );
  const runner = new ChatTurnAgentRunner({
    storage: (options.storage ?? createMockStorage()) as never,
    listToolCatalog: () => [...CORE, ...FIXTURES, ...(options.extraTools ?? [])].map(tool),
    boundedToolExposureV1Enabled: async () => true,
    inspectToolAccess: async ({ toolName }: { toolName: string }) => ({
      allowed: !isDenied(toolName),
      requiresApproval: options.needsApproval?.includes(toolName) ?? false,
      reasonCodes: isDenied(toolName) ? ["explicit_deny"] : [],
    }),
    deferredToolLoading: () => options.deferred ?? true,
    createChatCompletion,
    invokeTool,
  });
  return { runner, requests, invokeTool };
}

function toolMessage(request: ChatCompletionRequest, toolCallId: string): ChatCompletionMessage | undefined {
  return request.messages.find((message) => message.role === "tool" && message.tool_call_id === toolCallId);
}

function references(message: ChatCompletionMessage | undefined): string[] {
  return Array.isArray(message?.content)
    ? message.content.filter((block) => block.type === "tool_reference").map((block) => String(block.tool_name))
    : [];
}

function toolName(definition: Record<string, unknown>): string {
  return String((definition.function as { name?: unknown } | undefined)?.name ?? definition.name);
}

describe("deferred tool loading on native Anthropic", () => {
  it("deferred mode keeps tools identical across steps", async () => {
    const { runner, requests, invokeTool } = harness({
      nominated: ["fixture.tool_15"],
      steps: [
        namedToolCallCompletion("capabilities.search", { query: "fixture fifteen" }),
        namedToolCallCompletion("fixture.tool_15", {}),
        finalAnswer,
      ],
    });
    await runner.run(turnInput("Help me choose a suitable capability"));

    expect(requests).toHaveLength(3);
    // Every step that offers tools offers the same list; a closing synthesis pass offers none and so loads none.
    const withTools = requests.filter((request) => (request.tools?.length ?? 0) > 0);
    expect(withTools.length).toBeGreaterThanOrEqual(2);
    expect(new Set(withTools.map((request) => JSON.stringify(request.tools))).size).toBe(1);
    for (const request of requests.filter((candidate) => !candidate.tools?.length)) {
      expect(JSON.stringify(request.messages)).not.toContain("tool_reference");
    }
    const tools = withTools[0]!.tools!;
    // Sorted by canonical name. The bounded selection (with the discovery core) loads up front; every other
    // allowed tool, including the one search later nominates, is deferred.
    expect(tools.map(toolName)).toEqual([...tools.map(toolName)].sort());
    const loaded = tools.filter((definition) => definition.defer_loading !== true).map(toolName);
    expect(loaded).toEqual(expect.arrayContaining(["capabilities_search", "capabilities_describe", "skills_read"]));
    expect(tools).toHaveLength(CORE.length + FIXTURES.length);
    expect(loaded).not.toContain("fixture_tool_15");
    // The search result loads the nominated tool by reference, and the model can then call it.
    expect(references(toolMessage(requests[1]!, "call-capabilities-search-1"))).toEqual(["fixture_tool_15"]);
    expect(invokeTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: "fixture.tool_15" }));
  });

  it("search result carries tool_reference blocks for nominated allowed tools only", async () => {
    const { runner, requests } = harness({
      // A denied tool, an already-loaded core tool and an unregistered name are never referenced.
      nominated: [
        "fixture.tool_13",
        "capabilities.describe",
        "unregistered.tool",
        "fixture.tool_15",
        "fixture.tool_14",
      ],
      denied: ["fixture.tool_13"],
      steps: [namedToolCallCompletion("capabilities.search", { query: "anything" }), finalAnswer],
    });
    await runner.run(turnInput("Help me choose a suitable capability"));

    const message = toolMessage(requests[1]!, "call-capabilities-search-1");
    expect(references(message)).toEqual(["fixture_tool_15", "fixture_tool_14"]);
    // The JSON text the model already read stays the first block.
    expect(Array.isArray(message?.content) && message.content[0]).toMatchObject({ type: "text" });
    expect(JSON.stringify(requests[1]!.tools)).not.toContain("fixture_tool_13");
  });

  it("a tool loaded on step one stays callable after search nominates several deferred tools", async () => {
    const { runner, requests, invokeTool } = harness({
      nominated: ["fixture.tool_12", "fixture.tool_13", "fixture.tool_14", "fixture.tool_15"],
      steps: [
        namedToolCallCompletion("capabilities.search", { query: "anything" }),
        namedToolCallCompletion("fixture.tool_04", {}),
        finalAnswer,
      ],
    });
    await runner.run(turnInput("Help me choose a suitable capability"));

    const loadedOnStepOne = requests[0]!.tools!.filter((definition) => definition.defer_loading !== true).map(toolName);
    expect(loadedOnStepOne).toContain("fixture_tool_04");
    expect(invokeTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: "fixture.tool_04" }));
  });

  it("a nominated tool that policy denies after step one gets no reference and cannot run", async () => {
    let denyLater = false;
    const { runner, requests, invokeTool } = harness({
      nominated: ["fixture.tool_15"],
      deniedWhen: (name) => denyLater && name === "fixture.tool_15",
      onFirstCompletion: () => {
        denyLater = true;
      },
      steps: [
        namedToolCallCompletion("capabilities.search", { query: "anything" }),
        namedToolCallCompletion("fixture.tool_15", {}),
        finalAnswer,
      ],
    });
    await runner.run(turnInput("Help me choose a suitable capability"));

    expect(references(toolMessage(requests[1]!, "call-capabilities-search-1"))).toEqual([]);
    expect(invokeTool).not.toHaveBeenCalledWith(expect.objectContaining({ toolName: "fixture.tool_15" }));
  });

  it("a deferred tool not yet referenced cannot be called", async () => {
    const { runner, invokeTool } = harness({
      steps: [namedToolCallCompletion("fixture.tool_05", {}), finalAnswer],
    });
    await runner.run(turnInput("Help me choose a suitable capability"));
    expect(invokeTool).not.toHaveBeenCalledWith(expect.objectContaining({ toolName: "fixture.tool_05" }));
  });

  it("resume rebuilds the references from a stored, compacted describe run", async () => {
    const storage = createMockStorage() as ReturnType<typeof createMockStorage> & {
      chatToolRuns: { create(run: ChatToolRunRecord): ChatToolRunRecord };
    };
    const turnId = randomUUID();
    const large = {
      ...discoveryResult(["fixture.tool_14"]),
      toolId: "fixture.tool_14",
      schema: { type: "object", properties: { note: { type: "string", description: "x".repeat(13_000) } } },
    };
    const stored = compactToolResultForTurn(large, {
      artifactId: "artifact-describe",
      storageRelPath: "tool-artifacts/artifact-describe.json",
      byteLength: JSON.stringify(large).length,
      compactMode: "structured",
    } as PersistedToolArtifactSummary);
    storage.chatToolRuns.create({
      toolRunId: "describe-run",
      sessionId: "session",
      turnId,
      toolName: "capabilities.describe",
      status: "executed",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      args: { toolId: "fixture.tool_14" },
      result: JSON.parse(JSON.stringify(stored)),
    });
    const { runner, requests } = harness({ storage, steps: [finalAnswer] });
    await runner.run(turnInput("Help me choose a suitable capability", { turnId }));

    const replayed = requests[0]!.messages.find((message) => message.role === "tool" && references(message).length > 0);
    expect(references(replayed)).toEqual(["fixture_tool_14"]);
  });

  it("non-Anthropic provider gets the #888 schema unchanged", async () => {
    const deferred = harness({ deferred: false, steps: [finalAnswer] });
    await deferred.runner.run(turnInput("Help me choose a suitable capability"));
    const plain = new ChatTurnAgentRunner({
      storage: createMockStorage() as never,
      listToolCatalog: () => [...CORE, ...FIXTURES].map(tool),
      boundedToolExposureV1Enabled: async () => true,
      inspectToolAccess: async () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
      createChatCompletion: vi.fn(async () => finalAnswer),
      invokeTool: vi.fn(),
    });
    const schema = await plain.resolveCapabilityToolSchema(turnInput("Help me choose a suitable capability"));
    expect(deferred.requests[0]!.tools).toEqual(schema.tools);
    expect(JSON.stringify(deferred.requests[0]!.tools)).not.toContain("defer_loading");
  });
});

describe("deferred tool loading on scheduled turns", () => {
  const scheduled = (overrides: Partial<ChatTurnAgentRunnerInput> = {}) =>
    turnInput("Prepare the weekly summary", {
      permissionProfileId: SCHEDULED_TURN_PERMISSION_PROFILE_ID,
      ...overrides,
    });
  const deferredNames = (tools: ReadonlyArray<Record<string, unknown>>) =>
    tools.filter((definition) => definition.defer_loading === true).map(toolName);
  const FULL_LIST = FIXTURES.map((name) => name.replace(".", "_"));

  it("defers outside the bounded selection, loads a found tool by reference and keeps the list fixed", async () => {
    const { runner, requests, invokeTool } = harness({
      nominated: ["fixture.tool_15"],
      steps: [
        namedToolCallCompletion("capabilities.search", { query: "fixture fifteen" }),
        namedToolCallCompletion("fixture.tool_15", {}),
        finalAnswer,
      ],
    });
    await runner.run(scheduled());

    const withTools = requests.filter((request) => (request.tools?.length ?? 0) > 0);
    expect(withTools.length).toBeGreaterThanOrEqual(2);
    expect(new Set(withTools.map((request) => JSON.stringify(request.tools))).size).toBe(1);
    const tools = withTools[0]!.tools!;
    // Every tool the turn had before, plus search and describe; skills.read is not added to scheduled turns.
    expect(tools.map(toolName)).toEqual(["capabilities_describe", "capabilities_search", ...FULL_LIST]);
    expect(deferredNames(tools)).toContain("fixture_tool_15");
    expect(deferredNames(tools)).not.toContain("capabilities_search");
    expect(references(toolMessage(requests[1]!, "call-capabilities-search-1"))).toEqual(["fixture_tool_15"]);
    expect(invokeTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: "fixture.tool_15" }));
  });

  it.each(["schedule.manage", "agent.fanout", "fixture.tool_13"])(
    "never offers, references or runs %s",
    async (blocked) => {
      const { runner, requests, invokeTool } = harness({
        extraTools: ["schedule.manage", "agent.fanout"],
        nominated: [blocked],
        denied: ["fixture.tool_13"],
        steps: [
          namedToolCallCompletion("capabilities.search", { query: "anything" }),
          namedToolCallCompletion(blocked, {}),
          finalAnswer,
        ],
      });
      await runner.run(scheduled({ subagentPolicy: "auto_when_useful" }));

      expect(requests[0]!.tools!.map(toolName)).toContain("capabilities_search");
      expect(requests[0]!.tools!.map(toolName)).not.toContain(blocked.replace(".", "_"));
      expect(references(toolMessage(requests[1]!, "call-capabilities-search-1"))).toEqual([]);
      expect(invokeTool).not.toHaveBeenCalledWith(expect.objectContaining({ toolName: blocked }));
    },
  );

  it.each([
    ["search needs approval", { needsApproval: ["capabilities.search"] }],
    ["describe needs approval", { needsApproval: ["capabilities.describe"] }],
    ["search is denied", { denied: ["capabilities.search"] }],
    ["describe is denied", { denied: ["capabilities.describe"] }],
    ["the provider does not take deferred tools", { deferred: false }],
  ])("keeps the full list and offers no discovery when %s", async (_label, options) => {
    const { runner } = harness({ steps: [], ...options });
    const schema = await runner.resolveCapabilityToolSchema(scheduled());
    expect(schema.tools.map(toolName).sort()).toEqual(FULL_LIST);
    expect(deferredNames(schema.tools)).toEqual([]);
    expect(schema.deferredLoading).toBeUndefined();
    expect(schema.selectionDiagnostics).toBeUndefined();
    expect(schema.policyDecisions.map((decision) => decision.toolName).sort()).toEqual(FIXTURES);
  });

  it("still runs a found tool, on the same list, when policy stops allowing describe mid-turn", async () => {
    let flipped = false;
    const { runner, requests, invokeTool } = harness({
      nominated: ["fixture.tool_15"],
      deniedWhen: (name) => flipped && name === "capabilities.describe",
      onFirstCompletion: () => {
        flipped = true;
      },
      steps: [
        namedToolCallCompletion("capabilities.search", { query: "fixture fifteen" }),
        namedToolCallCompletion("fixture.tool_15", {}),
        finalAnswer,
      ],
    });
    await runner.run(scheduled());

    expect(requests[1]!.tools).toEqual(requests[0]!.tools);
    expect(references(toolMessage(requests[1]!, "call-capabilities-search-1"))).toEqual(["fixture_tool_15"]);
    expect(invokeTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: "fixture.tool_15" }));
  });

  it("leaves heartbeat turns as they are", async () => {
    const { runner } = harness({ steps: [] });
    const schema = await runner.resolveCapabilityToolSchema(
      scheduled({ permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID }),
    );
    expect(schema.tools.map(toolName).sort()).toEqual(FULL_LIST);
    expect(schema.deferredLoading).toBeUndefined();
  });
});

describe("attachToolReferences", () => {
  const messages: ChatCompletionMessage[] = [
    { role: "user", content: "hi" },
    { role: "tool", tool_call_id: "search-1", content: '{"discoveryOnly":true}' },
    { role: "tool", tool_call_id: "other", content: '{"ok":true}' },
  ];

  it("name collision uses the provider name", () => {
    const out = attachToolReferences(messages, new Map([["search-1", ["fixture_alpha", "fixture.alpha"]]]), {
      canonicalToModel: new Map([
        ["fixture_alpha", "fixture_alpha"],
        ["fixture.alpha", "fixture_alpha_2"],
      ]),
      deferredCanonicalNames: new Set(["fixture_alpha", "fixture.alpha"]),
    });
    expect(references(out[1])).toEqual(["fixture_alpha", "fixture_alpha_2"]);
    expect(out[2]).toBe(messages[2]);
    expect(out[0]).toBe(messages[0]);
  });

  it("caps references at eight per turn in first-seen order and leaves messages without any alone", () => {
    const names = Array.from({ length: 10 }, (_, index) => `t.${index}`);
    const schema = {
      canonicalToModel: new Map(names.map((name) => [name, name.replace(".", "_")])),
      deferredCanonicalNames: new Set(names),
    };
    const out = attachToolReferences(
      [...messages, { role: "tool", tool_call_id: "search-2", content: "{}" }],
      new Map([
        ["search-1", names.slice(0, 6)],
        ["search-2", names.slice(4)],
      ]),
      schema,
    );
    expect(references(out[1])).toEqual(names.slice(0, 6).map((name) => name.replace(".", "_")));
    expect(references(out[3])).toEqual(["t_6", "t_7"]);
    const none = attachToolReferences(messages, new Map([["search-1", ["not.allowed"]]]), schema);
    expect(none[1]).toBe(messages[1]);
  });
});
