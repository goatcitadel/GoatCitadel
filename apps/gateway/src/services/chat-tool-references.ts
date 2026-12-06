import { CAPABILITY_DISCOVERY_LIMITS, type ChatCompletionMessage } from "@goatcitadel/contracts";

/** An Anthropic block that loads a deferred tool's definition into the model's context. It grants nothing. */
export type ToolReferenceBlock = {
  type: "tool_reference";
  tool_name: string;
};

/** What a reference may point at: the turn's current allow map and the tools it sent deferred. */
export interface ToolReferenceScope {
  canonicalToModel: ReadonlyMap<string, string>;
  deferredCanonicalNames: ReadonlySet<string>;
}

/**
 * Give each capabilities.search / describe tool message the tool_reference blocks for the tools it nominated.
 * Only a nominated tool that is still allowed (it is in the allow map) and was sent deferred gets one, named by
 * its provider name, in first-seen order and at most CAPABILITY_DISCOVERY_LIMITS.nominationsPerTurn per turn.
 * Returns a new array; messages without references are passed through untouched.
 */
export function attachToolReferences(
  messages: readonly ChatCompletionMessage[],
  nominationsByToolCallId: ReadonlyMap<string, readonly string[]>,
  scope: ToolReferenceScope,
): ChatCompletionMessage[] {
  const referenced = new Set<string>();
  return messages.map((message) => {
    if (message.role !== "tool" || !message.tool_call_id) return message;
    const nominated = nominationsByToolCallId.get(message.tool_call_id);
    if (!nominated) return message;
    const blocks: ToolReferenceBlock[] = [];
    for (const canonical of nominated) {
      if (referenced.size >= CAPABILITY_DISCOVERY_LIMITS.nominationsPerTurn) break;
      const modelName = scope.canonicalToModel.get(canonical);
      if (!modelName || !scope.deferredCanonicalNames.has(canonical) || referenced.has(canonical)) continue;
      referenced.add(canonical);
      blocks.push({ type: "tool_reference", tool_name: modelName });
    }
    if (blocks.length === 0) return message;
    const text = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    return { ...message, content: [...text, ...blocks] };
  });
}
