import type { ChatCompletionRequest } from "@goatcitadel/contracts";

type Message = ChatCompletionRequest["messages"][number];

const isInstruction = (message: Message) => message.role === "system" || message.role === "developer";
const isBlank = (message: Message) => typeof message.content === "string" && message.content.trim() === "";

function isPlainReply(message: Message | undefined): boolean {
  if (message?.role !== "assistant") return false;
  const toolCalls = (message as { tool_calls?: unknown }).tool_calls;
  return !Array.isArray(toolCalls) || toolCalls.length === 0;
}

function nativeBlocks(message: Message): Array<{ type?: unknown }> {
  const blocks = (message as { provider_native_content?: unknown }).provider_native_content;
  return Array.isArray(blocks) ? blocks.filter((block) => typeof block === "object" && block !== null) : [];
}

const isThinking = (block: { type?: unknown }) => block.type === "thinking" || block.type === "redacted_thinking";
const hasThinking = (message: Message) => message.role === "assistant" && nativeBlocks(message).some(isThinking);

/**
 * Some providers take the system prompt apart from the conversation, so an instruction Chat adds mid-turn would be
 * lifted out of its place. Two cases must stay in place, as a user message:
 * - Chat rejects a reply and asks again: without the instruction the conversation ends on the assistant, which newer
 *   Claude models refuse. It also stays there on later calls, once the assistant has acted on it.
 * - Anything after a reply that carries Claude's thinking: that thinking is bound to the system prompt it was written
 *   under, and Claude refuses the request once the prompt changes.
 * Other instructions before a user message are context and stay in the system prompt.
 */
export function keepFollowUpInstructionsInPlace(
  messages: ChatCompletionRequest["messages"],
): ChatCompletionRequest["messages"] {
  const firstThinking = messages.findIndex(hasThinking);
  const placed = messages.map((message, index) => {
    if (!isInstruction(message) || isBlank(message)) return message;
    const previous = messages
      .slice(0, index)
      .filter((entry) => !isInstruction(entry))
      .at(-1);
    const next = messages.slice(index + 1).find((entry) => !isInstruction(entry));
    const answersReply = isPlainReply(previous) && (next === undefined || next.role === "assistant");
    const followsThinking = firstThinking !== -1 && index > firstThinking;
    return answersReply || followsThinking ? { ...message, role: "user" as const } : message;
  });
  return afterToolResults(placed, (message, index) => message !== messages[index]);
}

/** A batch's tool results must directly follow its calls, so a kept instruction among them waits for the last one. */
function afterToolResults(
  messages: ChatCompletionRequest["messages"],
  isKept: (message: Message, index: number) => boolean,
): ChatCompletionRequest["messages"] {
  const ordered: Message[] = [];
  let waiting: Message[] = [];
  messages.forEach((message, index) => {
    if (isKept(message, index)) {
      waiting = [...waiting, message];
      return;
    }
    if (message.role !== "tool") {
      ordered.push(...waiting);
      waiting = [];
    }
    ordered.push(message);
  });
  return [...ordered, ...waiting];
}

/** The same conversation without Claude's thinking on any reply, for a request that thinking would not be valid in. */
export function withoutThinking(messages: ChatCompletionRequest["messages"]): ChatCompletionRequest["messages"] {
  return messages.map((message) =>
    hasThinking(message)
      ? { ...message, provider_native_content: nativeBlocks(message).filter((block) => !isThinking(block)) }
      : message,
  );
}
