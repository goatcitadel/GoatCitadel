import { describe, expect, it } from "vitest";
import type { ChatMessageRecord, ChatTurnTraceRecord } from "@goatcitadel/contracts";
import { BACKGROUND_HELPERS_ACTOR_ID, helperResultMessageId } from "./chat-background-helper-message.js";
import { buildBranchTurnRecords } from "./chat-compaction-branch.js";

const message = (messageId: string, minute: number, overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord => ({
  messageId,
  sessionId: "session-1",
  role: "user",
  actorType: "user",
  actorId: "operator",
  content: messageId,
  timestamp: `2026-12-24T10:0${minute}:00.000Z`,
  ...overrides,
});
const trace = (turnId: string, minute: number) =>
  ({ turnId, userMessageId: `${turnId}-user`, startedAt: `2026-12-24T10:0${minute}:00.000Z` }) as ChatTurnTraceRecord;

function stateWithHelpersStartedBy(ownerTurnId: string) {
  const messages = [
    message("turn-1-user", 0),
    message(helperResultMessageId(ownerTurnId, "chat-fanout-a1"), 1, {
      role: "assistant",
      actorType: "agent",
      actorId: BACKGROUND_HELPERS_ACTOR_ID,
      content: "What the helpers found",
    }),
    message("turn-2-user", 2),
  ];
  return {
    messagesById: new Map(messages.map((item) => [item.messageId, item])),
    tracesById: new Map([trace("turn-1", 0), trace("turn-2", 2)].map((item) => [item.turnId, item])),
  };
}

describe("buildBranchTurnRecords", () => {
  it("gives helper findings to the turn before them, so shortening and the context meter count them", () => {
    const { orderedMessages, turnRecordsById } = buildBranchTurnRecords(
      stateWithHelpersStartedBy("turn-1"),
      "session-1",
      ["turn-1", "turn-2"],
    );

    expect(orderedMessages.map((item) => item.messageId)).toEqual([
      "turn-1-user",
      "helpers:turn-1:chat-fanout-a1",
      "turn-2-user",
    ]);
    expect(turnRecordsById.get("turn-1")?.at(-1)?.content).toContain("What the helpers found");
    expect(turnRecordsById.get("turn-2")).toHaveLength(1);
  });

  it("leaves out helpers that another branch started", () => {
    const { orderedMessages } = buildBranchTurnRecords(stateWithHelpersStartedBy("turn-other"), "session-1", [
      "turn-1",
      "turn-2",
    ]);

    expect(orderedMessages.map((item) => item.messageId)).toEqual(["turn-1-user", "turn-2-user"]);
  });
});
