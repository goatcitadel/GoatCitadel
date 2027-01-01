import type { ChatCompletionReasoningEffort, ChatThinkingLevel } from "@goatcitadel/contracts";

const THINKING_LEVEL_FOR_EFFORT: Readonly<Record<ChatCompletionReasoningEffort, ChatThinkingLevel>> = {
  none: "off",
  low: "minimal",
  medium: "standard",
  high: "extended",
  xhigh: "deep",
  max: "max",
  ultra: "ultra",
};

/** The levels a list of efforts allows, or null when no list is known (every level stays offered, marked unverified). */
export function levelsForEfforts(efforts: readonly ChatCompletionReasoningEffort[] | undefined) {
  return efforts?.length ? [...new Set(efforts.map((effort) => THINKING_LEVEL_FOR_EFFORT[effort]))] : null;
}
