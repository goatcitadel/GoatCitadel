import {
  ConflictError,
  isChatTurnActiveStatus,
  NotFoundError,
  type ChatSendMessageRequest,
  type ChatSendMessageResponse,
  type ChatTurnTraceRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { InboundChannelDeterministicIdentity } from "./inbound-channel-event-identity.js";
import { InboundChannelTurnTerminalError } from "./inbound-channel-event-service.js";

export interface CanonicalInboundChatStorage {
  chatTurnTraces: Pick<AsyncStorage["chatTurnTraces"], "get">;
  chatMessages: Pick<AsyncStorage["chatMessages"], "get">;
}

/** The answer a channel message already received, so a redelivered message never starts a second turn. */
export async function loadCanonicalInboundChatResponse(
  storage: CanonicalInboundChatStorage,
  sessionId: string,
  request: ChatSendMessageRequest,
  identity: InboundChannelDeterministicIdentity,
): Promise<ChatSendMessageResponse | undefined> {
  let trace: ChatTurnTraceRecord;
  try {
    trace = await storage.chatTurnTraces.get(identity.turnId);
  } catch (error) {
    if (error instanceof NotFoundError) {
      return undefined;
    }
    throw error;
  }
  const userMessage = await storage.chatMessages.get(identity.userMessageId);
  const assistantMessage = trace.assistantMessageId
    ? await storage.chatMessages.get(trace.assistantMessageId)
    : undefined;
  if (
    trace.sessionId !== sessionId ||
    trace.userMessageId !== identity.userMessageId ||
    trace.durable?.runId !== identity.durableRunId ||
    (trace.assistantMessageId !== undefined && trace.assistantMessageId !== identity.assistantMessageId) ||
    !userMessage ||
    userMessage.sessionId !== sessionId ||
    userMessage.role !== "user" ||
    userMessage.content.trim() !== request.content.trim() ||
    (assistantMessage !== undefined &&
      (assistantMessage.messageId !== identity.assistantMessageId ||
        assistantMessage.sessionId !== sessionId ||
        assistantMessage.role !== "assistant"))
  ) {
    throw new ConflictError({
      message: `Canonical inbound Chat turn ${identity.turnId} conflicts with its deterministic identity.`,
    });
  }
  const waitingForApproval = trace.status === "waiting_for_approval";
  if (!waitingForApproval && isChatTurnActiveStatus(trace.status)) {
    throw new ConflictError({ message: `Canonical inbound Chat turn ${identity.turnId} is still active.` });
  }
  if (trace.status === "failed" || trace.status === "cancelled") {
    throw new InboundChannelTurnTerminalError(
      `Canonical inbound Chat turn ${identity.turnId} settled as ${trace.status}.`,
    );
  }
  if (
    !waitingForApproval &&
    ((trace.status !== "completed" && trace.status !== "partial") || !assistantMessage?.content.trim())
  ) {
    throw new InboundChannelTurnTerminalError(
      `Canonical inbound Chat turn ${identity.turnId} has no deliverable terminal response.`,
    );
  }
  return {
    sessionId,
    userMessage,
    assistantMessage,
    transport: "integration",
    model: trace.model,
    turnId: trace.turnId,
    trace,
    citations: trace.citations,
    routing: trace.routing,
  };
}
