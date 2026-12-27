import type { ChatCompletionReasoningEffort, ChatCompletionRequest } from "@goatcitadel/contracts";

const PREFERRED_EFFORT = Symbol("goatcitadel.preferredEffort");

type PreferredEffortMarked = { [PREFERRED_EFFORT]?: ChatCompletionReasoningEffort };

/**
 * How much one of GoatCitadel's own short calls needs to think, for a model that thinks without being asked. It
 * never makes a model think, and an effort that the request names wins. Its `max_tokens` is the answer alone: the
 * adapter adds the room to think. Enumerable symbols survive internal request spreads but never JSON/wire output.
 */
export function preferredEffort(effort: "low"): object {
  const marked: PreferredEffortMarked = { [PREFERRED_EFFORT]: effort };
  return marked;
}

export function readPreferredEffort(
  request: Partial<ChatCompletionRequest>,
): ChatCompletionReasoningEffort | undefined {
  return request.reasoning?.effort ? undefined : (request as PreferredEffortMarked)[PREFERRED_EFFORT];
}
