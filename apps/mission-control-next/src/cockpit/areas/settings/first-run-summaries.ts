import type { OnboardingState } from "@goatcitadel/contracts";
import { describeToolApprovalMode } from "../../../features/native-routes/settings/helpers/permission-helpers";

export interface FirstRunModelSummaryParts {
  readonly model: string;
  readonly provider?: string;
}

/**
 * The confirmed default model and its provider's saved name (never its ID), or null when no default model is
 * confirmed yet.
 */
export function firstRunModelSummaryParts(state: OnboardingState): FirstRunModelSummaryParts | null {
  const llm = state.settings?.llm;
  const model = llm?.activeModel?.trim();
  if (!llm?.activeProviderId || !model) return null;
  const provider = llm.providers.find((item) => item.providerId === llm.activeProviderId)?.label?.trim();
  return provider ? { model, provider } : { model };
}

/**
 * "Model · Provider", the same order as the model labels elsewhere, or a plain statement when no default model is
 * confirmed yet.
 */
export function firstRunModelSummary(state: OnboardingState) {
  const parts = firstRunModelSummaryParts(state);
  if (!parts) return "No model confirmed";
  return parts.provider ? `${parts.model} · ${parts.provider}` : parts.model;
}

/** The current tool approval rule in words, for a done safety step. */
export function firstRunSafetySummary(state: OnboardingState) {
  return `Tool approval: ${describeToolApprovalMode(state.settings.toolApprovalMode)}`;
}
