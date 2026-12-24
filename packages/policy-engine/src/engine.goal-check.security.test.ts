import { describe, expect, it, vi } from "vitest";
import type {
  CitadelWardRecord,
  ToolAccessEvaluateRequest,
  ToolGrantRecord,
  ToolPolicyConfig,
} from "@goatcitadel/contracts";
import { ToolPolicyEngine } from "./engine.js";
import { createGoalCheckMarker, goalCheckCovers, type GoalCheckMarker } from "./goal-check.js";
import { createOutsideRootStorage } from "./outside-root-write.test-support.js";

const cwd = process.platform === "win32" ? "C:\\work\\project" : "/work/project";
const ARGS = { command: "pnpm test", cwd };

const request = (overrides: Partial<ToolAccessEvaluateRequest> = {}): ToolAccessEvaluateRequest => ({
  toolName: "shell.exec",
  args: ARGS,
  agentId: "operator",
  sessionId: "session-1",
  workspaceId: "workspace-1",
  ...overrides,
});
const markerFor = (args: Record<string, unknown> = ARGS): GoalCheckMarker =>
  createGoalCheckMarker({ goalId: "goal-1", sessionId: "session-1", args });

function engineWith(
  options: { tools?: Partial<ToolPolicyConfig["tools"]>; grants?: ToolGrantRecord[]; ward?: string } = {},
) {
  const store = createOutsideRootStorage();
  store.grants.push(...(options.grants ?? []));
  const listWards = vi.fn(async () =>
    options.ward
      ? ([
          { wardId: "w", citadelId: "c", actionPattern: "shell.exec", effect: options.ward },
        ] as never as CitadelWardRecord[])
      : [],
  );
  const storage = Object.assign(store.storage, { citadels: { listWards } });
  const config: ToolPolicyConfig = {
    tools: {
      approvalMode: "approve_risky",
      allow: ["memory.*"],
      deny: ["fs.write", "shell.exec", "shell.exec_background"],
      ...options.tools,
    },
    agents: {},
    sandbox: {
      writeJailRoots: ["./workspace"],
      readOnlyRoots: ["./skills"],
      readAccessMode: "full_disk",
      networkAllowlist: ["*"],
      riskyShellPatterns: ["rm", "del", "git push"],
      requireApprovalForRiskyShell: true,
    },
  };
  return new ToolPolicyEngine(config, storage, undefined, { allowsOwnerChatShell: async () => false });
}

describe("a goal's own check command", () => {
  it.each(["approve_all", "approve_risky", "bypass"] as const)(
    "runs the exact command without asking under %s",
    async (approvalMode) => {
      const access = await engineWith({ tools: { approvalMode } }).inspectAccess(request(), {
        goalCheck: markerFor(),
      });
      expect(access).toMatchObject({ allowed: true, requiresApproval: false });
      expect(access.reasonCodes).toContain("goal_check_command");
    },
  );

  it("stays denied without a marker or with a look-alike", async () => {
    const engine = engineWith();
    const real = markerFor();
    for (const goalCheck of [undefined, { ...real }, JSON.parse(JSON.stringify(real)) as GoalCheckMarker]) {
      expect(await engine.inspectAccess(request(), { goalCheck })).toMatchObject({
        allowed: false,
        reasonCodes: ["policy_deny"],
      });
    }
  });

  it.each<[string, Partial<ToolAccessEvaluateRequest>]>([
    ["another command", { args: { ...ARGS, command: "pnpm test --watch" } }],
    ["another folder", { args: { ...ARGS, cwd: `${cwd}2` } }],
    ["an extra argument", { args: { ...ARGS, timeoutMs: 1000 } }],
    ["another chat", { sessionId: "session-2" }],
    ["a background run", { toolName: "shell.exec_background" }],
    ["another denied tool", { toolName: "fs.write" }],
  ])("does not cover %s", async (_label, overrides) => {
    const access = await engineWith().inspectAccess(request(overrides), { goalCheck: markerFor() });
    expect(access).toMatchObject({ allowed: false, reasonCodes: ["policy_deny"] });
  });

  it.each(["rm -rf build", "git push", "node -e 1", "pwsh -File a.ps1", "a && b", ""])(
    "never covers %j",
    async (command) => {
      const args = { command, cwd };
      expect(goalCheckCovers(markerFor(args), request({ args }))).toBe(false);
      const access = await engineWith().inspectAccess(request({ args }), { goalCheck: markerFor(args) });
      expect(access.allowed).toBe(false);
    },
  );

  it("keeps wider deny rules, a switched-off group, a scoped deny and untrusted content in charge", async () => {
    const goalCheck = markerFor();
    for (const deny of ["shell.*", "*"]) {
      const access = await engineWith({ tools: { deny: [deny, "shell.exec"] } }).inspectAccess(request(), {
        goalCheck,
      });
      expect(access).toMatchObject({ allowed: false, reasonCodes: ["policy_deny"] });
    }
    const off = engineWith({ tools: { disabledGroups: ["shell_and_code"] } });
    expect((await off.inspectAccess(request(), { goalCheck })).allowed).toBe(false);
    const denied = engineWith({
      grants: [
        {
          grantId: "g",
          toolPattern: "shell.exec",
          decision: "deny",
          scope: "session",
          scopeRef: "session-1",
          grantType: "persistent",
          createdBy: "operator",
          createdAt: "2026-12-07T00:00:00.000Z",
        },
      ],
    });
    expect((await denied.inspectAccess(request(), { goalCheck })).reasonCodes).toEqual(["grant_deny"]);
    const untrusted = await engineWith().inspectAccess(request({ trustLevel: "untrusted_external" }), { goalCheck });
    expect(untrusted.allowed).toBe(false);
  });

  it("keeps Wards in charge", async () => {
    const goalCheck = markerFor();
    const scoped = request({ citadelId: "c" });
    expect((await engineWith({ ward: "deny" }).inspectAccess(scoped, { goalCheck })).allowed).toBe(false);
    expect(await engineWith({ ward: "require_approval" }).inspectAccess(scoped, { goalCheck })).toMatchObject({
      allowed: true,
      requiresApproval: true,
    });
  });
});
