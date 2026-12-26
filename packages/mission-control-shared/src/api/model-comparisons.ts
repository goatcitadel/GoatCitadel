import type {
  ModelComparisonCreateRequest,
  ModelComparisonJudgeRequest,
  ModelComparisonJudgment,
  ModelComparisonRun,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

export async function createModelComparison(input: ModelComparisonCreateRequest): Promise<ModelComparisonRun> {
  return request<ModelComparisonRun>("/api/v1/model-comparisons", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchModelComparison(comparisonId: string): Promise<ModelComparisonRun> {
  return request<ModelComparisonRun>(`/api/v1/model-comparisons/${encodeURIComponent(comparisonId)}`);
}

/** Every pack's comparisons, or one pack's. One pack's say which answers are there, without their text. */
export async function listModelComparisons(limit = 50, packId?: string): Promise<{ items: ModelComparisonRun[] }> {
  const pack = packId ? `&packId=${encodeURIComponent(packId)}` : "";
  return request<{ items: ModelComparisonRun[] }>(
    `/api/v1/model-comparisons?limit=${Math.max(1, Math.min(limit, 200))}${pack}`,
  );
}

export async function deleteModelComparison(comparisonId: string): Promise<{ deleted: true }> {
  return request<{ deleted: true }>(`/api/v1/model-comparisons/${encodeURIComponent(comparisonId)}`, {
    method: "DELETE",
  });
}

export async function judgeModelComparison(
  comparisonId: string,
  input: ModelComparisonJudgeRequest,
): Promise<ModelComparisonJudgment> {
  return request<ModelComparisonJudgment>(`/api/v1/model-comparisons/${encodeURIComponent(comparisonId)}/judgments`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function runModelComparison(comparisonId: string): Promise<ModelComparisonRun> {
  return request<ModelComparisonRun>(`/api/v1/model-comparisons/${encodeURIComponent(comparisonId)}/run`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function cancelModelComparison(comparisonId: string): Promise<ModelComparisonRun> {
  return request<ModelComparisonRun>(`/api/v1/model-comparisons/${encodeURIComponent(comparisonId)}/cancel`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}
