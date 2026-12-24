/** Used when the model's context window is unknown, and as the floor for small ones. */
const CHAT_COMPACTION_MIN_TRIGGER_TOKENS = 2200;
const CHAT_COMPACTION_WINDOW_SHARE = 0.4;
/** Every turn resends the kept messages, so a very large window still gets summarized here to hold cost down. */
const CHAT_COMPACTION_MAX_TRIGGER_TOKENS = 64_000;
/** A summarized chat must shrink below this share of the trigger before it can be summarized again. */
const CHAT_COMPACTION_REARM_SHARE = 8 / 11;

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
