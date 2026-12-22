import type { PromptPackRecord, PromptPackTemplateMatch, PromptPackTestRecord } from "@goatcitadel/contracts";
import { request } from "./client-core.js";
import { SAFE_REQUEST_TIMEOUT_MS } from "./http-internal";

export async function fetchPromptPacks(limit = 200): Promise<{ items: PromptPackRecord[] }> {
  return request<{ items: PromptPackRecord[] }>(`/api/v1/prompt-packs?limit=${Math.max(1, Math.min(limit, 2000))}`);
}

export async function fetchPromptPackTests(packId: string, limit = 2000): Promise<{ items: PromptPackTestRecord[] }> {
  return request<{ items: PromptPackTestRecord[] }>(
    `/api/v1/prompt-packs/${encodeURIComponent(packId)}/tests?limit=${Math.max(1, Math.min(limit, 2000))}`,
  );
}

export async function searchPromptPackTemplates(query: string): Promise<{ items: PromptPackTemplateMatch[] }> {
  // The palette may contain an unsent draft. Request URLs appear in exported diagnostics.
  return request<{ items: PromptPackTemplateMatch[] }>("/api/v1/prompt-packs/templates/search", {
    method: "POST",
    timeoutMs: SAFE_REQUEST_TIMEOUT_MS,
    body: JSON.stringify({ q: query.slice(0, 256) }),
  });
}

// Optional destination operations retain their public bindings and shared request owner.
export {
  importPromptPack,
  previewPromptPackImport,
  fetchPromptPackBuiltins,
  fetchPromptPackSecurityGates,
  importBuiltinPromptPack,
  importBuiltinPromptPackIfAbsent,
  runPromptPackTest,
  scorePromptPackTest,
  autoScorePromptPackTest,
  fetchPromptPackReviews,
  autoScorePromptPackBatch,
  fetchPromptPackReport,
  runPromptPackBenchmark,
  fetchPromptPackBenchmark,
  cancelPromptPackBenchmark,
  runPromptPackReplayRegression,
  createPromptRetuneCampaign,
  fetchPromptRetuneCampaigns,
  fetchPromptRetuneCampaign,
  startPromptRetuneNoise,
  startPromptRetuneCandidate,
  dispositionPromptRetunePass,
  cancelPromptRetuneCampaign,
  fetchPromptPackReplayRegressionStatus,
  fetchPromptPackTrends,
  fetchPromptPackExport,
  exportPromptPackReport,
  resetPromptPack,
} from "./prompt-packs-operations.js";
