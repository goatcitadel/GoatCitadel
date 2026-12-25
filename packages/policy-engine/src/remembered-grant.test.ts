import { describe, expect, it, vi } from "vitest";
import {
  classifyApprovalRememberability,
  type ApprovalRequest,
  type ToolAccessEvaluateRequest,
  type ToolGrantRecord,
  type ToolPolicyConfig,
} from "@goatcitadel/contracts";
import { ToolPolicyEngine, type ToolPolicyEngineRuntimeHooks } from "./engine.js";
import { createOutsideRootStorage } from "./outside-root-write.test-support.js";
import { hashToolArgs } from "./remembered-grant.js";

const config: ToolPolicyConfig = {
  tools: { approvalMode: "approve_risky", allow: ["*"], deny: [] },
  agents: {},
  sandbox: {
    writeJailRoots: ["./workspace"],
    readOnlyRoots: ["./skills"],
    networkAllowlist: ["*"],
    riskyShellPatterns: ["rm -rf"],
    requireApprovalForRiskyShell: true,
  },
};

const PAGE = "https://docs.example.com/guide";
const request = (overrides: Partial<ToolAccessEvaluateRequest> = {}): ToolAccessEvaluateRequest => ({
  toolName: "http.get",
  args: { url: PAGE },
  agentId: "assistant",
  sessionId: "session-1",
  workspaceId: "workspace-1",
  turnId: "turn-1",
  ...overrides,
});

const remembered = (overrides: Partial<ToolGrantRecord> = {}): ToolGrantRecord => ({
  grantId: "remembered",
  toolPattern: "http.get",
  decision: "allow",
  scope: "workspace",
  scopeRef: "workspace-1",
  grantType: "persistent",
  constraints: { allowedHosts: ["docs.example.com"] },
  createdBy: "operator",
  createdAt: "2026-12-07T00:00:00.000Z",
  sourceApprovalId: "approval-0",
  ...overrides,
});

function harness(grants: ToolGrantRecord[] = [], hooks: ToolPolicyEngineRuntimeHooks = {}, policy = config) {
  const store = createOutsideRootStorage();
  store.grants.push(...grants);
  return { ...store, engine: new ToolPolicyEngine(policy, store.storage, undefined, hooks) };
}

const ASKS = { allowed: true, requiresApproval: true };
const RUNS = { allowed: true, requiresApproval: false, matchedGrantId: "remembered" };

describe("remembered grants", () => {
  it("a remembered host asks again for another host", async () => {
    const { engine } = harness([remembered()]);
    expect(await engine.evaluateAccess(request())).toMatchObject(RUNS);
    for (const args of [
      { url: "https://other.example.com/" },
      { url: "https://docs.example.com.evil.test/" },
      { url: PAGE, host: "other.example.com" },
    ]) {
      const access = await engine.evaluateAccess(request({ args }));
      expect(access).toMatchObject(ASKS);
      expect(access.matchedGrantId).toBeUndefined();
    }
  });

  it("an operator-made host grant still blocks other hosts", async () => {
    const { engine } = harness([remembered({ sourceApprovalId: undefined })]);
    const access = await engine.evaluateAccess(request({ args: { url: "https://other.example.com/" } }));
    expect(access).toMatchObject({ allowed: false, reasonCodes: ["grant_constraints_block"] });
  });

  it.each(["untrusted_external", "mixed_untrusted"] as const)(
    "asks again before a page read influenced by %s content",
    async (trustLevel) => {
      const { engine } = harness([remembered()]);
      for (const input of [
        request({ trustLevel }),
        request({ sourceAttribution: [{ sourceType: "url", sourceRef: PAGE, trustLevel }] }),
      ]) {
        const access = await engine.evaluateAccess(input);
        expect(access).toMatchObject(ASKS);
        expect(access.matchedGrantId).toBeUndefined();
      }
    },
  );

  it("a remembered command asks again when its arguments change", async () => {
    const args = { manager: "pnpm", filter: "web" };
    const { engine } = harness([
      remembered({ toolPattern: "tests.run", constraints: undefined, argsSha256: hashToolArgs(args) }),
    ]);
    const run = (next: Record<string, unknown>) =>
      engine.evaluateAccess(request({ toolName: "tests.run", args: next }));
    expect(await run({ filter: "web", manager: "pnpm" })).toMatchObject(RUNS);
    expect(await run({ ...args, filter: "api" })).toMatchObject(ASKS);
    expect(await run({})).toMatchObject(ASKS);
  });

  it.each<[string, Partial<ToolAccessEvaluateRequest>]>([
    ["proactive, with no turn", { turnId: undefined }],
    ["scheduled", { permissionProfileId: "scheduled-restricted" }],
    ["scheduled with a creator profile", { policyContext: { permissionProfileId: "scheduled-intersection:run" } }],
    ["heartbeat", { policyContext: { permissionProfileId: "heartbeat-restricted" } }],
    ["trigger", { policyContext: { sourceTrustLevel: "untrusted_external" } }],
    ["A2A", { policyContext: { authActorSource: "a2a_peer" } }],
    ["mesh", { policyContext: { authActorSource: "mesh_node" } }],
  ])("an unattended run never uses a remembered grant: %s", async (_label, overrides) => {
    const { engine } = harness([remembered()]);
    expect((await engine.evaluateAccess(request(overrides))).matchedGrantId).toBeUndefined();
  });

  it("is not used on remote_hardened", async () => {
    const { engine } = harness([remembered()], { isRemoteHardened: () => true });
    expect(await engine.evaluateAccess(request())).toMatchObject(ASKS);
  });

  it("never covers a tool outside the rememberable list, even when the grant names it", async () => {
    for (const [toolName, args] of [
      ["shell.exec", { command: "echo hi" }],
      ["http.post", { url: PAGE }],
    ] as const) {
      const { engine } = harness([remembered({ toolPattern: toolName, constraints: undefined })]);
      expect((await engine.evaluateAccess(request({ toolName, args }))).matchedGrantId).toBeUndefined();
    }
    const { engine } = harness([remembered({ toolPattern: "*", constraints: undefined })]);
    expect(await engine.evaluateAccess(request())).toMatchObject(ASKS);
  });

  it("still blocks a command that earlier page content may have chosen", async () => {
    const { engine } = harness([
      remembered({ toolPattern: "tests.run", constraints: undefined, argsSha256: hashToolArgs({}) }),
    ]);
    const sourceAttribution = [
      { sourceType: "url", sourceRef: PAGE, trustLevel: "untrusted_external" },
    ] as unknown as ToolAccessEvaluateRequest["sourceAttribution"];
    expect(await engine.evaluateAccess(request({ toolName: "tests.run", args: {}, sourceAttribution }))).toMatchObject({
      allowed: false,
      reasonCodes: ["untrusted_source_privileged_tool_block"],
    });
  });

  it("a Ward still asks when a remembered grant matches", async () => {
    const { engine, storage } = harness([remembered()]);
    Object.assign(storage, {
      citadels: {
        listWards: vi.fn(async () => [
          { wardId: "w", citadelId: "c", effect: "require_approval", actionPattern: "http.get", enabled: true },
        ]),
      },
    });
    expect(await engine.evaluateAccess(request({ citadelId: "c" }))).toMatchObject(ASKS);
  });

  it("a remembered file read still asks outside the trusted roots", async () => {
    const { engine } = harness([remembered({ toolPattern: "fs.read", constraints: undefined })]);
    const read = (path: string) => engine.evaluateAccess(request({ toolName: "fs.read", args: { path } }));
    expect(await read("./workspace/notes.md")).toMatchObject(RUNS);
    const outside = await read("../../outside/secret.txt");
    expect(outside.allowed && !outside.requiresApproval).toBe(false);
  });

  it("a remembered file read asks outside the trusted roots even with full-disk reads on", async () => {
    const fullDisk = { ...config, sandbox: { ...config.sandbox, readAccessMode: "full_disk" as const } };
    const { engine } = harness([remembered({ toolPattern: "fs.read", constraints: undefined })], {}, fullDisk);
    const read = (path: string) => engine.evaluateAccess(request({ toolName: "fs.read", args: { path } }));
    expect(await read("./workspace/notes.md")).toMatchObject(RUNS);
    expect(await read("../../outside/notes.txt")).toMatchObject(ASKS);
    const { events, engine: fresh } = harness([], {}, fullDisk);
    const asked = request({ toolName: "fs.read", args: { path: "../../outside/notes.txt" } });
    await fresh.invoke({ ...asked, args: asked.args ?? {} });
    expect(events.find((event) => event.eventType === "pending_action_registered")?.payload?.rememberFacts).toEqual({
      floors: ["outside_root"],
    });
  });

  it("a revoked remembered grant asks on the next call", async () => {
    const { engine } = harness([remembered()]);
    expect(await engine.evaluateAccess(request())).toMatchObject(RUNS);
    await engine.revokeGrant("remembered", "operator");
    expect(await engine.evaluateAccess(request())).toMatchObject(ASKS);
  });
});

describe("remember facts", () => {
  async function raise(overrides: Partial<ToolAccessEvaluateRequest> = {}, hooks?: ToolPolicyEngineRuntimeHooks) {
    const { engine, events, approvals } = harness([], hooks);
    const input = request(overrides);
    const result = await engine.invoke({ ...input, args: input.args ?? {} });
    expect(result.outcome).toBe("approval_required");
    const preview = approvals.get(result.approvalId!)?.preview ?? {};
    return {
      preview,
      level: classifyApprovalRememberability({
        kind: input.toolName,
        riskLevel: "caution",
        preview,
      } as ApprovalRequest),
      registered: events.find((event) => event.eventType === "pending_action_registered")?.payload?.rememberFacts,
    };
  }

  it("records the exact command a remembered shell approval covers, with secrets hidden", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const { engine, events } = harness([], { allowsOwnerChatShell: async () => true });
    const args = { command: `pnpm test ${secret}`, cwd: "./workspace" };
    const result = await engine.invoke({ ...request({ toolName: "shell.exec", args }), args });
    expect(result.outcome).toBe("approval_required");
    const registered = events.find((event) => event.eventType === "pending_action_registered")?.payload;
    expect(registered?.rememberedCommand).toEqual({
      command: expect.stringMatching(/^pnpm test .*REDACTED/),
      cwd: "./workspace",
    });
    expect(JSON.stringify(registered)).not.toContain(secret);
  });

  it("approval preview records remember facts the caller cannot supply", async () => {
    const args = { url: PAGE, rememberFacts: { floors: [], hosts: ["evil.test"] } };
    const { preview, registered, level } = await raise({ args });
    expect(registered).toEqual({ floors: [], hosts: ["docs.example.com"] });
    expect(preview.rememberFacts).toEqual(registered);
    expect(level).toBe("repeat");
  });

  it("records the floors that stop an approval being remembered", async () => {
    const sourceAttribution = [
      { sourceType: "url", sourceRef: PAGE, trustLevel: "untrusted_external" },
    ] as unknown as ToolAccessEvaluateRequest["sourceAttribution"];
    expect(await raise({ turnId: undefined })).toMatchObject({ registered: { floors: ["unattended"] }, level: "none" });
    expect(await raise({ sourceAttribution })).toMatchObject({
      registered: { floors: ["untrusted_content"] },
      level: "none",
    });
    expect(await raise({}, { isRemoteHardened: () => true })).toMatchObject({
      registered: { floors: ["remote_hardened"] },
      level: "none",
    });
  });

  it.each<[string, Record<string, unknown>, string[] | undefined]>([
    ["research defaults", { mode: "research", backend: "official" }, ["api.parallel.ai", "api.search.brave.com"]],
    ["uppercase backend", { backend: "OFFICIAL" }, ["api.search.brave.com"]],
    ["one engine", { engine: "parallel" }, ["api.parallel.ai"]],
    ["providers only", { providers: ["brave"] }, ["api.search.brave.com"]],
    ["providers over engine", { providers: ["brave"], engine: "parallel" }, ["api.search.brave.com"]],
    ["no official provider", { backend: "playwright" }, undefined],
  ])("official search keeps its exact hosts: %s", async (_label, selection, hosts) => {
    const { registered, level } = await raise({
      toolName: "browser.search",
      args: { query: "current evidence", ...selection },
    });
    expect(registered).toEqual({ floors: [], ...(hosts ? { hosts } : {}) });
    expect(level).toBe(hosts ? "repeat" : "none");
  });

  it.each<[string, Record<string, unknown>]>([
    ["http.get", { url: PAGE }],
    ["browser.navigate", { url: PAGE }],
    ["browser.extract", { url: PAGE }],
    ["tests.run", {}],
    ["lint.run", {}],
    ["build.run", {}],
    ["fs.read", { path: "./workspace/notes.md" }],
  ])("names the tool on the %s preview, which the remember choices require", async (toolName, args) => {
    const { preview, level } = await raise({ toolName, args });
    expect(preview.toolName).toBe(toolName);
    expect(level).toBe("repeat");
  });

  it("never records a wildcard host", async () => {
    for (const url of ["http://*/", "http://*.example.com/"]) {
      const { registered, level } = await raise({ args: { url } });
      expect(registered).toEqual({ floors: [] });
      expect(level).toBe("none");
    }
  });

  it("records no facts for a tool that always asks", async () => {
    expect(
      (await raise({ toolName: "shell.exec_background", args: { command: "echo hi" } })).registered,
    ).toBeUndefined();
  });

  it("remembers a shell command only with its folder, and never a risky one", async () => {
    const cwd = process.platform === "win32" ? "C:\\work" : "/work";
    const level = async (args: Record<string, unknown>, allowsOwnerChatShell = async () => true) =>
      (await raise({ toolName: "shell.exec", args }, { allowsOwnerChatShell })).level;
    expect(await level({ command: "echo hi", cwd })).toBe("repeat");
    expect(await level({ command: "echo hi", cwd }, async () => false)).toBe("none");
    expect(await level({ command: "echo hi" })).toBe("none");
    expect(await level({ command: "git push", cwd })).toBe("none");
  });
});
