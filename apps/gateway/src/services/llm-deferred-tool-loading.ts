import type { ChatCompletionMessage, ChatCompletionRequest } from "@goatcitadel/contracts";

type ToolDefinition = NonNullable<ChatCompletionRequest["tools"]>[number];

// Tool search (defer_loading, tool_reference): Opus and Sonnet 4.5 and later, Haiku 5 and later, Fable and Mythos.
// An unknown or older model gets the stripped request instead of a 400.
const TOOL_SEARCH_MODEL_REGEX =
  // Versions are one or two digits, so a dated snapshot suffix (-20250514) is never read as a version.
  /^claude-(?:(?:opus|sonnet)-(?:4-(?:[5-9]|[1-9]\d)|(?:[5-9]|[1-9]\d)(?:-\d{1,2})?)|haiku-(?:[5-9]|[1-9]\d)(?:-\d{1,2})?|fable(?:-\d{1,2})*|mythos(?:-\d{1,2})*)(?=$|[-@[])/iu;

/** Whether an Anthropic model accepts deferred tools and tool_reference blocks. */
export function modelSupportsDeferredToolLoading(model: string): boolean {
  return TOOL_SEARCH_MODEL_REGEX.test(model.trim());
}

function toolDefinitionName(tool: ToolDefinition): string | undefined {
  const fn = (tool as { function?: { name?: unknown } }).function;
  const name = fn?.name ?? (tool as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

function isToolReference(block: unknown): block is { type: "tool_reference"; tool_name: string } {
  return (
    typeof block === "object" &&
    block !== null &&
    (block as { type?: unknown }).type === "tool_reference" &&
    typeof (block as { tool_name?: unknown }).tool_name === "string"
  );
}

function referencedToolNames(messages: readonly ChatCompletionMessage[]): Set<string> {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (isToolReference(block)) names.add(block.tool_name);
    }
  }
  return names;
}

function stripMessageReferences(message: ChatCompletionMessage): ChatCompletionMessage {
  if (message.role !== "tool" || !Array.isArray(message.content)) return message;
  if (!message.content.some(isToolReference)) return message;
  const kept = message.content.filter((block) => !isToolReference(block));
  const only = kept.length === 1 ? (kept[0] as { type?: unknown; text?: unknown }) : undefined;
  const content = only?.type === "text" && typeof only.text === "string" ? only.text : kept;
  return { ...message, content } as ChatCompletionMessage;
}

/**
 * Turn a deferred-loading request into one any provider accepts: drop the tool_reference blocks, keep the
 * deferred tools the conversation already loaded by reference (un-deferred, so they stay callable), and drop
 * the deferred tools it never loaded. Returns the same request when nothing is deferred; never mutates it.
 */
export function stripDeferredToolLoading(request: ChatCompletionRequest): ChatCompletionRequest {
  const tools = request.tools ?? [];
  const hasDeferred = tools.some((tool) => (tool as { defer_loading?: unknown }).defer_loading === true);
  const referenced = referencedToolNames(request.messages);
  if (!hasDeferred && referenced.size === 0) return request;

  const nextTools: ToolDefinition[] = [];
  for (const tool of tools) {
    if ((tool as { defer_loading?: unknown }).defer_loading !== true) {
      nextTools.push(tool);
      continue;
    }
    const name = toolDefinitionName(tool);
    if (!name || !referenced.has(name)) continue;
    const { defer_loading: _deferLoading, ...loaded } = tool as ToolDefinition & { defer_loading?: unknown };
    nextTools.push(loaded as ToolDefinition);
  }
  return {
    ...request,
    ...(request.tools ? { tools: nextTools } : {}),
    messages: request.messages.map(stripMessageReferences),
  };
}
