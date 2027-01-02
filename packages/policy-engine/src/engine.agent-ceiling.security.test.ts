import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AgentToolCeiling,
  AgentToolCeilingLayer,
  LocalOperatorOverrideRecord,
  ToolInvokeRequest,
  ToolGrantRecord,
  ToolPolicyActorContext,
  ToolPolicyConfig,
} from "@goatcitadel/contracts";
import { Storage, createSqliteAsyncStorage, type AsyncStorage } from "@goatcitadel/storage";
import { ToolPolicyEngine } from "./engine.js";
import { createMcpToolPolicyBinding } from "./mcp-tool-policy-binding.js";
import { createOutsideRootStorage } from "./outside-root-write.test-support.js";

// The non-negotiable rule: an agent's ceiling removes tools or forces a question. Nothing else in policy lifts it, and
// it never allows a tool that policy would refuse.

function engineWith(
  options: { tools?: Partial<ToolPolicyConfig["tools"]>; grants?: ToolGrantRecord[]; storage?: AsyncStorage } = {},
) {
  const store = createOutsideRootStorage();
  store.grants.push(...(options.grants ?? []));
  return new ToolPolicyEngine(
    {
      tools: { approvalMode: "bypass", allow: ["*"], deny: [], ...options.tools },
      agents: {},
      sandbox: {
        writeJailRoots: ["./workspace"],
        readOnlyRoots: [],
        networkAllowlist: ["*"],
        riskyShellPatterns: [],
        requireApprovalForRiskyShell: true,
      },
    },
    options.storage ?? store.storage,
  );
}

const ceiling = (...layers: Array<Omit<AgentToolCeilingLayer, "source">>): AgentToolCeiling => ({
  version: 1,
  layers: layers.map((layer, index) => ({ source: `agent:a${index}@1`, ...layer })),
});

const request = (
  toolName: string,
  agentCeiling?: unknown,
  context: Partial<ToolPolicyActorContext> = {},
): ToolInvokeRequest => ({
  toolName,
  args: {},
  agentId: "assistant",
  sessionId: "session-1",
  workspaceId: "workspace-1",
  policyContext: {
    ...context,
    ...(agentCeiling === undefined ? {} : { agentCeiling: agentCeiling as AgentToolCeiling }),
  },
});

const grant = (toolPattern: string): ToolGrantRecord => ({
  grantId: "grant-1",
  toolPattern,
  decision: "allow",
  scope: "session",
  scopeRef: "session-1",
  grantType: "persistent",
  createdBy: "operator",
  createdAt: "2026-12-30T00:00:00.000Z",
});

const override: LocalOperatorOverrideRecord = {
  overrideId: "override-1",
  operatorId: "operator-1",
  scope: "session",
  scopeRef: "session-1",
  reason: "test",
  status: "active",
  createdBy: "operator-1",
  createdAt: "2026-12-30T00:00:00.000Z",
  expiresAt: "2999-01-01T00:00:00.000Z",
};

const DENIED = { allowed: false, requiresApproval: false, reasonCodes: ["agent_ceiling_deny"] };
/** Each one clears the question a memory write normally asks. */
const LIFTS: ReadonlyArray<
  readonly [string, "approve_risky" | "bypass", ToolGrantRecord[], Partial<ToolPolicyActorContext>]
> = [
  ["bypass mode", "bypass", [], {}],
  ["an allow grant", "approve_risky", [grant("*")], {}],
  [
    "a local operator override",
    "approve_risky",
    [],
    { localOperatorOverride: override, localOperatorOverrideId: "override-1" },
  ],
  ["an approved Code Mode run", "approve_risky", [], { approvedCodeModeRunId: "run-1" }],
];

/** A real approval ledger, for the cases that create or resolve an approval. */
async function withLedger(run: (storage: AsyncStorage) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-agent-ceiling-"));
  const storage = createSqliteAsyncStorage(
    new Storage({
      dbPath: path.join(root, "runtime.db"),
      transcriptsDir: path.join(root, "transcripts"),
      auditDir: path.join(root, "audit"),
    }),
  );
  try {
    await run(storage);
  } finally {
    await storage.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe("agent tool ceiling", () => {
  it("starts from a tool that asks", async () => {
    const engine = engineWith({ tools: { approvalMode: "approve_risky" } });
    expect(await engine.inspectAccess(request("memory.write"))).toMatchObject({
      allowed: true,
      requiresApproval: true,
    });
  });

  it.each(LIFTS)("denies or asks despite %s", async (_name, approvalMode, grants, context) => {
    const engine = engineWith({ grants, tools: { approvalMode } });
    const access = (agentCeiling?: AgentToolCeiling) =>
      engine.inspectAccess(request("memory.write", agentCeiling, context));
    expect(await access()).toMatchObject({ allowed: true, requiresApproval: false });
    expect(await access(ceiling({ allow: ["fs.*"] }))).toMatchObject(DENIED);
    expect(await access(ceiling({ deny: ["memory.*"] }))).toMatchObject(DENIED);
    const asked = await access(ceiling({ alwaysAsk: ["memory.*"] }));
    expect(asked).toMatchObject({ allowed: true, requiresApproval: true });
    expect(asked.reasonCodes).toContain("agent_ceiling_requires_approval");
  });

  it("treats an empty list as no tools, and a missing list as no limit", async () => {
    const engine = engineWith();
    expect(await engine.inspectAccess(request("memory.search", ceiling({ allow: [] })))).toMatchObject(DENIED);
    expect(await engine.inspectAccess(request("memory.search", ceiling({ deny: ["fs.write"] })))).toMatchObject({
      allowed: true,
    });
  });

  it("lets a deny win over an allow in the same layer", async () => {
    const both = ceiling({ allow: ["memory.*"], deny: ["memory.search"] });
    expect(await engineWith().inspectAccess(request("memory.search", both))).toMatchObject(DENIED);
  });

  it("needs every layer to agree", async () => {
    const engine = engineWith();
    const split = ceiling({ allow: ["memory.*"] }, { allow: ["fs.*"] });
    expect(await engine.inspectAccess(request("memory.search", split))).toMatchObject(DENIED);
    const shared = ceiling({ allow: ["memory.*"] }, { allow: ["memory.search"] });
    expect(await engine.inspectAccess(request("memory.search", shared))).toMatchObject({ allowed: true });
  });

  it("cannot allow what policy refuses", async () => {
    const allowAll = ceiling({ allow: ["*"] });
    const denied = engineWith({ tools: { deny: ["memory.search"] } });
    expect(await denied.inspectAccess(request("memory.search", allowAll))).toMatchObject({
      allowed: false,
      reasonCodes: ["policy_deny"],
    });
    const unlisted = engineWith({ tools: { allow: [] } });
    expect(await unlisted.inspectAccess(request("memory.search", allowAll))).toMatchObject({
      allowed: false,
      reasonCodes: ["policy_disallow"],
    });
  });

  it.each([null, "damaged", {}, { version: 2, layers: [] }])("denies when the ceiling is %j", async (damaged) => {
    expect(await engineWith().inspectAccess(request("memory.search", damaged))).toMatchObject({
      ...DENIED,
      reasonCodes: ["agent_ceiling_unreadable"],
    });
  });

  it("applies rules for a connected service's own tool, named or through the wrapper", async () => {
    const engine = engineWith();
    const noDocs = ceiling({ deny: ["mcp.docs.*"] });
    const wrapped = {
      ...request("mcp.invoke", noDocs),
      args: { serverId: "docs", toolName: "read", arguments: {} },
    };
    expect(await engine.inspectAccess(wrapped)).toMatchObject(DENIED);
    const mcpToolBinding = createMcpToolPolicyBinding({
      canonicalName: "mcp.docs.read",
      serverId: "docs",
      nativeToolName: "read",
    });
    expect(await engine.inspectAccess(request("mcp.docs.read", noDocs), { mcpToolBinding })).toMatchObject(DENIED);
    expect(
      await engine.inspectAccess(request("mcp.docs.read", ceiling({ allow: ["mcp.docs.read"] })), { mcpToolBinding }),
    ).toMatchObject({ allowed: true });
  });

  it("refuses instead of asking where nobody can answer, and keeps what needs no approval", async () => {
    const asks = engineWith({ tools: { approvalMode: "approve_all" } });
    expect(await asks.inspectAccess(request("memory.search"))).toMatchObject({ requiresApproval: true });
    const refused = { allowed: false, requiresApproval: false };
    for (const limits of [
      ceiling({ approvals: "refuse" }),
      ceiling({ allow: ["*"] }, { approvals: "refuse" }),
      ceiling({ approvals: "refuse" }, { alwaysAsk: ["memory.*"] }),
    ]) {
      const access = await asks.inspectAccess(request("memory.search", limits));
      expect(access).toMatchObject(refused);
      expect(access.reasonCodes).toContain("agent_ceiling_approval_refused");
    }
    const free = engineWith();
    expect(await free.inspectAccess(request("memory.search", ceiling({ approvals: "refuse" })))).toMatchObject({
      allowed: true,
      requiresApproval: false,
    });
    const always = ceiling({ approvals: "refuse", alwaysAsk: ["memory.*"] });
    expect(await free.inspectAccess(request("memory.search", always))).toMatchObject(refused);
  });

  it("keeps an always-ask tool, and work that refuses approvals, out of a combined review", async () => {
    await withLedger(async (storage) => {
      const engine = engineWith({ tools: { approvalMode: "approve_all" }, storage });
      const batch = (agentCeiling?: AgentToolCeiling) => ({
        ...request("chat.tool_batch", agentCeiling, { surface: "chat" }),
        args: {
          steps: [
            { toolName: "memory.search", args: { query: "a" } },
            { toolName: "memory.search", args: { query: "b" } },
          ],
        },
        surface: "chat" as const,
        turnId: "turn-1",
        toolRunId: "tool-run-1",
        runId: "run-1",
      });
      expect(await engine.requestChatToolBatchApproval(batch())).toBeDefined();
      expect(await engine.requestChatToolBatchApproval(batch(ceiling({ alwaysAsk: ["memory.*"] })))).toBeUndefined();
      expect(await engine.requestChatToolBatchApproval(batch(ceiling({ approvals: "refuse" })))).toBeUndefined();
    });
  }, 120_000);

  it("runs an always-ask tool once it is approved, without asking again", async () => {
    await withLedger(async (storage) => {
      const engine = engineWith({ storage });
      const asked = await engine.invoke(request("time.now", ceiling({ alwaysAsk: ["time.now"] })));
      expect(asked).toMatchObject({ outcome: "approval_required" });
      await storage.approvals.resolve(asked.approvalId!, { decision: "approve", resolvedBy: "operator" });
      expect(await engine.executeApprovedAction(asked.approvalId!)).toMatchObject({ outcome: "executed" });
    });
  }, 120_000);

  it("does not reuse an approval given under different tool limits", async () => {
    await withLedger(async (storage) => {
      const engine = engineWith({ tools: { approvalMode: "approve_all" }, storage });
      const asked = await engine.invoke(request("time.now"));
      await storage.approvals.resolve(asked.approvalId!, { decision: "approve", resolvedBy: "operator" });
      const reuse = (agentCeiling?: unknown) => ({
        ...request("time.now", agentCeiling),
        consentContext: { source: "agent" as const, reason: `approval:${asked.approvalId}` },
      });
      expect(await engine.invoke(reuse(ceiling({ deny: ["time.now"] })))).toMatchObject({ outcome: "blocked" });
      expect(await engine.invoke(reuse(null))).toMatchObject({ outcome: "blocked" });
      expect(await engine.invoke(reuse())).toMatchObject({ outcome: "executed" });
    });
  }, 120_000);

  it("refuses at execution, not only when tools are listed", async () => {
    const result = await engineWith().invoke({
      ...request("memory.search", ceiling({ allow: [] })),
      args: { query: "a" },
    });
    expect(result).toMatchObject({ outcome: "blocked" });
  });

  it.each([
    ["read_only", ["memory.write", "memory.upsert"], ["memory.read", "memory.search", "session.search", "time.now"]],
    [
      "off",
      ["memory.write", "memory.upsert", "memory.read", "memory.search", "session.search", "session.history"],
      ["time.now"],
    ],
  ] as const)("keeps memory %s, whatever else would allow it", async (memory, blocked, allowed) => {
    const limits = ceiling({ memory });
    for (const [, approvalMode, grants, context] of LIFTS) {
      const engine = engineWith({ tools: { approvalMode }, grants });
      for (const tool of blocked)
        expect(await engine.evaluateAccess(request(tool, limits, context)), tool).toMatchObject(DENIED);
    }
    for (const tool of allowed)
      expect((await engineWith().evaluateAccess(request(tool, limits))).allowed, tool).toBe(true);
  });

  it("opens memory tools only to the agent whose own notes they use, and never earlier chats", async () => {
    const own = ceiling({ memory: "own", memoryOwner: "ada" });
    const access = (tool: string, limits: AgentToolCeiling, memoryOwnerAgentId?: string) =>
      engineWith().evaluateAccess(request(tool, limits, memoryOwnerAgentId ? { memoryOwnerAgentId } : {}));
    for (const tool of ["memory.write", "memory.upsert", "memory.read", "memory.search"]) {
      expect((await access(tool, own, "ada")).allowed, tool).toBe(true);
      expect(await access(tool, own, "ben"), tool).toMatchObject(DENIED);
      expect(await access(tool, own), tool).toMatchObject(DENIED);
    }
    for (const tool of ["session.search", "session.history"])
      expect(await access(tool, own, "ada"), tool).toMatchObject(DENIED);
    const readOnly = ceiling({ memory: "own", memoryOwner: "ada" }, { memory: "read_only" });
    expect((await access("memory.search", readOnly, "ada")).allowed).toBe(true);
    expect(await access("memory.write", readOnly, "ada")).toMatchObject(DENIED);
    const worker = ceiling({ memory: "own", memoryOwner: "ada" }, { memory: "own", memoryOwner: "ben" });
    for (const owner of ["ada", "ben"]) expect(await access("memory.search", worker, owner)).toMatchObject(DENIED);
  });

  it("does not reuse an approval given to another agent", async () => {
    await withLedger(async (storage) => {
      const engine = engineWith({ tools: { approvalMode: "approve_all" }, storage });
      const as = (memoryOwnerAgentId: string) => request("time.now", undefined, { memoryOwnerAgentId });
      const asked = await engine.invoke(as("ada"));
      await storage.approvals.resolve(asked.approvalId!, { decision: "approve", resolvedBy: "operator" });
      const reuse = (agentId: string) => ({
        ...as(agentId),
        consentContext: { source: "agent" as const, reason: `approval:${asked.approvalId}` },
      });
      expect(await engine.invoke(reuse("ben"))).not.toMatchObject({ outcome: "executed" });
      expect(await engine.invoke(reuse("ada"))).toMatchObject({ outcome: "executed" });
    });
  }, 120_000);

  it("can't get memory back from another layer that allows the tool", async () => {
    const limits = ceiling({ memory: "off" }, { allow: ["memory.*"] });
    expect(await engineWith().evaluateAccess(request("memory.search", limits))).toMatchObject(DENIED);
  });
});
