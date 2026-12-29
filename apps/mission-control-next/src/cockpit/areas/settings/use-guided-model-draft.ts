import type { ChatThinkingLevel, OnboardingState } from "@goatcitadel/contracts";
import type { useProviderModelCatalog } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import {
  guidedSavedDefaultsRevision,
  pickDefaultGuidedProvider,
  type withAddableBuiltinProviders,
} from "../../../features/native-routes/settings/sections/guided-model-setup-support";

export function useGuidedModelDraft(
  workspaceId: string,
  onboarding: OnboardingState,
  catalog: ReturnType<typeof useProviderModelCatalog>,
  providers: ReturnType<typeof withAddableBuiltinProviders>,
  ollamaPreset: boolean,
) {
  // The typed contract requires settings.llm, but this is also the recovery surface for a partial Gateway payload.
  const activeProviderId = onboarding.settings?.llm?.activeProviderId ?? "";
  const activeModel = onboarding.settings?.llm?.activeModel ?? "";
  const fallbackProvider = pickDefaultGuidedProvider(providers, activeProviderId);
  const defaultThinkingLevel = catalog.config?.defaultThinkingLevel;
  const canonicalSelection = ollamaPreset
    ? {
        providerId: "ollama",
        model: activeProviderId === "ollama" ? activeModel : "",
        thinkingLevel: activeProviderId === "ollama" ? (defaultThinkingLevel ?? "standard") : ("off" as const),
      }
    : {
        providerId: activeProviderId || fallbackProvider?.providerId || "",
        model: activeModel || fallbackProvider?.defaultModel || "",
        thinkingLevel: defaultThinkingLevel ?? ("standard" as ChatThinkingLevel),
      };
  const modelDraft = useSessionDraft(
    (ollamaPreset ? "ollama:" : "onboarding:") + workspaceId + ":model",
    canonicalSelection,
    guidedSavedDefaultsRevision({ activeProviderId, activeModel, defaultThinkingLevel }),
    { label: ollamaPreset ? "Ollama model" : "First Chat model", available: !catalog.loading },
  );
  const { providerId, model, thinkingLevel: requestedThinkingLevel } = modelDraft.value;
  const setProviderId = (id: string) =>
    modelDraft.setValue((current) => ({
      ...current,
      providerId: id,
      model: providers.find((provider) => provider.providerId === id)?.defaultModel ?? "",
    }));
  const setModel = (next: string) => modelDraft.setValue((current) => ({ ...current, model: next }));
  const setThinkingLevel = (next: ChatThinkingLevel) =>
    modelDraft.setValue((current) => ({ ...current, thinkingLevel: next }));
  return {
    activeProviderId,
    activeModel,
    defaultThinkingLevel,
    modelDraft,
    providerId,
    model,
    requestedThinkingLevel,
    setProviderId,
    setModel,
    setThinkingLevel,
  };
}
