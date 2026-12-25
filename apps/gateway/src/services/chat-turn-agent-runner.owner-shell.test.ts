import { describe, expect, it, vi } from "vitest";
import type { ToolAccessEvaluateRequest, ToolCatalogEntry } from "@goatcitadel/contracts";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage } from "./chat-turn-agent-runner-test-fixtures.js";

const SHELL_TOOLS = ["shell.exec", "shell.exec_background", "shell.background_output"];

function tool(toolName: string): ToolCatalogEntry {
  const shell = toolName.startsWith("shell.exec");
  return {
    toolName,
    description: "Useful operation",
    category: toolName.startsWith("shell.") ? "shell" : "knowledge",
    pack: "core",
    riskLevel: shell ? "danger" : "safe",
    requiresApproval: shell,
    argSchema: { type: "object", properties: {} },
    examples: [],
  };
}

const input: ChatTurnAgentRunnerInput = {
  sessionId: "session",
  turnId: "turn",
  userMessageId: "message",
  content: "Help me choose a suitable capability",
  mode: "chat",
  providerId: "fixture",
  model: "fixture",
  webMode: "auto",
  memoryMode: "off",
  thinkingLevel: "standard",
  toolAutonomy: "safe_auto",
  historyMessages: [{ role: "user", content: "Help me choose a suitable capability" }],
  executionProfile: "standard",
};

async function exposedShellTools(allowed: readonly string[]) {
  const names = ["capabilities.search", "skills.read", "time.now", ...SHELL_TOOLS];
  const catalog = [...names, ...Array.from({ length: 16 }, (_, index) => `fixture.tool_${index}`)].map(tool);
  const inspectToolAccess = vi.fn(
    async (request: Pick<ToolAccessEvaluateRequest, "toolName" | "turnId" | "admittedTurnId">) => {
      const { toolName } = request;
      // As the Gateway does: without the admitted turn it cannot tell whose turn this is, and refuses.
      const ownTurn = (request.turnId ?? request.admittedTurnId) === input.turnId;
      const denied = SHELL_TOOLS.includes(toolName) && !(ownTurn && allowed.includes(toolName));
      const asks = toolName.startsWith("shell.exec") && !denied;
      return {
        allowed: !denied,
        requiresApproval: asks,
        reasonCodes: denied ? ["policy_deny"] : asks ? ["allowed", "owner_chat_shell_requires_approval"] : ["allowed"],
      };
    },
  );
  const runner = new ChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () => catalog,
    boundedToolExposureV1Enabled: async () => true,
    inspectToolAccess,
    createChatCompletion: vi.fn(),
    invokeTool: vi.fn(),
  });
  const schema = await runner.resolveCapabilityToolSchema(input);
  return SHELL_TOOLS.filter((name) => schema.canonicalToModel.has(name));
}

describe("shell tools the owner switched on", () => {
  it("are always offered, with the reader for background output", async () => {
    expect(await exposedShellTools(SHELL_TOOLS)).toEqual(SHELL_TOOLS);
  });

  it("are not offered while policy denies them", async () => {
    expect(await exposedShellTools([])).toEqual([]);
  });

  it("leave out the reader when no background command can start", async () => {
    expect(await exposedShellTools(["shell.exec", "shell.background_output"])).toEqual(["shell.exec"]);
  });
});
