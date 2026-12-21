import type {
  ApprovalRequest,
  ChatStreamUsageRecord,
  DurableChildWatcherCatchUpResult,
  DurableChildWatcherCreateRequest,
  DurableChildWatcherRecord,
  DurableBackgroundTaskControlRequest,
  DurableBackgroundTaskControlResponse,
  DurableBackgroundTaskRailResponse,
  DurableCheckpointRecord,
  DurableDeadLetterRecord,
  ExternalSideEffectReplayWorkflowPayload,
  DurableRunCreateRequest,
  DurableRunDetail,
  DurableRunRecord,
  DurableRunHistoryPage,
  DurableRunHistoryQuery,
  DurableRunTimelineEvent,
  DurableWakeResult,
  MemoryContextPack,
  RuntimeLifecycleResponse,
  RuntimeLifecycleTurnSummary,
  RuntimeLifecycleToolRunSummary,
} from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl, request } from "./client-core.js";
import { getGatewayAccessRevision, getGatewayCallerScopeRevision } from "./access-scope.js";
import { ApiRequestError } from "./http-internal.js";

export type RunTraceAvailabilityState = "available" | "not_available" | "unknown";

export interface ObserveRunTraceArtifact {
  artifactId: string;
  sessionId: string;
  workspaceId?: string;
  projectId?: string;
  turnId: string;
  title: string;
  kind: string;
  language?: string;
  sourceSurface: string;
  version: number;
  supersedesArtifactId?: string;
  providerId?: string;
  model?: string;
  sourceBlockIndex?: number;
  contentHash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ObserveRunTraceError {
  source: "durable_run" | "checkpoint" | "timeline" | "turn" | "tool";
  id: string;
  message: string;
  createdAt?: string;
}

export interface ObserveRunTraceProviderUsageItem {
  turnId: string;
  sessionId: string;
  providerId?: string;
  model?: string;
  usage?: ChatStreamUsageRecord;
  latencyMs?: number;
  providerCallCount?: number;
  costUsd?: number;
  costSource?: string;
}

export interface ObserveRunTraceResponse {
  version: "observe.run_trace.v1";
  generatedAt: string;
  runId: string;
  run: DurableRunRecord;
  durable: {
    checkpoints: {
      state: RunTraceAvailabilityState;
      items: DurableCheckpointRecord[];
    };
    timeline: {
      state: RunTraceAvailabilityState;
      items: DurableRunTimelineEvent[];
    };
  };
  lifecycle: {
    state: RunTraceAvailabilityState;
    response?: RuntimeLifecycleResponse;
    error?: string;
  };
  session: {
    state: RunTraceAvailabilityState;
    item?: RuntimeLifecycleResponse["session"];
    summary?: RuntimeLifecycleResponse["sessionSummary"];
  };
  thread: {
    state: RunTraceAvailabilityState;
    turns: RuntimeLifecycleTurnSummary[];
  };
  approvals: {
    state: RunTraceAvailabilityState;
    items: ApprovalRequest[];
    missingIds: string[];
  };
  toolCalls: {
    state: RunTraceAvailabilityState;
    items: RuntimeLifecycleToolRunSummary[];
  };
  memoryContext: {
    state: RunTraceAvailabilityState;
    items: MemoryContextPack[];
    error?: string;
  };
  providerUsage: {
    state: RunTraceAvailabilityState;
    items: ObserveRunTraceProviderUsageItem[];
    totals: {
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      costUsd?: number;
    };
  };
  artifacts: {
    state: RunTraceAvailabilityState;
    items: ObserveRunTraceArtifact[];
    error?: string;
  };
  errors: {
    state: RunTraceAvailabilityState;
    items: ObserveRunTraceError[];
  };
  posture: {
    readOnly: true;
    sideEffectPosture: "audit_only";
    audit: {
      state: "available";
      note: string;
    };
    replay: {
      state: RunTraceAvailabilityState;
      checkpointIds: string[];
      note: string;
    };
    resume: {
      state: RunTraceAvailabilityState;
      eligible: boolean;
      endpoint?: string;
      note: string;
    };
  };
}

export interface ObserveRunTraceExportResponse {
  version: "observe.run_trace_export.v1";
  generatedAt: string;
  runId: string;
  format: "json";
  contentType: "application/json";
  filename: string;
  sourceEndpoint: string;
  posture: {
    readOnly: true;
    sideEffectPosture: "audit_only";
    note: string;
  };
  trace: ObserveRunTraceResponse;
  content: string;
}

export async function createDurableRun(input: DurableRunCreateRequest): Promise<DurableRunRecord> {
  return request<DurableRunRecord>("/api/v1/durable/runs", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function createExternalSideEffectReplayAuditRun(
  input: Omit<ExternalSideEffectReplayWorkflowPayload, "version" | "requestedAt"> & { requestedAt?: string },
): Promise<DurableRunRecord> {
  const { requestedAt, ...payload } = input;
  return createDurableRun({
    workflowKey: "external_side_effect.replay",
    payload: {
      version: "external_side_effect.replay.v1",
      ...payload,
      requestedAt: requestedAt ?? new Date().toISOString(),
    },
    metadata: {
      source: "mission-control.settings.external-side-effects",
      posture: "replay_audit",
      sideEffectPosture: "eligibility_check",
    },
  });
}

export async function fetchDurableRun(runId: string): Promise<DurableRunDetail> {
  return request<DurableRunDetail>(`/api/v1/durable/runs/${encodeURIComponent(runId)}`);
}

export async function fetchDurableRuns(limit = 100): Promise<{ items: DurableRunRecord[] }> {
  return request<{ items: DurableRunRecord[] }>(`/api/v1/durable/runs?limit=${Math.max(1, Math.min(limit, 500))}`);
}

export async function fetchDurableRunHistory(
  query: DurableRunHistoryQuery,
  options?: { signal?: AbortSignal },
): Promise<DurableRunHistoryPage> {
  const params = new URLSearchParams({ workspaceId: query.workspaceId });
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.cursor !== undefined) params.set("cursor", query.cursor);
  return request<DurableRunHistoryPage>(
    `/api/v1/durable/runs?${params.toString()}`,
    options?.signal ? { signal: options.signal, cache: "no-store" } : undefined,
  );
}

export async function fetchDurableDeadLetters(limit = 100): Promise<{ items: DurableDeadLetterRecord[] }> {
  return request<{ items: DurableDeadLetterRecord[] }>(
    `/api/v1/durable/dead-letters?limit=${Math.max(1, Math.min(limit, 500))}`,
  );
}

/** One stopped run's dead letter by id. */
export async function fetchDurableDeadLetter(
  deadLetterId: string,
  options: { signal?: AbortSignal } = {},
): Promise<DurableDeadLetterRecord> {
  return request<DurableDeadLetterRecord>(
    `/api/v1/durable/dead-letters/${encodeURIComponent(deadLetterId)}`,
    options.signal ? { signal: options.signal } : undefined,
  );
}

export async function fetchObserveRunTrace(runId: string): Promise<ObserveRunTraceResponse> {
  return request<ObserveRunTraceResponse>(`/api/v1/observe/runs/${encodeURIComponent(runId)}/trace`);
}

export async function exportObserveRunTrace(runId: string): Promise<ObserveRunTraceExportResponse> {
  return request<ObserveRunTraceExportResponse>(`/api/v1/observe/runs/${encodeURIComponent(runId)}/trace/export`);
}

export async function fetchDurableRunTimeline(
  runId: string,
  limit = 300,
): Promise<{ items: DurableRunTimelineEvent[] }> {
  return request<{ items: DurableRunTimelineEvent[] }>(
    `/api/v1/durable/runs/${encodeURIComponent(runId)}/timeline?limit=${Math.max(1, Math.min(limit, 2000))}`,
  );
}

export async function watchDurableChildRun(
  parentRunId: string,
  childRunId: string,
  input: Omit<DurableChildWatcherCreateRequest, "parentRunId" | "childRunId"> = {},
): Promise<DurableChildWatcherRecord> {
  return request<DurableChildWatcherRecord>(
    `/api/v1/durable/runs/${encodeURIComponent(parentRunId)}/children/${encodeURIComponent(childRunId)}/watch`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export async function fetchDurableChildWatchers(
  parentRunId: string,
  limit = 200,
): Promise<{ items: DurableChildWatcherRecord[] }> {
  return request<{ items: DurableChildWatcherRecord[] }>(
    `/api/v1/durable/runs/${encodeURIComponent(parentRunId)}/child-watchers?limit=${Math.max(1, Math.min(limit, 500))}`,
  );
}

export async function fetchDurableBackgroundTaskRail(
  parentRunId: string,
  input: { workspaceId: string; sessionId: string },
  options?: { signal?: AbortSignal },
): Promise<DurableBackgroundTaskRailResponse> {
  const expected = { parentRunId, workspaceId: input.workspaceId, sessionId: input.sessionId };
  const query = new URLSearchParams({ workspaceId: expected.workspaceId, sessionId: expected.sessionId });
  const path = `/api/v1/durable/runs/${encodeURIComponent(parentRunId)}/background-tasks?${query.toString()}`;
  const signal = options?.signal;
  const assertCurrent = durableBackgroundTaskScopeFence("GET", path, signal);
  const payload = await request<unknown>(path, { cache: "no-store", ...(signal ? { signal } : {}) });
  assertCurrent();
  const { parseDurableBackgroundTaskRail } = await import("./durable-background-task-validation.js");
  assertCurrent();
  try {
    return parseDurableBackgroundTaskRail(payload, expected);
  } catch (cause) {
    // A successful status can still carry a malformed response or another run's rail.
    throw new ApiRequestError("Gateway returned an invalid durable background-task envelope.", {
      kind: "protocol",
      method: "GET",
      path,
      cause,
    });
  }
}

export async function controlDurableBackgroundTask(
  parentRunId: string,
  watcherId: string,
  input: DurableBackgroundTaskControlRequest,
): Promise<DurableBackgroundTaskControlResponse> {
  const path = `/api/v1/durable/runs/${encodeURIComponent(parentRunId)}/background-tasks/${encodeURIComponent(watcherId)}/control`;
  const assertCurrent = durableBackgroundTaskScopeFence("POST", path);
  const snapshot = { ...input };
  const body = JSON.stringify(snapshot);
  const expected = { parentRunId, watcherId, workspaceId: snapshot.workspaceId, sessionId: snapshot.sessionId, action: snapshot.action };
  // A failed or stale validator load must never send a governed mutation.
  const { parseDurableBackgroundTaskControlResponse } = await import("./durable-background-task-validation.js");
  assertCurrent();
  const payload = await request<unknown>(path, { method: "POST", body });
  assertCurrent();
  return parseDurableBackgroundTaskControlResponse(payload, expected);
}

function durableBackgroundTaskScopeFence(method: "GET" | "POST", path: string, signal?: AbortSignal): () => void {
  const installation = getGatewayApiBaseUrl();
  const accessRevision = getGatewayAccessRevision();
  const callerRevision = getGatewayCallerScopeRevision();
  return () => {
    signal?.throwIfAborted();
    if (installation !== getGatewayApiBaseUrl() || accessRevision !== getGatewayAccessRevision() || callerRevision !== getGatewayCallerScopeRevision()) {
      throw new ApiRequestError("Gateway access changed while durable background-task validation was pending. Refresh current caller state.", { kind: "protocol", method, path });
    }
  };
}

export async function detachDurableChildWatcher(watcherId: string): Promise<DurableChildWatcherRecord> {
  return request<DurableChildWatcherRecord>(`/api/v1/durable/child-watchers/${encodeURIComponent(watcherId)}/detach`, {
    method: "POST",
    body: "{}",
  });
}

export async function reattachDurableChildWatcher(watcherId: string): Promise<DurableChildWatcherCatchUpResult> {
  return request<DurableChildWatcherCatchUpResult>(
    `/api/v1/durable/child-watchers/${encodeURIComponent(watcherId)}/reattach`,
    { method: "POST", body: "{}" },
  );
}

export async function closeDurableChildWatcher(watcherId: string): Promise<DurableChildWatcherRecord> {
  return request<DurableChildWatcherRecord>(`/api/v1/durable/child-watchers/${encodeURIComponent(watcherId)}/close`, {
    method: "POST",
    body: "{}",
  });
}

export async function pauseDurableRun(runId: string, _actorId?: string): Promise<DurableRunRecord> {
  return request<DurableRunRecord>(`/api/v1/durable/runs/${encodeURIComponent(runId)}/pause`, {
    method: "POST",
    // The Gateway derives the actor from the authenticated principal. Never
    // let a browser-supplied actor override that authority boundary.
    body: "{}",
  });
}

export async function resumeDurableRun(runId: string, _actorId?: string): Promise<DurableRunRecord> {
  return request<DurableRunRecord>(`/api/v1/durable/runs/${encodeURIComponent(runId)}/resume`, {
    method: "POST",
    body: "{}",
  });
}

export async function cancelDurableRun(runId: string, _actorId?: string): Promise<DurableRunRecord> {
  return request<DurableRunRecord>(`/api/v1/durable/runs/${encodeURIComponent(runId)}/cancel`, {
    method: "POST",
    body: "{}",
  });
}

export async function retryDurableRun(
  runId: string,
  input?: { reason?: string; actorId?: string },
): Promise<DurableRunRecord> {
  return request<DurableRunRecord>(`/api/v1/durable/runs/${encodeURIComponent(runId)}/retry`, {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  });
}

export async function wakeDurableRun(
  runId: string,
  input: { eventKey: string; payload?: Record<string, unknown>; correlationId?: string },
): Promise<DurableWakeResult> {
  return request<DurableWakeResult>(`/api/v1/durable/runs/${encodeURIComponent(runId)}/events/wake`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function recoverDurableDeadLetter(entryId: string, actorId?: string): Promise<DurableRunRecord> {
  return request<DurableRunRecord>(`/api/v1/durable/dead-letters/${encodeURIComponent(entryId)}/recover`, {
    method: "POST",
    body: JSON.stringify({ actorId }),
  });
}
