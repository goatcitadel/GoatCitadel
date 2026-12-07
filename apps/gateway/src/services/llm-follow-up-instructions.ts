import type { ChatCompletionRequest } from "@goatcitadel/contracts";

type Message = ChatCompletionRequest["messages"][number];

const isInstruction = (message: Message) => message.role === "system" || message.role === "developer";
const isBlank = (message: Message) => typeof message.content === "string" && message.content.trim() === "";

function isPlainReply(message: Message | undefined): boolean {
  if (message?.role !== "assistant") return false;
  const toolCalls = (message as { tool_calls?: unknown }).tool_calls;
  return !Array.isArray(toolCalls) || toolCalls.length === 0;
}

/**
 * Some providers take the system prompt apart from the conversation. When Chat rejects a reply and adds a system
 * instruction to try again, lifting that instruction out leaves the conversation ending on the assistant, which newer
 * Claude models refuse. Such an instruction stays in place as a user message, also on later calls once the assistant
 * has acted on it. Instructions before a user message are context and stay in the system prompt.
 */
export function keepFollowUpInstructionsInPlace(
  messages: ChatCompletionRequest["messages"],
): ChatCompletionRequest["messages"] {
  return messages.map((message, index) => {
    if (!isInstruction(message) || isBlank(message)) return message;
    const previous = messages
      .slice(0, index)
      .filter((entry) => !isInstruction(entry))
      .at(-1);
    const next = messages.slice(index + 1).find((entry) => !isInstruction(entry));
    const answersReply = isPlainReply(previous) && (next === undefined || next.role === "assistant");
    return answersReply ? { ...message, role: "user" } : message;
  });
}
