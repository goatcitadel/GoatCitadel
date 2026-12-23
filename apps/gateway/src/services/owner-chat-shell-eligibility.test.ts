import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ToolAccessEvaluateRequest } from "@goatcitadel/contracts";
import { resolveGatewayFeatureFlags } from "./gateway/feature-flags.js";
import { isOwnerChatShellEligible, type OwnerChatShellEligibilityDeps } from "./owner-chat-shell-eligibility.js";

const request = (overrides: Partial<ToolAccessEvaluateRequest> = {}): ToolAccessEvaluateRequest => ({
  toolName: "shell.exec",
  agentId: "assistant",
  sessionId: "session-1",
  workspaceId: "workspace-1",
  turnId: "turn-1",
  policyContext: { authActorSource: "loopback" },
  ...overrides,
});
const operatorTurn = { turnId: "turn-1", admissionKind: "turn_write", actorKind: "operator" };

function deps(
  options: {
    enabled?: boolean;
    admissions?: object[];
    transport?: string;
    child?: boolean;
    fail?: boolean;
    origin?: string;
    kind?: string;
  } = {},
): OwnerChatShellEligibilityDeps {
  return {
    isEnabled: async () => options.enabled ?? true,
    storage: {
      chatDelegationSteps: {
        listParentsByChildSessionIds: async () => new Map(options.child ? [["session-1", {}]] : []),
      },
      chatSessionBindings: { get: async () => (options.transport ? { transport: options.transport } : undefined) },
      chatSessionMeta: { get: async () => ({ origin: options.origin ?? "operator", workspaceId: "workspace-1" }) },
      sessions: { listBySessionIds: async () => new Map([["session-1", { kind: options.kind ?? "dm" }]]) },
      sessionMutationAdmissions: {
        listActive: async (workspaceId: string, sessionId: string) => {
          if (options.fail) throw new Error("database is busy");
          return workspaceId === "workspace-1" && sessionId === "session-1"
            ? (options.admissions ?? [operatorTurn])
            : [];
        },
      },
    } as unknown as OwnerChatShellEligibilityDeps["storage"],
  };
}

describe("isOwnerChatShellEligible", () => {
  it("allows the owner's own live Chat turn, including a check made without the turn's grants", async () => {
    expect(await isOwnerChatShellEligible(request(), deps())).toBe(true);
    expect(await isOwnerChatShellEligible(request({ turnId: undefined, admittedTurnId: "turn-1" }), deps())).toBe(true);
    expect(await isOwnerChatShellEligible(request(), deps({ transport: "llm" }))).toBe(true);
  });

  it.each<[string, Partial<ToolAccessEvaluateRequest>, Parameters<typeof deps>[0]]>([
    ["the setting is off", {}, { enabled: false }],
    ["a proactive run, with no turn", { turnId: undefined }, {}],
    ["another turn", { turnId: "turn-2" }, {}],
    ["another chat", { sessionId: "session-2" }, {}],
    ["no workspace", { workspaceId: undefined }, {}],
    ["a turn that ended", {}, { admissions: [] }],
    ["a scheduled, heartbeat or channel turn", {}, { admissions: [{ ...operatorTurn, actorKind: "system" }] }],
    ["the phone companion", {}, { admissions: [{ ...operatorTurn, actorKind: "external_companion" }] }],
    ["another kind of admission", {}, { admissions: [{ ...operatorTurn, admissionKind: "synchronous" }] }],
    ["a messaging channel's chat", {}, { transport: "integration" }],
    ["a helper", {}, { child: true }],
    ["an orchestration phase's chat", {}, { origin: "system" }],
    ["a Prompt Lab run", {}, { origin: "prompt_pack" }],
    ["a group chat", {}, { kind: "group" }],
    ["an A2A peer", { policyContext: { authActorSource: "a2a_peer" } }, {}],
    ["a mesh node", { policyContext: { authActorSource: "mesh_node" } }, {}],
    ["a Code Mode run", { policyContext: { approvedCodeModeRunId: "run-1" } }, {}],
    ["the scheduled profile", { permissionProfileId: "scheduled-restricted" }, {}],
    ["a scheduled intersection", { policyContext: { permissionProfileId: "scheduled-intersection:x" } }, {}],
    ["the heartbeat profile", { policyContext: { permissionProfileId: "heartbeat-restricted" } }, {}],
    ["a failed lookup", {}, { fail: true }],
  ])("refuses %s", async (_label, overrides, options) => {
    expect(await isOwnerChatShellEligible(request(overrides), deps(options))).toBe(false);
  });
});

it("ships with shell commands denied and the setting off", () => {
  const read = (name: string) => readFileSync(new URL(`../../../../config/${name}`, import.meta.url), "utf8");
  const policy = JSON.parse(read("tool-policy.example.json")) as { tools: { deny: string[] } };
  expect(policy.tools.deny).toEqual(expect.arrayContaining(["shell.exec", "shell.exec_background"]));
  expect(resolveGatewayFeatureFlags(undefined, {}).shellCommandsInChatEnabled).not.toBe(true);
});
