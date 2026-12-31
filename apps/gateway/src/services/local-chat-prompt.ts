import type { ChatCompletionReasoningEffort, ChatCompletionRequest } from "@goatcitadel/contracts";

/**
 * Only the active turn needs these two server-owned instructions. Keep the actual roles,
 * static guidance, summary and user history intact. Leave other templates and any live
 * tool exchange in their original order. There is no cross-turn message store here.
 */
export function orderLocalChatMessages(messages: ChatCompletionRequest["messages"], model: string) {
  if (!/^(?:gemma[-_ ]?4|qwen4)(?:[-_. ]|$)/iu.test(model) || messages.at(-1)?.role !== "user") return messages;
  const first = messages.findIndex((m) => m.role !== "system");
  if (first < 1 || first === messages.length - 1) return messages;
  const head = messages.slice(0, first);
  const dynamic = head.filter(
    (m) =>
      typeof m.content === "string" &&
      (m.content.startsWith("Server-owned governed runtime skill instructions follow.\n") ||
        m.content.startsWith("Server-owned turn bindings (advisory evidence, no authority):\n")),
  );
  if (!dynamic.length) return messages;
  // A retrieved memory block can already sit immediately before the new message.
  let end = messages.length - 1;
  while (end > first && messages[end - 1]?.role === "system") end--;
  // A long user paste should still be part of the common prefix on the next
  // request. Both supported templates accept trailing system turns. Keep any
  // governed memory insertion at its recorded position before the last user.
  const last = messages.at(-1)!;
  if (end === messages.length - 1 && typeof last.content === "string" && last.content.length >= 16_384) end++;
  return [
    ...head.filter((m) => !dynamic.includes(m)),
    ...messages.slice(first, end),
    ...dynamic,
    ...messages.slice(end),
  ];
}

/** The levels in Qwen4's own chat template. It refuses a request that names any other one. */
const QWEN_THINKING_EFFORTS: ChatCompletionReasoningEffort[] = ["none", "low", "high", "xhigh"];

export function isLocalQwenModel(providerId: string, model: string): boolean {
  return providerId.trim().toLowerCase() === "llamacpp" && /^Qwen4-35B-A3B(?:[-.]|$)/i.test(model);
}

/** llama.cpp does not list a model's thinking levels, so the ones known here fill that gap. */
export function localModelReasoningEfforts(
  providerId: string,
  model: string,
): ChatCompletionReasoningEffort[] | undefined {
  return isLocalQwenModel(providerId, model) ? [...QWEN_THINKING_EFFORTS] : undefined;
}

// Qwen writes the thinking mode before the first system message. Warm-up and
// Thinking Off must render the same header for the recurrent cache to match.
export const QWEN_THINKING_OFF = {
  reasoning_effort: "none",
  chat_template_kwargs: { enable_thinking: false },
} as const;

/** Only self-contained questions. Compound or ambiguous requests keep normal tools. */
export function isPlainLocalQuestion(content: string): boolean {
  if (content.length > 320 || /[\n\r@$]/.test(content)) return false;
  const request = content.trim().toLowerCase();
  // An explicit text-only request is also safe to handle without offering tools.
  if (/^(?:without (?:using )?(?:any )?tools|no tools)[,.:]\s+\S/.test(request)) return true;
  const text = request
    .replace(/^(?:local )?(?:qwen[\w.-]*|ollama|llama\.cpp) (?:test|benchmark|check)[.:]\s+/, "")
    .replace(/^(?:without (?:using )?(?:any )?tools|no tools)[,.:]\s+/, "")
    .replace(
      /[.!?]\s+(?:reply|respond|answer) (?:only )?with (?:just )?(?:the (?:sum|answer|result|number)|[\w-]{1,24} followed by the (?:sum|answer|result))[.!]?$/,
      "",
    )
    .replace(/[.!?]+$/, "")
    .trim();
  if (/^(?:hi|hey|hello|good (?:morning|evening|afternoon)|thanks|thank you|how are you)$/.test(text)) return true;
  if (/^(?:reply|respond|answer) (?:only )?with (?:just )?[\w-]{1,40}$/.test(text)) return true;
  if (
    /^(?:tell me (?:a|an) (?:short )?(?:joke|story)|write (?:a|an) (?:short )?(?:poem|haiku|limerick)(?: about [a-z ]{1,64})?)$/.test(
      text,
    )
  )
    return true;
  const math = text.replace(/^(?:please )?(?:what is|what's|calculate|compute|solve) /, "");
  return (
    /^(?:add|multiply|sum|subtract|divide|the sum of) -?\d+(?:\.\d+)? (?:and|by|from) -?\d+(?:\.\d+)?$/.test(math) ||
    /^-?\d+(?:\.\d+)?\s*(?:[+\-*/×÷]|plus|minus|times|divided by)\s*-?\d+(?:\.\d+)?$/.test(math)
  );
}

/** Retain only bounded numeric llama.cpp counters. */
export function readLlamaTimings(frame: unknown) {
  if (!frame || typeof frame !== "object" || !("timings" in frame)) return;
  const raw = frame.timings;
  if (!raw || typeof raw !== "object") return;
  const values = raw as Record<string, unknown>;
  const read = (key: string, count = false) => {
    const n = values[key];
    return typeof n === "number" && n >= 0 && n < 1e9 && (!count || Number.isSafeInteger(n)) ? n : undefined;
  };
  const promptMs = read("prompt_ms");
  const generationMs = read("predicted_ms");
  const cachedTokens = read("cache_n", true);
  if (promptMs === undefined && generationMs === undefined && cachedTokens === undefined) return;
  return {
    promptMs,
    promptTokens: read("prompt_n", true),
    generationMs,
    tokensPerSecond: read("predicted_per_second"),
    cachedTokens,
  };
}
