import { ConflictError, NotFoundError, type ChatSendMessageRequest } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import {
  loadCanonicalInboundChatResponse,
  type CanonicalInboundChatStorage,
} from "./canonical-inbound-chat-response.js";
import { InboundChannelTurnTerminalError } from "./inbound-channel-event-service.js";

const identity = { turnId: "turn", userMessageId: "user", assistantMessageId: "assistant", durableRunId: "run" };
const trace = {
  turnId: "turn",
  sessionId: "chat",
  userMessageId: "user",
  assistantMessageId: "assistant",
  durable: { runId: "run" },
  status: "completed",
  model: "model",
  citations: [],
  routing: {},
};
const messages: Record<string, object> = {
  user: { messageId: "user", sessionId: "chat", role: "user", content: " Hello " },
  assistant: { messageId: "assistant", sessionId: "chat", role: "assistant", content: "Hi" },
};

function load(changes: { trace?: object; messages?: Record<string, object | undefined>; traceError?: Error } = {}) {
  const stored: Record<string, object | undefined> = { ...messages, ...changes.messages };
  const storage = {
    chatTurnTraces: {
      get: async () => {
        if (changes.traceError) throw changes.traceError;
        return { ...trace, ...changes.trace };
      },
    },
    chatMessages: { get: async (id: string) => stored[id] },
  } as unknown as CanonicalInboundChatStorage;
  return loadCanonicalInboundChatResponse(
    storage,
    "chat",
    { content: "Hello" } as ChatSendMessageRequest,
    identity as Parameters<typeof loadCanonicalInboundChatResponse>[3],
  );
}

describe("loadCanonicalInboundChatResponse", () => {
  it("returns the answer the message already received", async () => {
    await expect(load()).resolves.toMatchObject({
      sessionId: "chat",
      turnId: "turn",
      transport: "integration",
      assistantMessage: { content: "Hi" },
    });
  });

  it("finds nothing when the turn never started, and passes on any other failure", async () => {
    await expect(load({ traceError: new NotFoundError({ entity: "Chat turn", id: "turn" }) })).resolves.toBeUndefined();
    await expect(load({ traceError: new Error("Database is closed") })).rejects.toThrow("Database is closed");
  });

  it("returns a turn that waits for approval before it has an answer", async () => {
    await expect(
      load({ trace: { status: "waiting_for_approval", assistantMessageId: undefined } }),
    ).resolves.toMatchObject({ turnId: "turn", assistantMessage: undefined });
  });

  it.each([
    ["another chat's turn", { trace: { sessionId: "other" } }],
    ["another durable run", { trace: { durable: { runId: "other" } } }],
    ["different message text", { messages: { user: { ...messages.user, content: "Bye" } } }],
    ["a missing message", { messages: { user: undefined } }],
    ["an answer from another chat", { messages: { assistant: { ...messages.assistant, sessionId: "other" } } }],
    ["a turn still running", { trace: { status: "running" } }],
  ])("refuses %s", async (_name, changes) => {
    await expect(load(changes)).rejects.toBeInstanceOf(ConflictError);
  });

  it.each([
    ["failed", { trace: { status: "failed" } }],
    ["cancelled", { trace: { status: "cancelled" } }],
    ["empty", { messages: { assistant: { ...messages.assistant, content: " " } } }],
  ])("reports a %s turn as ended without an answer", async (_name, changes) => {
    await expect(load(changes)).rejects.toBeInstanceOf(InboundChannelTurnTerminalError);
  });
});
