import { describe, expect, it, vi } from "vitest";
import {
  HEARTBEAT_PERMISSION_PROFILE_ID,
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  type ChatToolRunRecord,
  type CodeModeReadiness,
  type ToolCatalogEntry,
} from "@goatcitadel/contracts";
import {
  ChatTurnAgentRunner,
  type ChatTurnAgentRunnerInput,
  type ResolvedChatTurnToolSchema,
} from "./chat-turn-agent-runner.js";
import { createMockStorage } from "./chat-turn-agent-runner-test-fixtures.js";
import { estimateSerializedProviderSchemaTokens } from "./chat-tool-schema-budget.js";
import {
  compactToolResultForTurn,
  extractPersistableToolArtifactContent,
  type PersistedToolArtifactSummary,
} from "./chat-agent-tool-result-compaction.js";

function input(content = "Help me choose a suitable capability"): ChatTurnAgentRunnerInput {
  return {
    sessionId: "session",
    turnId: "turn",
    userMessageId: "message",
    content,
    mode: "chat",
    providerId: "fixture",
    model: "fixture",
    webMode: "auto",
    memoryMode: "off",
    thinkingLevel: "standard",
    toolAutonomy: "safe_auto",
    historyMessages: [{ role: "user", content }],
    executionProfile: "standard",
  };
}
function tool(toolName: string, description = "Useful operation"): ToolCatalogEntry {
  return {
    toolName,
    description,
    category: "knowledge",
    pack: "core",
    riskLevel: "safe",
    requiresApproval: false,
    argSchema: { type: "object", properties: {} },
    examples: [],
  };
}
function harness(enabled = true, fixtureTools = 16) {
  const denied = new Set<string>();
  const catalog = [
    tool("capabilities.search"),
    tool("capabilities.describe"),
    tool("skills.read"),
    tool("time.now"),
    tool("browser.search"),
    ...Array.from({ length: fixtureTools }, (_, index) => tool(`fixture.tool_${String(index).padStart(2, "0")}`)),
  ];
  const inspectToolAccess = vi.fn(async ({ toolName }: { toolName: string }) => ({
    allowed: !denied.has(toolName),
    requiresApproval: toolName === "fixture.tool_15",
    reasonCodes: denied.has(toolName) ? ["explicit_deny"] : [],
  }));
  const observeToolSchemaSelection = vi.fn();
  const runner = new ChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () => catalog,
    boundedToolExposureV1Enabled: async () => enabled,
    inspectToolAccess,
    observeToolSchemaSelection,
    createChatCompletion: vi.fn(),
    invokeTool: vi.fn(),
  });
  return { runner, denied, catalog, inspectToolAccess, observeToolSchemaSelection };
}

function refreshWith(
  runner: ChatTurnAgentRunner,
  turn: ChatTurnAgentRunnerInput,
  schema: ResolvedChatTurnToolSchema,
  runs: ChatToolRunRecord[],
): Promise<void> {
  return (
    runner as unknown as {
      refreshDiscoveredToolSchema(
        input: ChatTurnAgentRunnerInput,
        schema: ResolvedChatTurnToolSchema,
        runs: readonly ChatToolRunRecord[],
      ): Promise<void>;
    }
  ).refreshDiscoveredToolSchema(turn, schema, runs);
}

function discoveryRun(toolRunId: string, toolName: string, nominated: string[]): ChatToolRunRecord {
  return {
    toolRunId,
    sessionId: "session",
    turnId: "turn",
    toolName,
    status: "executed",
    startedAt: new Date().toISOString(),
    result: { discoveryOnly: true, capabilities: nominated.map((name) => ({ kind: "tool", toolName: name })) },
  };
}

describe("ordinary Chat bounded tool exposure", () => {
  it("offers capabilities.describe with search only when exposure is bounded", async () => {
    const { runner } = harness();
    expect((await runner.resolveCapabilityToolSchema(input())).canonicalToModel.has("capabilities.describe")).toBe(
      true,
    );
    const { runner: unbounded } = harness(false);
    expect((await unbounded.resolveCapabilityToolSchema(input())).canonicalToModel.has("capabilities.describe")).toBe(
      false,
    );
  });

  it("describe after search keeps both nominations", async () => {
    const { runner } = harness();
    const turn = input();
    const schema = await runner.resolveCapabilityToolSchema(turn);
    expect(schema.canonicalToModel.has("fixture.tool_14")).toBe(false);
    expect(schema.canonicalToModel.has("fixture.tool_15")).toBe(false);
    await refreshWith(runner, turn, schema, [
      discoveryRun("search", "capabilities.search", ["fixture.tool_15"]),
      discoveryRun("describe", "capabilities.describe", ["fixture.tool_14"]),
    ]);
    expect(schema.canonicalToModel.has("fixture.tool_15")).toBe(true);
    expect(schema.canonicalToModel.has("fixture.tool_14")).toBe(true);
  });

  it("a resumed turn still hydrates from a stored, compacted describe run", async () => {
    const { runner } = harness();
    const turn = input();
    const schema = await runner.resolveCapabilityToolSchema(turn);
    expect(schema.canonicalToModel.has("fixture.tool_14")).toBe(false);
    const large = {
      discoveryOnly: true,
      toolId: "fixture.tool_14",
      schema: { type: "object", properties: { note: { type: "string", description: "x".repeat(13_000) } } },
      capabilities: [{ kind: "tool", capabilityId: "fixture.tool_14", title: "Tool", toolName: "fixture.tool_14" }],
    };
    const persistable = extractPersistableToolArtifactContent("capabilities.describe", large);
    expect(persistable?.compactMode).toBe("structured");
    const stored = compactToolResultForTurn(large, {
      artifactId: "artifact-describe",
      storageRelPath: "tool-artifacts/artifact-describe.json",
      byteLength: JSON.stringify(large).length,
      compactMode: "structured",
    } as PersistedToolArtifactSummary);
    // Resume rebuilds the schema from the turn's settled runs as storage holds them.
    await refreshWith(runner, turn, schema, [
      { ...discoveryRun("describe", "capabilities.describe", []), result: JSON.parse(JSON.stringify(stored)) },
    ]);
    expect(schema.canonicalToModel.has("fixture.tool_14")).toBe(true);
  });

  it("nomination does not grant access", async () => {
    const { runner, denied } = harness();
    const turn = input();
    const schema = await runner.resolveCapabilityToolSchema(turn);
    denied.add("fixture.tool_13");
    await refreshWith(runner, turn, schema, [
      discoveryRun("describe", "capabilities.describe", ["fixture.tool_13", "fixture.tool_12"]),
    ]);
    expect(schema.canonicalToModel.has("fixture.tool_13")).toBe(false);
    expect(schema.policyDecisions.find((decision) => decision.toolName === "fixture.tool_13")?.allowed).not.toBe(true);
    expect(schema.canonicalToModel.has("fixture.tool_12")).toBe(true);
    // Runs from another tool, an unexecuted run, or another turn nominate nothing.
    const fresh = await runner.resolveCapabilityToolSchema(turn);
    await refreshWith(runner, turn, fresh, [
      discoveryRun("other", "browser.search", ["fixture.tool_11"]),
      { ...discoveryRun("failed", "capabilities.describe", ["fixture.tool_10"]), status: "failed" },
      { ...discoveryRun("old", "capabilities.search", ["fixture.tool_09"]), turnId: "earlier" },
    ]);
    for (const name of ["fixture.tool_11", "fixture.tool_10", "fixture.tool_09"]) {
      expect(fresh.canonicalToModel.has(name), name).toBe(false);
    }
  });

  it("caps the turn's nominations at twenty-four in first-seen order", async () => {
    const { runner } = harness(true, 40);
    const turn = input();
    const schema = await runner.resolveCapabilityToolSchema(turn);
    const names = Array.from({ length: 30 }, (_, index) => `fixture.tool_${String(index + 4).padStart(2, "0")}`);
    await refreshWith(runner, turn, schema, [
      discoveryRun("a", "capabilities.search", names.slice(0, 15)),
      discoveryRun("b", "capabilities.search", names.slice(15, 30)),
    ]);
    for (const name of names.slice(0, 24)) expect(schema.canonicalToModel.has(name), name).toBe(true);
    for (const name of names.slice(24)) expect(schema.canonicalToModel.has(name), name).toBe(false);
  });

  it("selects eight actual schemas with essential discovery and retains opt-out behavior", async () => {
    const { runner, observeToolSchemaSelection } = harness();
    const schema = await runner.resolveCapabilityToolSchema(input());
    expect(schema.tools).toHaveLength(8);
    expect(schema.canonicalToModel.has("capabilities.search")).toBe(true);
    expect(schema.canonicalToModel.has("skills.read")).toBe(true);
    expect(schema.selectionDiagnostics?.estimatedSchemaTokens).toBe(
      estimateSerializedProviderSchemaTokens(schema.tools),
    );
    expect(observeToolSchemaSelection).toHaveBeenCalledOnce();
    const legacy = await harness(false).runner.resolveCapabilityToolSchema(input());
    expect(legacy.tools.length).toBeGreaterThan(8);
    expect(legacy.canonicalToModel.has("capabilities.search")).toBe(false);
    expect(legacy.selectionDiagnostics).toBeUndefined();
  });

  it("retains explicit tools beyond the soft cap and excludes current deny-wins removals", async () => {
    const { runner, denied } = harness();
    denied.add("fixture.tool_15");
    const schema = await runner.resolveCapabilityToolSchema(
      input(Array.from({ length: 16 }, (_, index) => `fixture.tool_${String(index).padStart(2, "0")}`).join(" ")),
    );
    expect(schema.tools.length).toBeGreaterThan(8);
    expect(schema.selectionDiagnostics?.exceededToolCap).toBe(true);
    expect(schema.canonicalToModel.has("fixture.tool_15")).toBe(false);
  });

  it("exposes scoped history tools for explicit recall from a fresh Chat", async () => {
    const { runner, denied, catalog } = harness();
    catalog.push(tool("session.search"), tool("session.history"));

    const recall = input("What did we decide about the Aurora rollout in an earlier chat?");
    const schema = await runner.resolveCapabilityToolSchema(recall);
    expect(schema.canonicalToModel.has("session.search")).toBe(true);
    expect(schema.canonicalToModel.has("session.history")).toBe(true);

    const previousWeek = await runner.resolveCapabilityToolSchema(input("What did we decide about Aurora last week?"));
    expect(previousWeek.canonicalToModel.has("session.search")).toBe(true);

    const currentWork = await runner.resolveCapabilityToolSchema(input("Help me decide how to roll out Aurora."));
    expect(currentWork.canonicalToModel.has("session.search")).toBe(false);

    // A passing mention is enough to offer the search, even beside other work.
    const mention = await runner.resolveCapabilityToolSchema(
      input("Use the format we agreed on and look up today's Aurora news."),
    );
    expect(mention.canonicalToModel.has("session.search")).toBe(true);
    expect(mention.canonicalToModel.has("session.history")).toBe(true);

    denied.add("session.search");
    const restricted = await runner.resolveCapabilityToolSchema(recall);
    expect(restricted.canonicalToModel.has("session.search")).toBe(false);
  });

  it("nominates deferred discovery tools only after a fresh policy pass, including resume", async () => {
    const { runner, denied, inspectToolAccess } = harness();
    const turn = input();
    const schema = await runner.resolveCapabilityToolSchema(turn);
    expect(schema.canonicalToModel.has("fixture.tool_15")).toBe(false);
    const refresh = (run: ChatToolRunRecord) => refreshWith(runner, turn, schema, [run]);
    const run: ChatToolRunRecord = {
      toolRunId: "search",
      sessionId: "session",
      turnId: "turn",
      toolName: "capabilities.search",
      status: "executed",
      startedAt: new Date().toISOString(),
      result: {
        discoveryOnly: true,
        capabilities: [
          { kind: "tool", toolName: "fixture.tool_15" },
          { kind: "tool", toolName: "unregistered.run" },
        ],
      },
    };
    await refresh(run);
    expect(schema.canonicalToModel.has("fixture.tool_15")).toBe(true);
    expect(schema.canonicalToModel.has("unregistered.run")).toBe(false);
    expect(schema.policyDecisions.find((entry) => entry.toolName === "fixture.tool_15")?.requiresApproval).toBe(true);
    denied.add("fixture.tool_15");
    const probesBefore = inspectToolAccess.mock.calls.length;
    await refresh(run);
    expect(inspectToolAccess.mock.calls.length).toBeGreaterThan(probesBefore);
    expect(schema.canonicalToModel.has("fixture.tool_15")).toBe(false);
    await refresh({ ...run, sessionId: "other" });
    expect(schema.canonicalToModel.has("fixture.tool_15")).toBe(false);
  });

  it("keeps quick-web and manual turns outside the new discovery exposure", async () => {
    const { runner } = harness();
    const quick = await runner.resolveCapabilityToolSchema({
      ...input("Find current weather"),
      executionProfile: "quick_web",
    });
    expect([...quick.canonicalToModel.keys()]).toEqual(["browser.search"]);
    expect(quick.selectionDiagnostics).toBeUndefined();
    expect((await runner.resolveCapabilityToolSchema({ ...input(), toolAutonomy: "manual" })).tools).toEqual([]);
  });
});

describe("code_mode.request exposure", () => {
  function codeModeHarness(readiness: CodeModeReadiness | undefined) {
    const catalog = [
      tool("capabilities.search"),
      tool("skills.read"),
      tool("time.now"),
      { ...tool("code_mode.request", "Ask the operator to run a short script"), requiresApproval: true },
      ...Array.from({ length: 16 }, (_, index) => tool(`fixture.tool_${String(index).padStart(2, "0")}`)),
    ];
    const getCodeModeReadiness = vi.fn(async () => readiness!);
    const runner = new ChatTurnAgentRunner({
      storage: createMockStorage() as never,
      listToolCatalog: () => catalog,
      boundedToolExposureV1Enabled: async () => true,
      inspectToolAccess: vi.fn(async ({ toolName }: { toolName: string }) => ({
        allowed: true,
        requiresApproval: toolName === "code_mode.request",
        reasonCodes: [],
      })),
      ...(readiness ? { getCodeModeReadiness } : {}),
      createChatCompletion: vi.fn(),
      invokeTool: vi.fn(),
    });
    return { runner, getCodeModeReadiness };
  }
  const ready: CodeModeReadiness = { enabled: true, sandboxEnabled: true, sandboxSupported: true, canRun: true };
  const off = (reason: NonNullable<CodeModeReadiness["reason"]>): CodeModeReadiness => ({
    enabled: reason !== "code_mode_off",
    sandboxEnabled: reason === "code_mode_off",
    sandboxSupported: reason !== "sandbox_unsupported",
    canRun: false,
    reason,
  });
  async function exposed(readiness: CodeModeReadiness | undefined, overrides: Partial<ChatTurnAgentRunnerInput> = {}) {
    const schema = await codeModeHarness(readiness).runner.resolveCapabilityToolSchema({ ...input(), ...overrides });
    return { schema, exposed: schema.canonicalToModel.has("code_mode.request") };
  }

  it("exposes code_mode.request as essential in chat when Code Mode can run or can be turned on", async () => {
    const whenReady = await exposed(ready);
    expect(whenReady.exposed).toBe(true);
    // Essentials count toward the cap, so the schema stays at eight.
    expect(whenReady.schema.tools).toHaveLength(8);
    expect((await exposed(off("code_mode_off"), { authActorSource: "loopback" })).exposed).toBe(true);
    expect((await exposed(off("sandbox_off"), { authActorSource: "token" })).exposed).toBe(true);
    expect((await exposed(ready, { authActorSource: "device" })).exposed).toBe(true);
  });

  it("keeps code_mode.request away from turns that cannot approve or run it", async () => {
    expect((await exposed(off("sandbox_unsupported"), { authActorSource: "loopback" })).exposed).toBe(false);
    expect((await exposed(off("code_mode_off"))).exposed).toBe(false);
    expect((await exposed(off("code_mode_off"), { authActorSource: "companion" })).exposed).toBe(false);
    expect((await exposed(ready, { authActorSource: "companion" })).exposed).toBe(false);
    expect((await exposed(ready, { authActorSource: "a2a_peer" })).exposed).toBe(false);
    expect((await exposed(ready, { parentDelegationStepId: "delegation-step-1" })).exposed).toBe(false);
    expect((await exposed(ready, { toolAutonomy: "manual" })).exposed).toBe(false);
    expect((await exposed(ready, { mode: "code" })).exposed).toBe(false);
    expect((await exposed(undefined)).exposed).toBe(false);
  });

  it("never offers the turn-on path on a machine that cannot run the sandbox", async () => {
    const unsupportedButOff: CodeModeReadiness = {
      enabled: false,
      sandboxEnabled: false,
      sandboxSupported: false,
      canRun: false,
      reason: "code_mode_off",
    };
    expect((await exposed(unsupportedButOff, { authActorSource: "loopback" })).exposed).toBe(false);
  });

  it("keeps code_mode.request away from server-only, scheduled, heartbeat and mesh turns", async () => {
    expect((await exposed(ready, { serverOnlyPosture: true })).exposed).toBe(false);
    expect((await exposed(ready, { permissionProfileId: SCHEDULED_TURN_PERMISSION_PROFILE_ID })).exposed).toBe(false);
    expect((await exposed(ready, { permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID })).exposed).toBe(false);
    expect((await exposed(ready, { authActorSource: "mesh_node" })).exposed).toBe(false);
  });

  it("does not offer code_mode.request when the readiness read fails", async () => {
    const { runner, getCodeModeReadiness } = codeModeHarness(ready);
    getCodeModeReadiness.mockRejectedValueOnce(new Error("readiness unavailable"));
    const schema = await runner.resolveCapabilityToolSchema({ ...input(), authActorSource: "loopback" });
    expect(schema.canonicalToModel.has("code_mode.request")).toBe(false);
  });

  it("reads Code Mode readiness once per tool schema", async () => {
    const { runner, getCodeModeReadiness } = codeModeHarness(ready);
    await runner.resolveCapabilityToolSchema(input());
    expect(getCodeModeReadiness).toHaveBeenCalledTimes(1);
  });
});
