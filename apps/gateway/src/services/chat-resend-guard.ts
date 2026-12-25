import { ConflictError } from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import { CHANNEL_CONVERSATION_RESEND_REFUSED, isChannelConversationSession } from "./channel-conversation.js";

/**
 * Retry and edit send the operator's words again. In a channel conversation they would go out through the channel as
 * the bot (in a group, to other people), so both are refused before any lease, admission or provider send. A mission
 * chat bound to a channel keeps them, and so does every session without a channel binding.
 */
export async function refuseResendInChannelConversation(
  storage: Pick<Storage, "chatSessionBindings" | "sessions">,
  sessionId: string,
): Promise<void> {
  const binding = await storage.chatSessionBindings.get(sessionId);
  if (binding?.transport !== "integration" || !binding.connectionId) {
    return;
  }
  const session = (await storage.sessions.listBySessionIds([sessionId])).get(sessionId);
  if (isChannelConversationSession(session, binding)) {
    throw new ConflictError({ message: CHANNEL_CONVERSATION_RESEND_REFUSED });
  }
}
