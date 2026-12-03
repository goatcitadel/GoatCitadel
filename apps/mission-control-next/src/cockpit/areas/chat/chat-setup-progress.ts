import type { ChatThreadTurnRecord, OnboardingState } from "@goatcitadel/contracts";
import { projectFirstRunState } from "../settings/first-run-state";

type ChatSetupRead = { data?: OnboardingState; isError: boolean };

/** Chat offers setup while it is unfinished and the setup state could be read. */
export function chatSetupProgress(onboarding: ChatSetupRead | undefined) {
  const state = onboarding?.data;
  if (!state || onboarding.isError || state.completed) return undefined;
  const progress = projectFirstRunState(state);
  const provider = state.setupReadiness?.items.find((item) => item.id === "provider");
  if (progress.modelConfigured && (!provider || provider.status === "unknown")) return undefined;
  return progress;
}

export function canMoveChatSetupToMenu(
  onboarding: ChatSetupRead,
  visibleTurns: readonly ChatThreadTurnRecord[] | undefined,
): boolean {
  return Boolean(
    chatSetupProgress(onboarding)?.modelReady &&
    visibleTurns?.some((turn) => turn.trace.status === "completed" && turn.assistantMessage?.content?.trim()),
  );
}
