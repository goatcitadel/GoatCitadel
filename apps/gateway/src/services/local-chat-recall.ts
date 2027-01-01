import type { RankedMemoryCandidate } from "@goatcitadel/memory-core";
import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { COMPACT_LOCAL_CHAT_PREFIX } from "./base-agent-system-prompt.js";
import { readMessageText } from "./llm-completion-helpers.js";

// The public QMD mode represents both On and Auto. Carry the distinction only
// inside the Gateway, never accepting a client flag or adding provider fields.
const automatic = Symbol("localAutomaticRecall");
export const automaticLocalRecall = { [automatic]: true } as const;

export function hasAutomaticLocalRecall(input: object | undefined): boolean {
  return Boolean(input && automatic in input && input[automatic] === true);
}

function excludesStoredContext(text: string): boolean {
  if (/\bno (?:saved memor(?:y|ies)|other chats?|previous conversations?)\b/i.test(text)) return true;
  return /\b(?:do not|don['’]t|never|without|avoid|ignore|exclude) (?:(?:use|using|consult|search|recall|remember|refer to|draw from) )?(?:(?:my|your|any|the) )?(?:(?:saved )?memor(?:y|ies)|other chats?|previous conversations?)\b/i.test(
    text,
  );
}

// Only the user's own text can narrow implicit retrieval. Keep a bounded
// window so an old exercise cannot change unrelated conversations indefinitely.
export function requestsChatOnlyContext(messages: ChatCompletionRequest["messages"]): boolean {
  let turns = 0;
  for (let i = messages.length - 1; i >= 0 && turns < 6; i--) {
    const message = messages[i]!;
    if (message.role !== "user") continue;
    turns++;
    const text = readMessageText(message).slice(0, 2000).replace(/\s+/g, " ");
    // An exclusion names the very sources that would otherwise reset the scope.
    if (excludesStoredContext(text)) return true;
    if (/\bnot for (?:this|the current) (?:chat|conversation) only\b/i.test(text)) return false;
    if (
      /\b(?:for (?:this|the current) (?:chat|conversation) only|use only (?:this|the current) (?:chat|conversation))\b/i.test(
        text,
      )
    )
      return true;
    if (
      /\b(?:saved memor(?:y|ies)|other chats?|previous conversations?|use (?:my |your )?memory|new topic)\b/i.test(text)
    )
      return false;
  }
  return false;
}

const chatOnly = Symbol("chatOnlyContext");
export const chatOnlyLocalRecall = { ...automaticLocalRecall, [chatOnly]: true } as const;
export function hasChatOnlyLocalRecall(input: object): boolean {
  return chatOnly in input && input[chatOnly] === true;
}

// Tool results cannot change the user's scope. A new user steer can.
export function localRecallForPass(messages: ChatCompletionRequest["messages"], firstManualPass: boolean) {
  if (requestsChatOnlyContext(messages)) return chatOnlyLocalRecall;
  return firstManualPass ? automaticLocalRecall : {};
}

export function isFirstCompactLocalRequest(request: ChatCompletionRequest): boolean {
  const { messages, memory } = request;
  if (
    !hasAutomaticLocalRecall(memory) ||
    memory?.forceRefresh ||
    !memory?.sessionId ||
    (request.providerId !== "llamacpp" && request.providerId !== "ollama") ||
    request.tools?.length ||
    messages.length < 2
  )
    return false;
  const user = messages.at(-1);
  return (
    user?.role === "user" &&
    (typeof user.content === "string" ||
      (Array.isArray(user.content) && user.content.every((part) => part.type === "text"))) &&
    messages.slice(0, -1).every((message) => message.role === "system") &&
    readMessageText(messages[0]!).startsWith(COMPACT_LOCAL_CHAT_PREFIX)
  );
}

// Only a single, explicitly text-only general-knowledge question with a
// constrained answer. Leave open-ended, personal, contextual and compound asks
// on the normal retrieval path even when the operator has disabled tools.
export function isSelfContainedFact(prompt: string): boolean {
  if (prompt.length > 240 || /[\r\n]/.test(prompt)) return false;
  const match =
    /^(?:without (?:using )?(?:any )?tools|no tools)[,.:] +((?:what|which|how many) [a-z0-9 '’-]{4,150})\? *(?:reply|respond|answer) (?:in (?:one|a single) word|with (?:just )?(?:the )?(?:symbol|number|name|word)(?: only)?)\.?$/i.exec(
      prompt,
    );
  const question = match?.[1];
  if (
    !question ||
    /\b(?:i|me|my|mine|our|we|you|your|us|this|that|these|those|here|there|it|its|they|their|his|her|project|workspace|repo|code|file|chat|previous|last|favorite|preferred|team|company|story|game|fictional|and|or|then|based|according|remember|recall)\b/i.test(
      question,
    )
  )
    return false;
  return (
    /^what is the (?:capital(?: city)? of|(?:atomic number|chemical symbol) (?:of|for)) [a-z-]+(?: [a-z-]+){0,3}$/i.test(
      question,
    ) ||
    /^which planet is (?:known as the red planet|(?:closest to|farthest from) the sun)$/i.test(question) ||
    /^how many (?:sides|vertices|angles) does a[n]? (?:triangle|square|rectangle|pentagon|hexagon|octagon) have$/i.test(
      question,
    )
  );
}

const functionWords = new Set(["am", "an", "as", "at", "be", "by", "in", "is", "it", "of", "on", "or", "to"]);

// Storage accepts two-character search terms, but the ranker ignores short
// Latin terms. Drop only demonstrable function-word collisions. Keep acronyms,
// semantic matches, pins and candidates with no identifiable collision.
export function incidentalLearning(prompt: string, candidate: RankedMemoryCandidate): boolean {
  if (candidate.sourceType !== "memory_learning" || candidate.pinned || candidate.indexedSemanticScore !== undefined)
    return false;
  const signals = candidate.rankSignals;
  if (
    signals.lexicalBm25Score !== 0 ||
    signals.semanticHintScore !== 0 ||
    signals.semanticVectorScore ||
    signals.embeddingScore ||
    signals.embeddingStatus !== "missing"
  )
    return false;
  const words = (s: string): string[] => s.normalize("NFKC").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const terms = words(prompt);
  const query = new Set(terms.map((word) => word.toLowerCase()));
  let matched = false;
  for (const word of words(candidate.text)) {
    const key = word.toLowerCase();
    if (!query.has(key)) continue;
    if (!functionWords.has(key) || word === word.toUpperCase() || terms.includes(key.toUpperCase())) return false;
    matched = true;
  }
  return matched;
}
