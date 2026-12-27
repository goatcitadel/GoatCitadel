import type { CronReviewItem, CronRunDiff } from "@goatcitadel/contracts";
import type { CronJobRecordResponse, CronJobsResponse } from "./types.js";
import { request } from "./client-core.js";

type CronJobAction = CronJobRecordResponse["action"];

export interface CronRunNowResponse {
  jobId: string;
  runId: string;
  status: "ok" | "pending";
  force?: boolean;
  childDurableRunId?: string;
  childDurableStatus?: string;
  childTurnId?: string;
  profilePosture?: string;
  /** Present when the run settled but its handler reported it did no work. */
  skipReason?: string;
}

export async function fetchCronJobs(options?: { signal?: AbortSignal }): Promise<CronJobsResponse> {
  return request<CronJobsResponse>("/api/v1/cron/jobs", options?.signal ? { signal: options.signal } : undefined);
}

export async function fetchCronJob(jobId: string, options?: { signal?: AbortSignal }): Promise<CronJobRecordResponse> {
  return request<CronJobRecordResponse>(
    `/api/v1/cron/jobs/${encodeURIComponent(jobId)}`,
    options?.signal ? { signal: options.signal } : undefined,
  );
}

export async function createCronJob(input: {
  jobId: string;
  name: string;
  action?: CronJobAction;
  actionConfig?: Record<string, unknown>;
  description?: string;
  schedule: string;
  enabled?: boolean;
  endAt?: string;
  workdir?: string;
  contextFrom?: string;
}): Promise<CronJobRecordResponse> {
  return request<CronJobRecordResponse>("/api/v1/cron/jobs", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateCronJob(
  jobId: string,
  input: {
    expectedRevision: number;
    name?: string;
    action?: CronJobAction;
    actionConfig?: Record<string, unknown> | null;
    description?: string;
    schedule?: string;
    enabled?: boolean;
    endAt?: string | null;
    workdir?: string | null;
    contextFrom?: string | null;
  },
): Promise<CronJobRecordResponse> {
  return request<CronJobRecordResponse>(`/api/v1/cron/jobs/${encodeURIComponent(jobId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function startCronJob(jobId: string, expectedRevision: number): Promise<CronJobRecordResponse> {
  return request<CronJobRecordResponse>(`/api/v1/cron/jobs/${encodeURIComponent(jobId)}/start`, {
    method: "POST",
    body: JSON.stringify({ expectedRevision }),
  });
}

export async function pauseCronJob(jobId: string, expectedRevision: number): Promise<CronJobRecordResponse> {
  return request<CronJobRecordResponse>(`/api/v1/cron/jobs/${encodeURIComponent(jobId)}/pause`, {
    method: "POST",
    body: JSON.stringify({ expectedRevision }),
  });
}

export async function runCronJobNow(jobId: string): Promise<CronRunNowResponse> {
  return request<CronRunNowResponse>(`/api/v1/cron/jobs/${encodeURIComponent(jobId)}/run`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function fetchCronReviewQueue(limit = 200): Promise<{ items: CronReviewItem[] }> {
  return request<{ items: CronReviewItem[] }>(`/api/v1/cron/review-queue?limit=${Math.max(1, Math.min(limit, 1000))}`);
}

export async function retryCronReviewQueueItem(itemId: string): Promise<CronReviewItem> {
  return request<CronReviewItem>(`/api/v1/cron/review-queue/${encodeURIComponent(itemId)}/retry`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function dismissCronReviewQueueItem(itemId: string): Promise<CronReviewItem> {
  return request<CronReviewItem>(`/api/v1/cron/review-queue/${encodeURIComponent(itemId)}/dismiss`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function fetchCronRunDiff(runId: string): Promise<CronRunDiff> {
  return request<CronRunDiff>(`/api/v1/cron/runs/${encodeURIComponent(runId)}/diff`);
}

export async function deleteCronJob(
  jobId: string,
  expectedRevision: number,
): Promise<{ deleted: boolean; jobId: string }> {
  return request<{ deleted: boolean; jobId: string }>(
    `/api/v1/cron/jobs/${encodeURIComponent(jobId)}?expectedRevision=${encodeURIComponent(String(expectedRevision))}`,
    { method: "DELETE" },
  );
}
