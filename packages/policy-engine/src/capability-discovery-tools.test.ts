import { describe, expect, it, vi } from "vitest";
import { classifyToolEffectPotential, type ToolInvokeRequest, type ToolPolicyConfig } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { executeTool } from "./tool-executor.js";
import { createDefaultToolRegistry } from "./tool-registry.js";

const config = {
  profiles: {},
  tools: { profile: "minimal", allow: [], deny: [] },
  agents: {},
  sandbox: {
    writeJailRoots: [],
    readOnlyRoots: [],
    networkAllowlist: [],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
} as ToolPolicyConfig;
const request = (toolName: string, args: Record<string, unknown>): ToolInvokeRequest => ({
  toolName,
  args,
  sessionId: "session",
  agentId: "assistant",
});

describe("governed discovery/read tools", () => {
  it("registers trusted built-in read-only descriptors with no effect potential", () => {
    for (const name of ["capabilities.search", "capabilities.describe", "capabilities.explain", "skills.read"]) {
      const definition = createDefaultToolRegistry().get(name)!;
      expect(definition).toMatchObject({
        readOnly: true,
        deterministic: true,
        requiresApproval: false,
        riskLevel: "safe",
        codeModeAllowed: false,
      });
      expect(classifyToolEffectPotential({ ...definition, toolName: name, trustedBuiltin: true }).potential).toBe(
        "none",
      );
    }
  });

  it("fails closed without Gateway hooks and rejects model-supplied scope or excessive reads", async () => {
    const storage = {} as AsyncStorage;
    await expect(executeTool(request("capabilities.search", { query: "calendar" }), config, storage)).rejects.toThrow(
      /unavailable/,
    );
    await expect(executeTool(request("skills.read", { skillId: "bundled:test" }), config, storage)).rejects.toThrow(
      /unavailable/,
    );
    const searchCapabilities = vi.fn(async () => ({ discoveryOnly: true, capabilities: [] }));
    for (const args of [
      { query: "calendar", workspaceId: "other" },
      { query: "calendar", limit: 25 },
      { query: "calendar", additionalQueries: ["a", "b", "c", "d", "e", "f", "g", "h"] },
      { query: "x".repeat(513) },
    ]) {
      await expect(
        executeTool(request("capabilities.search", args), config, storage, { searchCapabilities }),
      ).rejects.toThrow(/bounded/);
    }
    expect(searchCapabilities).not.toHaveBeenCalled();
  });

  it("validates describe reads and fails closed without the Gateway hook", async () => {
    const req = request("capabilities.describe", { toolId: "browser.search" });
    await expect(executeTool(req, config, {} as AsyncStorage)).rejects.toThrow(/unavailable/);
    const describeCapability = vi.fn(async () => ({ discoveryOnly: true, toolId: "browser.search" }));
    expect(await executeTool(req, config, {} as AsyncStorage, { describeCapability })).toMatchObject({
      discoveryOnly: true,
    });
    expect(describeCapability).toHaveBeenCalledWith(req);
    for (const args of [{ toolId: "browser.search", workspaceId: "other" }, { toolId: "" }, {}]) {
      await expect(executeTool({ ...req, args }, config, {} as AsyncStorage, { describeCapability })).rejects.toThrow(
        /bounded/,
      );
    }
    expect(describeCapability).toHaveBeenCalledTimes(1);
  });

  it("forwards the server-bound invoke request to read-only owner hooks", async () => {
    const req = request("skills.read", { skillId: "bundled:test", relativePath: "guide.md" });
    const readSkill = vi.fn(async () => ({ content: "Read these instructions", permissionsGranted: false }));
    expect(await executeTool(req, config, {} as AsyncStorage, { readSkill })).toMatchObject({
      permissionsGranted: false,
    });
    expect(readSkill).toHaveBeenCalledWith(req);
    await expect(
      executeTool({ ...req, args: { ...req.args, activate: true } }, config, {} as AsyncStorage, { readSkill }),
    ).rejects.toThrow(/bounded/);
    expect(readSkill).toHaveBeenCalledTimes(1);
  });

  it("validates explanation reads and dispatches them without granting permissions", async () => {
    const req = request("capabilities.explain", { query: "Can you send email?", additionalTopics: ["Calendar reads"] });
    const explainCapabilities = vi.fn(async () => ({ informationalOnly: true, permissionsGranted: false }));
    await expect(executeTool(req, config, {} as AsyncStorage)).rejects.toThrow(/unavailable/);
    expect(await executeTool(req, config, {} as AsyncStorage, { explainCapabilities })).toMatchObject({
      permissionsGranted: false,
    });
    expect(explainCapabilities).toHaveBeenCalledWith(req);
    for (const args of [
      { query: "email", workspaceId: "other" },
      { query: "email", limit: 6 },
      { query: " " },
      { query: "email", additionalTopics: ["one", 2] },
    ]) {
      await expect(executeTool({ ...req, args }, config, {} as AsyncStorage, { explainCapabilities })).rejects.toThrow(
        /bounded/,
      );
    }
    expect(explainCapabilities).toHaveBeenCalledTimes(1);
  });
});
