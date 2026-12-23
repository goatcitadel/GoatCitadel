import { describe, expect, it, vi } from "vitest";
import type {
  ToolAccessEvaluateRequest,
  ToolGrantRecord,
  ToolPolicyActorContext,
  ToolPolicyConfig,
} from "@goatcitadel/contracts";
import { ToolPolicyEngine } from "./engine.js";
import { createOutsideRootStorage } from "./outside-root-write.test-support.js";
import { hashToolArgs } from "./remembered-grant.js";

const config: ToolPolicyConfig = {
  tools: {
    approvalMode: "approve_risky",
    allow: ["memory.*"],
    deny: ["fs.write", "shell.exec", "shell.exec_background"],
  },
  agents: {},
  sandbox: {
    writeJailRoots: ["./workspace"],
    readOnlyRoots: ["./skills"],
    networkAllowlist: ["*"],
    riskyShellPatterns: ["rm", "del", "git push"],
    requireApprovalForRiskyShell: true,
  },
};
const cwd = process.platform === "win32" ? "C:\\work\\project" : "/work/project";
const ARGS = { command: "pnpm test", cwd };

const request = (overrides: Partial<ToolAccessEvaluateRequest> = {}): ToolAccessEvaluateRequest => ({
  toolName: "shell.exec",
  args: { command: "pnpm test" },
  agentId: "assistant",
  sessionId: "session-1",
  workspaceId: "workspace-1",
  turnId: "turn-1",
  ...overrides,
});
const grant = (overrides: Partial<ToolGrantRecord> = {}): ToolGrantRecord => ({
  grantId: "grant-1",
  toolPattern: "shell.exec",
  decision: "allow",
  scope: "session",
  scopeRef: "session-1",
  grantType: "persistent",
  createdBy: "operator",
  createdAt: "2026-12-07T00:00:00.000Z",
  ...overrides,
});
function engineWith(options: {
  lift?: boolean;
  grants?: ToolGrantRecord[];
  tools?: Partial<ToolPolicyConfig["tools"]>;
}) {
  const store = createOutsideRootStorage();
  store.grants.push(...(options.grants ?? []));
  const allowsOwnerChatShell = vi.fn(async () => options.lift ?? true);
  const policy: ToolPolicyConfig = {
    ...config,
    tools: { ...config.tools, ...options.tools },
    sandbox: { ...config.sandbox, readAccessMode: "full_disk" },
  };
  return {
    engine: new ToolPolicyEngine(policy, store.storage, undefined, { allowsOwnerChatShell }),
    allowsOwnerChatShell,
  };
}

describe("shell commands in the owner's own chat", () => {
  it.each(["shell.exec", "shell.exec_background"])(
    "offers %s and asks, only when the Gateway confirms",
    async (toolName) => {
      const on = await engineWith({}).engine.evaluateAccess(request({ toolName }));
      expect(on).toMatchObject({ allowed: true, requiresApproval: true });
      expect(on.reasonCodes).toContain("owner_chat_shell_requires_approval");
      const off = await engineWith({ lift: false }).engine.evaluateAccess(request({ toolName }));
      expect(off).toMatchObject({ allowed: false, reasonCodes: ["policy_deny"] });
    },
  );

  it("offers the background output reader without asking", async () => {
    const reader = request({ toolName: "shell.background_output", args: { pid: 1 } });
    expect(await engineWith({}).engine.evaluateAccess(reader)).toMatchObject({
      allowed: true,
      requiresApproval: false,
    });
    expect((await engineWith({ lift: false }).engine.evaluateAccess(reader)).allowed).toBe(false);
  });

  it("keeps a deny on the background output reader", async () => {
    const reader = request({ toolName: "shell.background_output", args: { pid: 1 } });
    const { engine } = engineWith({ tools: { deny: ["shell.exec", "shell.background_output"] } });
    expect(await engine.evaluateAccess(reader)).toMatchObject({ allowed: false, reasonCodes: ["policy_deny"] });
  });

  it("uses a remembered command only in the owner's own turn, even where the policy file allows shell", async () => {
    const remembered = grant({ sourceApprovalId: "approval-1", argsSha256: hashToolArgs(ARGS) });
    const evaluate = (lift: boolean) =>
      engineWith({ lift, grants: [remembered], tools: { allow: ["shell.exec"], deny: [] } }).engine.evaluateAccess(
        request({ args: ARGS }),
      );
    expect(await evaluate(false)).toMatchObject({ allowed: true, requiresApproval: true });
    expect(await evaluate(true)).toMatchObject({ allowed: true, requiresApproval: false });
  });

  it("lifts nothing but the two exact names", async () => {
    const { engine, allowsOwnerChatShell } = engineWith({});
    expect(
      (await engine.evaluateAccess(request({ toolName: "fs.write", args: { path: "./workspace/a" } }))).allowed,
    ).toBe(false);
    expect(allowsOwnerChatShell).not.toHaveBeenCalled();
    for (const deny of ["shell.*", "*"]) {
      const access = await engineWith({ tools: { deny: [deny, "shell.exec"] } }).engine.evaluateAccess(request());
      expect(access).toMatchObject({ allowed: false, reasonCodes: ["policy_deny"] });
    }
  });

  it("keeps a switched-off group, a scoped deny and untrusted content in charge", async () => {
    const off = engineWith({ tools: { disabledGroups: ["shell_and_code"] } });
    expect((await off.engine.evaluateAccess(request())).allowed).toBe(false);
    const denied = engineWith({ grants: [grant({ decision: "deny" })] });
    expect(await denied.engine.evaluateAccess(request())).toMatchObject({
      allowed: false,
      reasonCodes: ["grant_deny"],
    });
    const untrusted = await engineWith({}).engine.evaluateAccess(request({ trustLevel: "untrusted_external" }));
    expect(untrusted.allowed).toBe(false);
  });

  it.each<[string, Partial<ToolPolicyActorContext>]>([
    ["an approved Code Mode run", { approvedCodeModeRunId: "run-1" }],
    ["nothing else", {}],
  ])("bypass mode, a plain allow grant and %s never skip the ask", async (_label, policyContext) => {
    const { engine } = engineWith({ tools: { approvalMode: "bypass" }, grants: [grant()] });
    expect(await engine.evaluateAccess(request({ policyContext }))).toMatchObject({
      allowed: true,
      requiresApproval: true,
    });
  });

  it("runs a remembered command at once, in its exact folder only", async () => {
    const remembered = grant({ sourceApprovalId: "approval-1", argsSha256: hashToolArgs(ARGS) });
    const { engine } = engineWith({ grants: [remembered] });
    const run = (args: Record<string, unknown>, more: Partial<ToolAccessEvaluateRequest> = {}) =>
      engine.evaluateAccess(request({ args, ...more }));
    expect(await run(ARGS)).toMatchObject({ allowed: true, requiresApproval: false, matchedGrantId: "grant-1" });
    expect((await run({ ...ARGS, command: "pnpm test --watch" })).requiresApproval).toBe(true);
    expect((await run({ ...ARGS, cwd: `${cwd}2` })).requiresApproval).toBe(true);
    expect((await run({ command: ARGS.command })).requiresApproval).toBe(true);
    expect((await run(ARGS, { turnId: undefined })).requiresApproval).toBe(true);
    expect((await run(ARGS, { toolName: "shell.exec_background" })).requiresApproval).toBe(true);
  });

  it.each(["git push", "node -e 1", "pwsh -File a.ps1"])(
    "asks for %s even with a matching remembered grant",
    async (command) => {
      const args = { command, cwd };
      const { engine } = engineWith({ grants: [grant({ sourceApprovalId: "a", argsSha256: hashToolArgs(args) })] });
      expect((await engine.evaluateAccess(request({ args }))).requiresApproval).toBe(true);
    },
  );
});
