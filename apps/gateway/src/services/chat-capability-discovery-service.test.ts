import { describe, expect, it, vi } from "vitest";
import type {
  CapabilityCatalogEntry,
  ChatSessionRecord,
  ChatTurnCapabilityProfileRecord,
  ToolCatalogEntry,
  ToolInvokeRequest,
} from "@goatcitadel/contracts";
import { ChatCapabilityDiscoveryService } from "./chat-capability-discovery-service.js";

const tool = (toolName: string, summary: string): CapabilityCatalogEntry => ({
  capabilityId: toolName,
  title: toolName,
  summary,
  kind: "tool",
  category: "built_in",
  callable: true,
  toolName,
});
const registered = (toolName: string, overrides: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry =>
  ({
    toolName,
    category: "knowledge",
    riskLevel: "safe",
    requiresApproval: false,
    description: `${toolName} description`,
    argSchema: { type: "object", properties: { when: { type: "string", description: "Calendar day" } } },
    ...overrides,
  }) as ToolCatalogEntry;

function fixture() {
  const session = { sessionId: "session-1", workspaceId: "workspace-1" } as ChatSessionRecord;
  const entry = tool("calendar.read", "Calendar events");
  const denied = new Set<string>();
  const host = {
    requireEnabled: vi.fn(async () => undefined),
    requireSession: vi.fn(async () => session),
    listCatalog: vi.fn(async (): Promise<CapabilityCatalogEntry[]> => [entry]),
    listSkills: vi.fn(async () => []),
    limitSkills: vi.fn((): unknown => host),
    listLifecycle: vi.fn(async () => []),
    recordSkillUse: vi.fn(async () => undefined),
    listToolCatalog: vi.fn((): ToolCatalogEntry[] => [
      registered("calendar.read"),
      registered("calendar.write", { riskLevel: "caution", requiresApproval: true }),
      registered("shell.exec", { riskLevel: "danger" }),
    ]),
    inspectToolAccess: vi.fn(async ({ toolName }: { toolName: string }) => ({
      allowed: !denied.has(toolName),
      requiresApproval: toolName === "calendar.write",
      reasonCodes: [],
    })),
    getTurnProfile: vi.fn(async (): Promise<ChatTurnCapabilityProfileRecord | undefined> => undefined),
  };
  const request = {
    sessionId: "session-1",
    workspaceId: "workspace-1",
    args: { query: "calendar", skillId: "inactive" },
  } as ToolInvokeRequest;
  return { host, request, session, denied, service: new ChatCapabilityDiscoveryService(host) };
}

describe("Chat read-only capability discovery owner", () => {
  it("reads only the canonical workspace callable catalog and observes revocation on the next read", async () => {
    const { host, request: base, service } = fixture();
    const request = { ...base, args: { query: "calendar" } };
    expect(await service.discover(request)).toMatchObject({
      discoveryOnly: true,
      capabilities: [{ toolName: "calendar.read" }],
    });
    expect(host.listCatalog).toHaveBeenCalledWith("callable", "workspace-1", "session-1");
    host.listCatalog.mockResolvedValue([]);
    expect(await service.discover(request)).toMatchObject({ capabilities: [] });
    expect(host.requireSession).toHaveBeenCalledTimes(2);
  });

  it.each(["disabled", "missing_workspace", "request_scope", "policy_scope"])(
    "refuses %s before catalog or skill reads",
    async (failure) => {
      const { host, request, session, service } = fixture();
      if (failure === "disabled") host.requireEnabled.mockRejectedValue(new Error("disabled"));
      if (failure === "missing_workspace") session.workspaceId = undefined;
      if (failure === "request_scope") request.workspaceId = "workspace-2";
      if (failure === "policy_scope") request.policyContext = { workspaceId: "workspace-2" };
      await expect(service.discover({ ...request, args: { query: "calendar" } })).rejects.toThrow();
      await expect(service.describe({ ...request, args: { toolId: "calendar.read" } })).rejects.toThrow();
      await expect(service.readSkill(request)).rejects.toThrow();
      expect(host.listCatalog).not.toHaveBeenCalled();
      expect(host.listSkills).not.toHaveBeenCalled();
      expect(host.listLifecycle).not.toHaveBeenCalled();
    },
  );

  it("refuses inactive skill content rather than treating its name as authority", async () => {
    const { host, request, service } = fixture();
    await expect(service.readSkill(request)).rejects.toThrow(/not currently callable/);
    expect(host.listCatalog).toHaveBeenCalledWith("callable", "workspace-1", "session-1");
    expect(host.listSkills).toHaveBeenCalledWith("workspace-1", "session-1");
    expect(host.recordSkillUse).not.toHaveBeenCalled();
  });

  it("denied tools are absent from results", async () => {
    const { host, request, denied, service } = fixture();
    host.listCatalog.mockResolvedValue([
      tool("calendar.read", "Calendar events"),
      tool("calendar.write", "Create calendar events"),
      tool("shell.exec", "Run calendar scripts"),
    ]);
    denied.add("shell.exec");
    const result = await service.discover({ ...request, args: { query: "calendar" } });
    const names = (result.capabilities as Array<{ toolName?: string }>).map((item) => item.toolName);
    expect(names).toContain("calendar.write");
    expect(names).not.toContain("shell.exec");
    expect(JSON.stringify(result)).not.toContain("shell.exec");
  });

  it("inactive candidates are absent", async () => {
    const { host, request, service } = fixture();
    host.listCatalog.mockResolvedValue([
      tool("calendar.read", "Calendar events"),
      { ...tool("calendar.candidate", "Calendar candidate"), kind: "candidate_skill", callable: false },
      { ...tool("calendar.proposal", "Calendar proposal"), kind: "proposal", callable: false },
    ]);
    const result = await service.discover({ ...request, args: { query: "calendar" } });
    expect(JSON.stringify(result)).not.toMatch(/candidate|proposal/);
  });

  it("a failed policy probe hides the tool", async () => {
    const { host, request, service } = fixture();
    host.inspectToolAccess.mockRejectedValueOnce(new Error("policy store unavailable"));
    expect(await service.discover({ ...request, args: { query: "calendar" } })).toMatchObject({ capabilities: [] });
  });

  it("keeps a frozen capability-profile turn inside its selection and decisions", async () => {
    const { host, request, service } = fixture();
    host.listCatalog.mockResolvedValue([tool("calendar.read", "Calendar events"), tool("calendar.write", "Calendar")]);
    host.getTurnProfile.mockResolvedValue({
      selection: { tools: [{ canonicalName: "calendar.read" }, { canonicalName: "calendar.write" }] },
      governance: {
        policyDecisions: [
          { toolName: "calendar.read", allowed: true, requiresApproval: false, reasonCodes: [] },
          { toolName: "calendar.write", allowed: false, requiresApproval: false, reasonCodes: [] },
        ],
      },
    } as unknown as ChatTurnCapabilityProfileRecord);
    const result = await service.discover({ ...request, turnId: "turn-1", args: { query: "calendar" } });
    expect((result.capabilities as Array<{ toolName?: string }>).map((item) => item.toolName)).toEqual([
      "calendar.read",
    ]);
    expect(host.getTurnProfile).toHaveBeenCalledWith("turn-1");
  });

  it("hides a frozen tool whose approval need has since loosened, as the runner refuses it", async () => {
    const { host, request, service } = fixture();
    host.listCatalog.mockResolvedValue([tool("calendar.read", "Calendar events")]);
    host.getTurnProfile.mockResolvedValue({
      selection: { tools: [{ canonicalName: "calendar.read" }] },
      governance: {
        policyDecisions: [{ toolName: "calendar.read", allowed: true, requiresApproval: true, reasonCodes: [] }],
      },
    } as unknown as ChatTurnCapabilityProfileRecord);
    const turnRequest = { ...request, turnId: "turn-1" };
    expect(await service.discover({ ...turnRequest, args: { query: "calendar" } })).toMatchObject({
      capabilities: [],
    });
    await expect(service.describe({ ...turnRequest, args: { toolId: "calendar.read" } })).rejects.toThrow(
      /is available in this turn/,
    );
  });

  it("never spends more than forty policy probes on one search", async () => {
    const { host, request, denied, service } = fixture();
    const names = Array.from({ length: 60 }, (_, index) => `calendar.tool${index}`);
    host.listCatalog.mockResolvedValue([
      { ...tool("calendar.notes", "Calendar notes"), kind: "skill", toolName: undefined, skillId: "calendar-notes" },
      ...names.map((name) => tool(name, "Calendar helper")),
    ]);
    for (const name of names) denied.add(name);
    await service.discover({ ...request, args: { query: "calendar", limit: 20 } });
    expect(host.inspectToolAccess).toHaveBeenCalledTimes(40);
  });

  it("gives each query its own results, even when another query's tools or denied tools rank first", async () => {
    const { host, request, denied, service } = fixture();
    const calendar = Array.from({ length: 12 }, (_, index) => `calendar.tool${index}`);
    const hidden = Array.from({ length: 4 }, (_, index) => `memory.hidden${index}`);
    host.listCatalog.mockResolvedValue([
      ...calendar.map((name) => tool(name, "Calendar events")),
      ...hidden.map((name) => tool(name, "Memory")),
      tool("memory.search", "Look up something saved earlier, with a much longer summary that ranks it lower"),
    ]);
    for (const name of hidden) denied.add(name);
    const result = await service.discover({
      ...request,
      args: { query: "calendar events", additionalQueries: ["memory"], limit: 2 },
    });
    const names = (result.capabilities as Array<{ toolName?: string }>).map((item) => item.toolName);
    expect(names.slice(0, 2)).toEqual(["calendar.tool0", "memory.search"]);
    expect(names).toHaveLength(6);
  });

  it("ranks by parameter text from the registered tool catalog", async () => {
    const { host, request, service } = fixture();
    host.listCatalog.mockResolvedValue([tool("calendar.read", "Read events"), tool("time.now", "Current time")]);
    const result = await service.discover({ ...request, args: { query: "day" } });
    expect((result.capabilities as Array<{ toolName?: string }>).map((item) => item.toolName)).toEqual([
      "calendar.read",
    ]);
  });

  it("describes one allowed tool with its schema, risk and the stricter approval need", async () => {
    const { host, request, service } = fixture();
    host.listCatalog.mockResolvedValue([tool("calendar.write", "Create calendar events")]);
    expect(await service.describe({ ...request, args: { toolId: "calendar.write" } })).toEqual({
      discoveryOnly: true,
      toolId: "calendar.write",
      description: "calendar.write description",
      schema: { type: "object", properties: { when: { type: "string", description: "Calendar day" } } },
      riskLevel: "caution",
      requiresApproval: true,
      capabilities: [
        {
          kind: "tool",
          capabilityId: "calendar.write",
          title: "calendar.write",
          summary: "Create calendar events",
          toolName: "calendar.write",
          loaded: true,
        },
      ],
    });
  });

  it("describe answers a denied tool exactly like an unknown one", async () => {
    const { host, request, denied, service } = fixture();
    host.listCatalog.mockResolvedValue([tool("shell.exec", "Run commands")]);
    denied.add("shell.exec");
    const deniedError = await service.describe({ ...request, args: { toolId: "shell.exec" } }).catch((error) => error);
    const unknownError = await service.describe({ ...request, args: { toolId: "nope.tool" } }).catch((error) => error);
    expect(deniedError).toBeInstanceOf(Error);
    expect(String(deniedError.message).replace("shell.exec", "X")).toBe(
      String(unknownError.message).replace("nope.tool", "X"),
    );
    // A registered tool outside the callable catalog is not described either.
    const offError = await service.describe({ ...request, args: { toolId: "calendar.read" } }).catch((e) => e);
    expect(String(offError.message).replace("calendar.read", "X")).toBe(
      String(unknownError.message).replace("nope.tool", "X"),
    );
  });

  it("refuses malformed search and describe arguments before reading the catalog", async () => {
    const { host, request, service } = fixture();
    await expect(service.discover({ ...request, args: { query: "a", limit: 25 } })).rejects.toThrow(/bounded/);
    await expect(service.describe({ ...request, args: {} })).rejects.toThrow(/bounded/);
    expect(host.listCatalog).not.toHaveBeenCalled();
  });
});
