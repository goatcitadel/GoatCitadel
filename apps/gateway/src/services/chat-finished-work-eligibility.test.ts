import { describe, expect, it, vi } from "vitest";
import {
  HEARTBEAT_PERMISSION_PROFILE_ID,
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  type ChatMessageRecord,
} from "@goatcitadel/contracts";
import { isCheckedReply, type CheckedReplyDeps, type CheckedReplyFields } from "./chat-finished-work-eligibility.js";
import { goalStepMessageId } from "./chat-goal-run-messages.js";

const reply: CheckedReplyFields = {
  sessionId: "session-1",
  turnId: "turn-1",
  userMessageId: "message-1",
  policyRunId: "run-1",
  mode: "chat",
  toolAutonomy: "safe_auto",
  authActorSource: "loopback",
};

function buildDeps(
  stored: { message?: Partial<ChatMessageRecord> | null; sideChat?: boolean; origin?: string; on?: boolean } = {},
) {
  const message = { role: "user", sourceAuthority: "operator", ...stored.message };
  const reads = {
    chatMessages: { get: vi.fn(async () => (stored.message === null ? undefined : message)) },
    chatSideChats: { getByChildSession: vi.fn(async () => (stored.sideChat ? { sideChatId: "side-1" } : undefined)) },
    chatSessionMeta: { get: vi.fn(async () => (stored.origin ? { origin: stored.origin } : undefined)) },
  };
  const deps = {
    storage: reads,
    chatFinishedWorkCheckV1Enabled: async () => stored.on ?? true,
  } as unknown as CheckedReplyDeps;
  return { deps, reads };
}

describe("which replies are compared with their request", () => {
  it("compares a person's own message in a saved Chat reply", async () => {
    expect(await isCheckedReply(buildDeps().deps, reply)).toBe(true);
    expect(await isCheckedReply(buildDeps({ origin: "operator" }).deps, reply)).toBe(true);
  });

  it.each<[string, Partial<CheckedReplyFields>]>([
    ["a reply that is not a saved run", { policyRunId: undefined }],
    ["manual tools", { toolAutonomy: "manual" }],
    ["an evaluation", { normalizationProfile: "prompt_pack_harness" }],
    ["a quick web answer", { normalizationProfile: "quick_web" }],
    ["a quick web answer by its other name", { executionProfile: "quick_web" }],
    ["a plan that was asked for first", { planningMode: "advisory" }],
    ["a memory review", { naturalMemoryReviewOnly: true }],
    ["a goal's own step", { userMessageId: goalStepMessageId("turn-1") }],
    ["a helper", { parentDelegationStepId: "step-1" }],
    ["a scheduled reply", { permissionProfileId: SCHEDULED_TURN_PERMISSION_PROFILE_ID }],
    ["a heartbeat", { permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID }],
    ["a reply the server started by itself", { serverOnlyPosture: { kind: "system_heartbeat" } }],
    ["another agent", { authActorSource: "a2a_peer" }],
    ["another computer", { authActorSource: "mesh_node" }],
    ["an old mode", { mode: "cowork" }],
  ])("leaves %s alone and reads nothing for it", async (_name, fields) => {
    const { deps, reads } = buildDeps();
    expect(await isCheckedReply(deps, { ...reply, ...fields })).toBe(false);
    expect(reads.chatMessages.get).not.toHaveBeenCalled();
  });

  it.each([
    ["a message from a messaging channel", { message: { sourceAuthority: "external_channel" as const } }],
    ["a message an agent proposed", { message: { sourceAuthority: "agent_proposed" as const } }],
    ["a message that is not there", { message: null }],
    ["a side chat", { sideChat: true }],
    ["a prompt pack chat", { origin: "prompt_pack" }],
    ["a system chat", { origin: "system" }],
  ])("leaves %s alone", async (_name, stored) => {
    expect(await isCheckedReply(buildDeps(stored).deps, reply)).toBe(false);
  });

  it("does nothing while the setting is off or unknown", async () => {
    const off = buildDeps({ on: false });
    expect(await isCheckedReply(off.deps, reply)).toBe(false);
    expect(off.reads.chatMessages.get).not.toHaveBeenCalled();
    const { storage } = buildDeps().deps;
    expect(await isCheckedReply({ storage }, reply)).toBe(false);
  });
});
