import type { ChatProviderFallbackPreference } from "@goatcitadel/contracts";
import type { LlmService } from "./llm-service.js";
import { isLocalChatProviderUrl } from "./chat-provider-fallback-authority.js";
type LlmRuntimeConfig = ReturnType<LlmService["getRuntimeConfig"]>;
type RuntimeProvider = LlmRuntimeConfig["providers"][number];
/** Preview only: the admission owner must issue runtime authority separately. */
export function resolveOptedInFallback(
  runtime: LlmRuntimeConfig,
  primary: RuntimeProvider,
  primaryModel: string,
  preference: ChatProviderFallbackPreference,
  getModelAvailability:
    | ((providerId: string, model: string) => ReturnType<LlmService["getCachedModelAvailability"]>)
    | undefined,
  resolveEffectiveModel: (input: {
    runtime: LlmRuntimeConfig;
    provider: RuntimeProvider;
    requestedModel?: string;
    getModelAvailability?: (providerId: string, model: string) => ReturnType<LlmService["getCachedModelAvailability"]>;
  }) => { model?: string; blockedReason?: string; normalizationReason?: string },
): ChatProviderFallbackPreference | undefined {
  if (!preference.providerId?.trim() || !preference.model?.trim() || typeof preference.allowLocalToCloud !== "boolean")
    return undefined;
  const target = runtime.providers.find((provider) => provider.providerId === preference.providerId);
  if (!target || (!target.hasApiKey && classifyRuntime(target) !== "local")) return undefined;
  if (classifyRuntime(primary) === "local" && classifyRuntime(target) !== "local" && !preference.allowLocalToCloud)
    return undefined;
  const model = resolveEffectiveModel({
    runtime,
    provider: target,
    requestedModel: preference.model,
    getModelAvailability,
  });
  // Never silently replace the operator's fallback model with a default model.
  if (
    model.blockedReason ||
    model.normalizationReason ||
    !model.model ||
    (target.providerId === primary.providerId && model.model === primaryModel)
  )
    return undefined;
  return { providerId: target.providerId, model: model.model, allowLocalToCloud: preference.allowLocalToCloud };
}

function classifyRuntime(provider: RuntimeProvider) {
  return isLocalChatProviderUrl(provider.baseUrl) ? "local" : "cloud";
}
