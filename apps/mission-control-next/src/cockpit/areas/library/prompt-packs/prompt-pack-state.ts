import type { usePromptPacksWorkbenchState } from "../../../../features/prompt-packs/usePromptPacksWorkbenchState";

export type PromptPacksState = ReturnType<typeof usePromptPacksWorkbenchState>;

/** "OpenAI, gpt-5": the provider's name rather than its ID, where it is known. */
export function modelName(state: PromptPacksState, providerId?: string, model?: string): string {
  if (!providerId && !model) return "Not recorded";
  const provider = state.providerOptions.find((item) => item.providerId === providerId)?.label ?? providerId;
  return [provider, model ?? "its default model"].filter(Boolean).join(", ");
}

export const isPackBusy = (state: PromptPacksState) => state.running || state.benchmarkPending || state.benchmarkActive;
