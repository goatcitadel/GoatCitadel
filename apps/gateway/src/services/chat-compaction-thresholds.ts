import { lastUsablePromptSize, OPEN_ENDED_ANSWER_ROOM_TOKENS } from "./chat-open-ended-reply.js";

/** Used when the model's context window is unknown, and as the floor for small ones. */
const CHAT_COMPACTION_MIN_TRIGGER_TOKENS = 2200;
const CHAT_COMPACTION_WINDOW_SHARE = 0.4;
/** Every turn resends the kept messages, so a very large window still gets summarized here to hold cost down. */
const CHAT_COMPACTION_MAX_TRIGGER_TOKENS = 64_000;
/** A summarized chat must shrink below this share of the trigger before it can be summarized again. */
const CHAT_COMPACTION_REARM_SHARE = 8 / 11;

export interface LocalChatCompaction {
  contextWindow: number;
  outputTokenLimit: number;
  percent: number;
}

/**
 * Ordinary replies use Chat's normal answer reserve. Code and continuing tool work
 * may need the full output allowance. Cap that early warning at 30% of the
 * window even when a server reports the entire context as its output limit.
 */
export function localCompactionThresholds(
  { contextWindow, outputTokenLimit, percent }: LocalChatCompaction,
  toolWork: boolean,
) {
  const configured = Math.floor((contextWindow * percent) / 100);
  const reply = toolWork ? outputTokenLimit : Math.min(outputTokenLimit, OPEN_ENDED_ANSWER_ROOM_TOKENS);
  const reserveTokens = Math.min(reply + 2200, Math.floor(contextWindow * 0.3));
  const triggerTokens = Math.max(
    1,
    Math.min(configured, contextWindow - reserveTokens, lastUsablePromptSize(contextWindow)),
  );
  const rearmTokens = Math.floor(Math.min(contextWindow * 0.5, triggerTokens * CHAT_COMPACTION_REARM_SHARE));
  const targetTokens = Math.floor(rearmTokens * 0.9);
  return { triggerTokens, rearmTokens, targetTokens, reserveTokens };
}

/** How full a chat gets before its older turns are summarized, scaled to the model that will read it. */
export function resolveCompactionThresholds(contextWindowTokens: number | undefined): {
  triggerTokens: number;
  rearmTokens: number;
} {
  const triggerTokens = Math.max(
    CHAT_COMPACTION_MIN_TRIGGER_TOKENS,
    Math.min(Math.floor((contextWindowTokens ?? 0) * CHAT_COMPACTION_WINDOW_SHARE), CHAT_COMPACTION_MAX_TRIGGER_TOKENS),
  );
  return { triggerTokens, rearmTokens: Math.floor(triggerTokens * CHAT_COMPACTION_REARM_SHARE) };
}
