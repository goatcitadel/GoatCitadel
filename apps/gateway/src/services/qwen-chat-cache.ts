import type { LlamaCppRuntimeStatus } from "@goatcitadel/contracts";
import type { LlmProviderJsonRequestInput } from "./llm-provider-adapter.js";

// Discovery and slot hints must agree on how long the owner's probe is valid.
const QWEN_PROBE_TTL_MS = 60_000;

// Qwen renders the function definitions before the conversation. Ranking can
// change from one turn to the next even when the admitted set is identical.
// Order only independent, uniquely named functions, after selection/budgeting.
function stableTools(tools: unknown): unknown {
  if (!Array.isArray(tools) || tools.length < 2) return tools;
  const named = new Map<string, unknown>();
  for (const tool of tools) {
    const name: unknown = tool?.function?.name;
    if (tool?.type !== "function" || typeof name !== "string" || !name || named.has(name)) return tools;
    named.set(name, tool);
  }
  return [...named.keys()].sort().map((name) => named.get(name));
}

/**
 * Slot zero starts with the restored Chat prefix. Keep utility calls (notably
 * commitment classification) from replacing its recurrent checkpoints.
 * No conversation is stored here. Every dispatch sends its complete, current
 * messages and schemas. llama.cpp matches the rendered token prefix, so a
 * different tool grant, history or memory cannot append to an old conversation.
 */
export function managedQwenPayload(
  input: LlmProviderJsonRequestInput,
  managed?: { status(): LlamaCppRuntimeStatus | undefined },
): Record<string, unknown> {
  const { model, payload, target, attribution, resolved } = input;
  const { provider } = resolved;
  if (
    !managed ||
    provider.providerId !== "llamacpp" ||
    provider.request ||
    target.proxyOrigin ||
    !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(provider.baseUrl) ||
    target.url !== `${provider.baseUrl}/chat/completions` ||
    payload.cache_prompt !== true ||
    payload.model !== model ||
    !/^Qwen4-35B-A3B(?:[-.]|$)/i.test(model) ||
    !Array.isArray(payload.messages)
  )
    return payload;
  if (!readyQwenProbe(managed.status(), provider.baseUrl, model)) return payload;
  const chat = attribution.callKind?.startsWith("chat_") && !attribution.utilityKind;
  return {
    ...payload,
    id_slot: chat ? 0 : 1,
    ...(chat && payload.tools ? { tools: stableTools(payload.tools) } : {}),
  };
}

export function readyQwenProbe(status: LlamaCppRuntimeStatus | undefined, baseUrl: string, model: string) {
  const lease = status?.leaseDiagnostics;
  if (
    !status?.enabled ||
    !status.healthy ||
    !status.pid ||
    status.desiredState !== "running" ||
    status.processState !== "running" ||
    status.launchProfile !== "qwen4-shared-cache" ||
    status.cacheWarmup !== "completed" ||
    status.activeModelId !== model ||
    status.baseUrl !== baseUrl ||
    lease?.ownership !== "owned" ||
    (lease.state !== "active" && lease.state !== "persistent")
  )
    return;
  const probe = lease.evidence.lastProbe;
  if (!probe?.healthy) return;
  const ageMs = Date.now() - Date.parse(probe.at);
  return ageMs >= 0 && ageMs < QWEN_PROBE_TTL_MS ? probe : undefined;
}
