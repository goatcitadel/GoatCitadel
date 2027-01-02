import type { ChatCompletionReasoningEffort, ChatCompletionRequest } from "@goatcitadel/contracts";
import { CONVERSATION_SUMMARY_HEADER } from "./chat-compaction.js";
import { findRepeatedRecordRuns } from "./chat-repeated-records.js";
import { findChatSourceBlocks } from "./chat-source-blocks.js";
import { compactLocalRecordTables, needsOriginalRows } from "./local-record-table.js";

const LONG_PASTE_CHARS = 16_384;

type Messages = ChatCompletionRequest["messages"];
type InitialPrefix = { messages?: Messages };
// A request-local reference survives the completion service's object spreads.
// It is not a wire field, part of the transcript, or a cache shared across turns.
const initialPrefix = Symbol("localChatInitialPrefix");
type LocalRequest = ChatCompletionRequest & { [initialPrefix]?: InitialPrefix };

export function captureLocalChatPrefix(request: LocalRequest): InitialPrefix {
  const prefix: InitialPrefix = {};
  request[initialPrefix] = prefix;
  return prefix;
}

export function prepareLocalChatMessages(request: LocalRequest, model: string): Messages {
  const ordered = orderLocalChatMessages(request.messages, model);
  const prefix = request[initialPrefix];
  if (prefix) prefix.messages = structuredClone(ordered);
  return ordered;
}

/**
 * Only the active turn needs these two server-owned instructions. Keep the actual roles,
 * static guidance, summary and user history intact. Leave other templates and any live
 * tool exchange in their original order. There is no cross-turn message store here.
 */
export function orderLocalChatMessages(messages: ChatCompletionRequest["messages"], model: string) {
  if (!/^(?:gemma[-_ ]?4|qwen4)(?:[-_. ]|$)/iu.test(model) || messages.at(-1)?.role !== "user") return messages;
  const ordered = orderTurnInstructions(messages);
  if (!isLocalQwenModel("llamacpp", model)) return ordered;
  const active = messages.at(-1)!;
  const compacted = messages.some(
    (m) =>
      m.role === "system" &&
      typeof m.content === "string" &&
      m.content.startsWith(CONVERSATION_SUMMARY_HEADER + "\n<<conversation-summary "),
  );
  // Operator text may precede, separate or follow pasted blocks.
  const current = splitQwenPaste(active, compacted);
  const question = current?.parts.at(-1)?.content ?? active.content;
  const packHistory =
    compacted && typeof question === "string" && !needsOriginalRows(question) && !current?.referencesRows;
  return ordered.flatMap((m) => (m === active ? current : splitQwenPaste(m, packHistory))?.parts ?? [m]);
}

function orderTurnInstructions(messages: ChatCompletionRequest["messages"]) {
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
  if (end === messages.length - 1 && typeof last.content === "string" && last.content.length >= LONG_PASTE_CHARS) end++;
  return [
    ...head.filter((m) => !dynamic.includes(m)),
    ...messages.slice(first, end),
    ...dynamic,
    ...messages.slice(end),
  ];
}

// llama.cpp can checkpoint Qwen at the start of a user message. Its prompt-end
// checkpoints can fall inside the rotating instructions after a long paste.
// Expose the closing line as a second user segment on the wire, both on the
// original request and when it appears in history. Never change the transcript.
function splitQwenPaste(
  message: ChatCompletionRequest["messages"][number],
  compacted: boolean,
): { parts: Messages; referencesRows: boolean } | undefined {
  const { content } = message;
  if (
    message.role !== "user" ||
    typeof content !== "string" ||
    content.length < LONG_PASTE_CHARS ||
    Object.keys(message).some((key) => key !== "role" && key !== "content")
  )
    return;

  const cut = content.trimEnd().lastIndexOf("\n") + 1;
  if (cut < LONG_PASTE_CHARS || content.length - cut > 1024) return;
  const tail = content.slice(cut);
  if (!/^\p{L}/u.test(tail.trimStart()) || /[|\t<>{}]/u.test(tail)) return;

  // The end of a complete source paste is a checkpoint too. Preserve every
  // character, including the closing fence and the separator before the ask.
  const blocks = [...findChatSourceBlocks(content).values()];
  const lastBlock = blocks.at(-1);
  if (lastBlock && lastBlock.end <= cut && !content.slice(lastBlock.end, cut).trim()) {
    return {
      referencesRows: blocks.some((block, i) => needsOriginalRows(content.slice(blocks[i - 1]?.end ?? 0, block.start))),
      parts: [
        { role: "user", content: content.slice(0, cut) },
        { role: "user", content: tail },
      ],
    };
  }

  let repeatedChars = 0;
  let lastRowEnd = 0;
  const runs = findRepeatedRecordRuns(content);
  for (const [start, { end }] of runs) {
    repeatedChars += end - start;
    lastRowEnd = end;
  }
  if (repeatedChars < LONG_PASTE_CHARS || lastRowEnd >= cut || content.slice(lastRowEnd, cut).trim()) return;
  const body = content.slice(0, cut);
  const packed = compacted ? compactLocalRecordTables(body, runs, tail) : body;
  return {
    referencesRows: needsOriginalRows(body.slice(0, runs.keys().next().value)),
    parts: [
      { role: "user", content: packed },
      { role: "user", content: tail },
    ],
  };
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
