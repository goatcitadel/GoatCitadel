import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { LlmProviderConfig } from "@goatcitadel/contracts";
import { presentApiStyle } from "./settings-vocabulary";
import { fetchOpenAICodexOAuthStatus, fetchProviderSecretStatus } from "@goatcitadel/mission-control-shared/api/client";
import { signInProblemLabel } from "@goatcitadel/mission-control-shared/content/provider-readiness";
import type { ProviderModelCatalogOption } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import {
  deriveProviderSmokeEvidenceItems,
  isLikelyLocalProviderBaseUrl,
  resolveProviderCredentialReady,
} from "../../../features/native-routes/settings/helpers/provider-format";
import {
  formatGoogleAdcReadinessMeta,
  formatSecretStatusMeta,
} from "../../../features/native-routes/settings/sections/provider-secret-format";

const CODEX_PROVIDER_ID = "openai-codex";
/** `known`: the owner answered, or a key or local endpoint already proves readiness. `failed`: its read failed. */
type Credential = { known: boolean; failed: boolean; ready: boolean; meta: string; problem?: string };

/**
 * Credential evidence comes only from its owner: the ChatGPT login for Codex, the secure secret owner otherwise.
 * Callers mount this only while the details are open, so opening the details is what triggers the read.
 */
function useCredential(provider: ProviderModelCatalogOption, credentialStatus?: string): Credential {
  const codex = provider.providerId === CODEX_PROVIDER_ID;
  const local = isLikelyLocalProviderBaseUrl(provider.baseUrl);
  const oauth = useQuery({
    queryKey: ["settings", "provider-evidence", "codex-oauth"],
    queryFn: () => fetchOpenAICodexOAuthStatus(),
    enabled: codex && !credentialStatus,
  });
  const secret = useQuery({
    queryKey: ["settings", "provider-evidence", "secret", provider.providerId],
    queryFn: ({ signal }) => fetchProviderSecretStatus(provider.providerId, { signal }),
    enabled: !codex,
  });
  if (codex) {
    if (credentialStatus) return { known: false, failed: false, ready: false, meta: credentialStatus };
    const status = oauth.isError ? undefined : oauth.data;
    if (!status)
      return {
        known: false,
        failed: oauth.isError,
        ready: false,
        meta: oauth.isError ? "Login status unavailable" : "Checking login",
      };
    if (status.problem?.kind === "unreadable")
      return { known: false, failed: true, ready: false, meta: "ChatGPT login could not be read" };
    return {
      known: true,
      failed: false,
      ready: resolveProviderCredentialReady({ providerId: provider.providerId, oauthConnected: status.connected }),
      meta: status.connected
        ? (status.accountLabel ?? "ChatGPT login connected")
        : status.requiresReauth
          ? "ChatGPT login needs reauthorization"
          : (signInProblemLabel(status.problem) ?? "ChatGPT login not connected"),
      problem: status.problem?.message,
    };
  }
  const hasSecret = secret.isError ? undefined : secret.data?.hasSecret;
  const ready = resolveProviderCredentialReady({
    providerId: provider.providerId,
    authMode: provider.authMode,
    hasApiKey: provider.hasApiKey,
    hasSecret,
    localEndpoint: local,
  });
  const known = ready || provider.authMode === "google-adc" || hasSecret !== undefined;
  const meta =
    local && !(hasSecret || provider.hasApiKey)
      ? "Local endpoint, no key required"
      : provider.authMode === "google-adc"
        ? formatGoogleAdcReadinessMeta(provider.authReadiness)
        : formatSecretStatusMeta(
            secret.data?.source ?? provider.apiKeySource,
            hasSecret ?? provider.hasApiKey ?? false,
          );
  return { known, failed: secret.isError, ready, meta };
}

function Body({
  provider,
  request,
  credentialStatus,
}: {
  provider: ProviderModelCatalogOption;
  request?: LlmProviderConfig["request"];
  credentialStatus?: string;
}) {
  const credential = useCredential(provider, credentialStatus);
  const local = isLikelyLocalProviderBaseUrl(provider.baseUrl);
  const executed = provider.resolvedApiStyle ?? provider.apiStyle;
  const capabilities = Object.entries(provider.capabilities ?? {})
    .filter(([, enabled]) => Boolean(enabled))
    .map(([capability]) => capability);
  const checklist = credential.known
    ? deriveProviderSmokeEvidenceItems({
        providerId: provider.providerId,
        providerLabel: provider.label,
        credentialReady: credential.ready,
        credentialMeta: credential.meta,
        credentialProblem: credential.problem,
        localEndpoint: local,
        modelCount: provider.models.length,
        modelProbeState: provider.modelProbeState,
        modelProbeSource: provider.modelProbeSource,
        modelProbeCheckedAt: provider.modelProbeCheckedAt,
        modelProbeWarning: provider.modelProbeWarning,
        request,
      })
    : [];
  return (
    <div className="mt-3 space-y-3 text-sm text-fg-secondary">
      <ul className="space-y-1">
        <li>Configured API: {presentApiStyle(provider.apiStyle)}</li>
        <li>
          GoatCitadel uses: {presentApiStyle(executed)}
          {executed !== provider.apiStyle ? " (differs from the configured API)" : ""}
        </li>
        <li>
          Runtime: {local ? "Local runtime" : "Remote provider"} ·{" "}
          {local ? "Local endpoint detected" : "Network endpoint detected"}
        </li>
        <li>Credential: {credential.meta}</li>
        <li>Provider's suggested model: {provider.defaultModel || "Not set"}</li>
      </ul>
      <div>
        <p className="font-medium text-fg">Capabilities</p>
        <ul aria-label={`${provider.label} capabilities`} className="mt-1 flex flex-wrap gap-2">
          {capabilities.length ? (
            capabilities.map((capability) => (
              <li key={capability} className="rounded-md border border-line px-2 py-1 text-xs">
                {capability}
              </li>
            ))
          ) : (
            <li className="text-xs text-fg-muted">No declared capabilities</li>
          )}
        </ul>
      </div>
      {credential.known ? (
        <ul aria-label={`${provider.label} readiness checklist`} className="divide-y divide-line-subtle">
          {checklist.map((item) => (
            <li key={item.id} className="py-2">
              <p className="font-medium text-fg">
                {item.label} · {item.actionLabel}
              </p>
              <p>{item.description}</p>
              <p className="text-xs text-fg-muted">{item.meta}</p>
            </li>
          ))}
        </ul>
      ) : credentialStatus ? null : (
        <p role="status" className="text-sm text-fg-muted">
          {credential.failed
            ? "The readiness checklist needs the credential status, which could not be read."
            : "Reading the credential status…"}
        </p>
      )}
    </div>
  );
}

/**
 * Read-only connection evidence for one provider: configured versus executed API, posture, capabilities and a
 * readiness checklist. Credential status is read only when the details are opened. Actions stay with their owners.
 */
export function ProviderConnectionEvidence({
  provider,
  request,
  credentialStatus,
}: {
  provider: ProviderModelCatalogOption;
  request?: LlmProviderConfig["request"];
  credentialStatus?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className="mt-3 border-t border-line-subtle pt-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="min-h-11 cursor-pointer text-sm font-semibold text-fg">Connection details</summary>
      {open ? <Body provider={provider} request={request} credentialStatus={credentialStatus} /> : null}
    </details>
  );
}
