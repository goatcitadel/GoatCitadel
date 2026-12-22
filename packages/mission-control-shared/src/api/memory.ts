import { validateMemoryForgetRequest } from "@goatcitadel/contracts";
import type {
  DocsIngestInput,
  KnowledgeApprovalResult,
  KnowledgeApprovalResultQuery,
  KnowledgeDocumentListResponse,
  EmbeddingIndexInput,
  EmbeddingQueryInput,
  MemoryBatchMutationRequest,
  MemoryChangeEvent,
  MemoryContextPack,
  MemoryDecisionInput,
  MemoryDecisionRecord,
  MemoryDecisionRetrospectiveInput,
  MemoryEntityInput,
  MemoryEntityRecord,
  MemoryFeedbackInput,
  MemoryFeedbackKind,
  MemoryFeedbackRecord,
  MemoryFeedbackStatus,
  MemoryFeedbackTargetKind,
  MemoryForgetRequest,
  MemoryItemListPage,
  MemoryItemListQuery,
  MemoryLearningRecord,
  MemoryLifecyclePatch,
  MemoryMaintenancePolicyUpdateInput,
  MemoryMaintenancePolicyRecord,
  MemoryMaintenanceProvenanceRecord,
  MemoryMaintenanceRecommendationAcceptInput,
  MemoryMaintenanceRecommendationAcceptance,
  MemoryMaintenanceRecommendationDecisionInput,
  MemoryMaintenanceRecommendationRecord,
  MemoryMaintenanceRunNowInput,
  MemoryMaintenanceRunRecord,
  MemoryMaintenanceStatusRecord,
  MemoryQualityIssueListRequest,
  MemoryQualityIssuePatchInput,
  MemoryQualityIssueRecord,
  MemoryQualityScanRequest,
  MemoryQualityScanResponse,
  MemoryRelationInput,
  MemoryRelationRecord,
  MemoryQmdStatsResponse,
  MemoryRetrievalBenchmarkRequest,
  MemoryRetrievalBenchmarkResponse,
  MemoryRetrievalStatusResponse,
  MemoryRecallRequest,
  MemoryRecallResponse,
  MemorySearchQuery,
  MemoryWriteInput,
  ToolInvokeResult,
  TraceMemoryCandidateInput,
  TraceMemoryCandidateDecisionInput,
  TraceMemoryCandidatePromoteInput,
  TraceMemoryCandidateEditInput,
  MemoryTraceReconciliationPreview,
  TraceMemoryCandidateRecord,
  TraceMemoryCandidateStatus,
} from "@goatcitadel/contracts";

import { request } from "./client-core.js";

type LegacyMemoryForgetClientRequest = MemoryForgetRequest & {
  /** @deprecated Gateway HTTP routes derive actor authority from authenticated request context. */
  actorId?: string;
};

/**
 * HX-402 P1: operator memory mutation verbs are approval-first. The gateway
 * answers with a pending `memory.lifecycle` approval envelope (202); the
 * mutation itself only executes through the recovered approval effect after
 * the approval resolves.
 */
export interface MemoryLifecyclePendingApproval {
  approvalId: string;
  status: string;
  kind: "memory.lifecycle";
  action: "item_updated" | "items_forgotten" | "batch_mutated";
  subjectKind: "memory_item" | "memory_item_batch";
  subjectId?: string;
  workspaceId: string;
  requestSha256: string;
  expectedStateSha256: string;
  expiresAt?: string;
  createdAt: string;
  replayed: boolean;
  itemIds: string[];
}

export interface MemoryMutationApprovalEnvelope {
  pendingApproval: MemoryLifecyclePendingApproval;
}

/** Forget requests that match zero active items are pure no-ops: no approval, no mutation. */
export interface MemoryForgetNoMutationOutcome {
  pendingApproval: null;
  noMutationRequired: true;
  matchedCount: number;
  alreadyForgottenCount: number;
}

export type MemoryForgetApprovalOutcome = MemoryMutationApprovalEnvelope | MemoryForgetNoMutationOutcome;

export function isMemoryMutationApprovalEnvelope(value: unknown): value is MemoryMutationApprovalEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const pendingApproval = (value as { pendingApproval?: unknown }).pendingApproval;
  if (!pendingApproval || typeof pendingApproval !== "object" || Array.isArray(pendingApproval)) return false;
  const candidate = pendingApproval as Partial<MemoryLifecyclePendingApproval>;
  return (
    typeof candidate.approvalId === "string" &&
    candidate.approvalId.length > 0 &&
    candidate.kind === "memory.lifecycle" &&
    (candidate.action === "item_updated" ||
      candidate.action === "items_forgotten" ||
      candidate.action === "batch_mutated") &&
    typeof candidate.workspaceId === "string" &&
    typeof candidate.requestSha256 === "string" &&
    Array.isArray(candidate.itemIds)
  );
}

export async function knowledgeMemoryWrite(
  input: MemoryWriteInput,
): Promise<ToolInvokeResult | Record<string, unknown>> {
  return request<ToolInvokeResult | Record<string, unknown>>("/api/v1/knowledge/memory/write", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function knowledgeMemorySearch(
  input: MemorySearchQuery,
): Promise<ToolInvokeResult | Record<string, unknown>> {
  return request<ToolInvokeResult | Record<string, unknown>>("/api/v1/knowledge/memory/search", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function knowledgeDocsIngest(input: DocsIngestInput): Promise<ToolInvokeResult | Record<string, unknown>> {
  return request<ToolInvokeResult | Record<string, unknown>>("/api/v1/knowledge/docs/ingest", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function knowledgeEmbeddingsIndex(
  input: EmbeddingIndexInput,
): Promise<ToolInvokeResult | Record<string, unknown>> {
  return request<ToolInvokeResult | Record<string, unknown>>("/api/v1/knowledge/embeddings/index", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchKnowledgeApprovalResult(
  approvalId: string,
  input: KnowledgeApprovalResultQuery,
): Promise<KnowledgeApprovalResult> {
  const query = new URLSearchParams({
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    toolName: input.toolName,
  });
  return request<KnowledgeApprovalResult>(
    `/api/v1/knowledge/approvals/${encodeURIComponent(approvalId)}/result?${query}`,
  );
}

export async function knowledgeEmbeddingsQuery(
  input: EmbeddingQueryInput,
): Promise<ToolInvokeResult | Record<string, unknown>> {
  return request<ToolInvokeResult | Record<string, unknown>>("/api/v1/knowledge/embeddings/query", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchMemoryFiles(
  dir = "memory",
): Promise<{ items: Array<{ relativePath: string; size: number; modifiedAt: string }> }> {
  return request<{ items: Array<{ relativePath: string; size: number; modifiedAt: string }> }>(
    `/api/v1/memory/files?dir=${encodeURIComponent(dir)}`,
  );
}

export async function composeMemoryContext(input: {
  scope: "chat" | "orchestration";
  prompt: string;
  sessionId?: string;
  taskId?: string;
  runId?: string;
  phaseId?: string;
  citadelId?: string;
  workspaceId?: string;
  workspace?: string;
  relationScope?: "self" | "peer" | "project";
  maxContextTokens?: number;
  forceRefresh?: boolean;
  queryEmbedding?: number[];
}): Promise<MemoryContextPack> {
  return request<MemoryContextPack>("/api/v1/memory/context/compose", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchMemoryContext(contextId: string): Promise<MemoryContextPack> {
  return request<MemoryContextPack>(`/api/v1/memory/context/${encodeURIComponent(contextId)}`);
}

export async function fetchMemoryQmdStats(
  from?: string,
  to?: string,
  limit = 60,
): Promise<MemoryQmdStatsResponse & { recent: MemoryContextPack[] }> {
  const search = new URLSearchParams();
  if (from) search.set("from", from);
  if (to) search.set("to", to);
  search.set("limit", String(limit));
  return request<MemoryQmdStatsResponse & { recent: MemoryContextPack[] }>(
    `/api/v1/memory/qmd/stats?${search.toString()}`,
  );
}

export async function fetchMemoryRetrievalStatus(): Promise<MemoryRetrievalStatusResponse> {
  return request<MemoryRetrievalStatusResponse>("/api/v1/memory/retrieval/status");
}

export async function runMemoryRetrievalBenchmark(
  input: MemoryRetrievalBenchmarkRequest,
): Promise<MemoryRetrievalBenchmarkResponse> {
  return request<MemoryRetrievalBenchmarkResponse>("/api/v1/memory/retrieval-benchmark", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function recallMemory(input: MemoryRecallRequest): Promise<MemoryRecallResponse> {
  return request<MemoryRecallResponse>("/api/v1/memory/recall", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchMemoryFeedback(input?: {
  workspaceId?: string;
  kind?: MemoryFeedbackKind | "all";
  status?: MemoryFeedbackStatus | "all";
  targetKind?: MemoryFeedbackTargetKind;
  limit?: number;
}): Promise<{ items: MemoryFeedbackRecord[] }> {
  const params = new URLSearchParams();
  if (input?.workspaceId) params.set("workspaceId", input.workspaceId);
  if (input?.kind) params.set("kind", input.kind);
  if (input?.status) params.set("status", input.status);
  if (input?.targetKind) params.set("targetKind", input.targetKind);
  params.set("limit", String(Math.max(1, Math.min(input?.limit ?? 100, 500))));
  return request<{ items: MemoryFeedbackRecord[] }>(`/api/v1/memory/feedback?${params.toString()}`);
}

export async function recordMemoryFeedback(input: MemoryFeedbackInput): Promise<MemoryFeedbackRecord> {
  return request<MemoryFeedbackRecord>("/api/v1/memory/feedback", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchMemoryQualityIssues(
  input: MemoryQualityIssueListRequest = {},
): Promise<{ items: MemoryQualityIssueRecord[] }> {
  const params = new URLSearchParams();
  if (input.workspaceId) params.set("workspaceId", input.workspaceId);
  if (input.kind) params.set("kind", input.kind);
  if (input.status) params.set("status", input.status);
  if (input.targetKind) params.set("targetKind", input.targetKind);
  params.set("limit", String(Math.max(1, Math.min(input.limit ?? 100, 500))));
  return request<{ items: MemoryQualityIssueRecord[] }>(`/api/v1/memory/quality/issues?${params.toString()}`);
}

export async function runMemoryQualityScan(input: MemoryQualityScanRequest): Promise<MemoryQualityScanResponse> {
  return request<MemoryQualityScanResponse>("/api/v1/memory/quality/scan", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function patchMemoryQualityIssue(
  issueId: string,
  input: MemoryQualityIssuePatchInput,
): Promise<MemoryQualityIssueRecord> {
  return request<MemoryQualityIssueRecord>(`/api/v1/memory/quality/issues/${encodeURIComponent(issueId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function fetchTraceMemoryCandidates(input?: {
  reconciliationCursor?: string;
  workspaceId?: string;
  status?: TraceMemoryCandidateStatus | "all";
  limit?: number;
}): Promise<{ items: TraceMemoryCandidateRecord[]; reconciliationPreview?: MemoryTraceReconciliationPreview }> {
  const params = new URLSearchParams();
  if (input?.workspaceId) params.set("workspaceId", input.workspaceId);
  if (input?.reconciliationCursor) params.set("reconciliationCursor", input.reconciliationCursor);
  if (input?.status) params.set("status", input.status);
  params.set("limit", String(Math.max(1, Math.min(input?.limit ?? 100, 500))));
  return request<{ items: TraceMemoryCandidateRecord[]; reconciliationPreview?: MemoryTraceReconciliationPreview }>(
    `/api/v1/memory/trace-candidates?${params.toString()}`,
  );
}

/** One trace-memory proposal by id, within its workspace. */
export async function fetchTraceMemoryCandidate(
  candidateId: string,
  options: { workspaceId?: string; signal?: AbortSignal } = {},
): Promise<TraceMemoryCandidateRecord> {
  const query = options.workspaceId?.trim() ? `?workspaceId=${encodeURIComponent(options.workspaceId.trim())}` : "";
  return request<TraceMemoryCandidateRecord>(
    `/api/v1/memory/trace-candidates/${encodeURIComponent(candidateId)}${query}`,
    options.signal ? { signal: options.signal } : undefined,
  );
}

export async function proposeTraceMemoryCandidate(
  input: TraceMemoryCandidateInput,
): Promise<TraceMemoryCandidateRecord> {
  return request<TraceMemoryCandidateRecord>("/api/v1/memory/trace-candidates", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function editTraceMemoryCandidate(candidateId: string, input: TraceMemoryCandidateEditInput) {
  return request<TraceMemoryCandidateRecord>(`/api/v1/memory/trace-candidates/${encodeURIComponent(candidateId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function promoteTraceMemoryCandidate(
  candidateId: string,
  review: TraceMemoryCandidatePromoteInput,
): Promise<MemoryLearningRecord> {
  if (!review.expectedReviewHash) throw new Error("Refresh the memory proposal before deciding.");
  return request<MemoryLearningRecord>(`/api/v1/memory/trace-candidates/${encodeURIComponent(candidateId)}/promote`, {
    method: "POST",
    body: JSON.stringify(review),
  });
}

export async function rejectTraceMemoryCandidate(
  candidateId: string,
  review: TraceMemoryCandidateDecisionInput,
): Promise<TraceMemoryCandidateRecord> {
  if (!review.expectedReviewHash) throw new Error("Refresh the memory proposal before deciding.");
  return request<TraceMemoryCandidateRecord>(
    `/api/v1/memory/trace-candidates/${encodeURIComponent(candidateId)}/reject`,
    { method: "POST", body: JSON.stringify(review) },
  );
}

export function fetchTrustedMemoryLearnings(
  workspaceId: string,
  limit?: number,
  query?: string,
): Promise<{ items: MemoryLearningRecord[] }> {
  const params = new URLSearchParams({ workspaceId, status: "trusted" });
  if (limit) params.set("limit", String(limit));
  if (query) params.set("query", query);
  return request<{ items: MemoryLearningRecord[] }>(`/api/v1/memory/learnings?${params.toString()}`);
}

/** Saves new words for a saved lesson, keeping where it came from. Refused if the lesson changed since it was read. */
export function rewordMemoryLearning(
  lesson: Pick<
    MemoryLearningRecord,
    "learningId" | "workspaceId" | "key" | "type" | "confidence" | "sourceHash" | "sourceRefs" | "fileRefs"
  >,
  insight: string,
): Promise<{ previous: MemoryLearningRecord; next: MemoryLearningRecord }> {
  return request(`/api/v1/memory/learnings/${encodeURIComponent(lesson.learningId)}/supersede`, {
    method: "POST",
    body: JSON.stringify({
      workspaceId: lesson.workspaceId,
      key: lesson.key,
      type: lesson.type,
      insight,
      confidence: lesson.confidence,
      sourceRefs: lesson.sourceRefs,
      fileRefs: lesson.fileRefs,
      correctionTarget: { sourceRef: lesson.learningId, expectedSourceHash: lesson.sourceHash },
    }),
  });
}

/** Forgets a saved lesson. Refused if the lesson changed since it was read. */
export function forgetMemoryLearning(
  lesson: Pick<MemoryLearningRecord, "learningId" | "sourceHash">,
): Promise<MemoryLearningRecord> {
  return request(`/api/v1/memory/learnings/${encodeURIComponent(lesson.learningId)}/forget`, {
    method: "POST",
    body: JSON.stringify({ expectedSourceHash: lesson.sourceHash }),
  });
}

export async function fetchMemoryItems(input?: MemoryItemListQuery): Promise<MemoryItemListPage> {
  const params = new URLSearchParams();
  if (input?.namespace) params.set("namespace", input.namespace);
  if (input?.workspaceId) params.set("workspaceId", input.workspaceId);
  if (input?.status) params.set("status", input.status);
  if (input?.query) params.set("query", input.query);
  if (input?.cursor) params.set("cursor", input.cursor);
  params.set("limit", String(Math.max(1, Math.min(input?.limit ?? 200, 500))));
  return request<MemoryItemListPage>(`/api/v1/memory/items?${params.toString()}`);
}

export async function patchMemoryItem(
  itemId: string,
  patch: MemoryLifecyclePatch & { actorId?: string },
): Promise<MemoryMutationApprovalEnvelope> {
  return request<MemoryMutationApprovalEnvelope>(`/api/v1/memory/items/${encodeURIComponent(itemId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function forgetMemoryItem(itemId: string, actorId?: string): Promise<MemoryForgetApprovalOutcome> {
  return request<MemoryForgetApprovalOutcome>(`/api/v1/memory/items/${encodeURIComponent(itemId)}/forget`, {
    method: "POST",
    body: JSON.stringify({ actorId }),
  });
}

export async function batchMutateMemoryItems(
  input: MemoryBatchMutationRequest,
): Promise<MemoryMutationApprovalEnvelope> {
  return request<MemoryMutationApprovalEnvelope>("/api/v1/memory/items/batch-mutate", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchMemoryItemHistory(itemId: string, limit = 200): Promise<{ items: MemoryChangeEvent[] }> {
  return request<{ items: MemoryChangeEvent[] }>(
    `/api/v1/memory/items/${encodeURIComponent(itemId)}/history?limit=${Math.max(1, Math.min(limit, 2000))}`,
  );
}

export async function fetchMemoryMaintenancePolicy(workspaceId?: string): Promise<MemoryMaintenancePolicyRecord> {
  const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  return request<MemoryMaintenancePolicyRecord>(`/api/v1/memory/maintenance/policy${query}`);
}

export async function patchMemoryMaintenancePolicy(
  workspaceId: string | undefined,
  patch: MemoryMaintenancePolicyUpdateInput,
): Promise<MemoryMaintenancePolicyRecord> {
  const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  return request<MemoryMaintenancePolicyRecord>(`/api/v1/memory/maintenance/policy${query}`, {
    method: "PATCH",
    body: JSON.stringify({ ...patch, workspaceId }),
  });
}

export async function fetchMemoryMaintenanceStatus(workspaceId?: string): Promise<MemoryMaintenanceStatusRecord> {
  const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  return request<MemoryMaintenanceStatusRecord>(`/api/v1/memory/maintenance/status${query}`);
}

export async function fetchMemoryMaintenanceRuns(
  workspaceId?: string,
  limit = 50,
): Promise<{ items: MemoryMaintenanceRunRecord[] }> {
  const search = new URLSearchParams();
  if (workspaceId) {
    search.set("workspaceId", workspaceId);
  }
  search.set("limit", String(Math.max(1, Math.min(limit, 500))));
  return request<{ items: MemoryMaintenanceRunRecord[] }>(`/api/v1/memory/maintenance/runs?${search.toString()}`);
}

export async function runMemoryMaintenanceNow(
  input: MemoryMaintenanceRunNowInput,
): Promise<MemoryMaintenanceRunRecord> {
  return request<MemoryMaintenanceRunRecord>("/api/v1/memory/maintenance/run-now", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchMemoryMaintenanceRunProvenance(runId: string): Promise<MemoryMaintenanceProvenanceRecord> {
  return request<MemoryMaintenanceProvenanceRecord>(
    `/api/v1/memory/maintenance/runs/${encodeURIComponent(runId)}/provenance`,
  );
}

export async function fetchMemoryMaintenanceRecommendations(
  workspaceId?: string,
  limit = 50,
): Promise<{ items: MemoryMaintenanceRecommendationRecord[] }> {
  const search = new URLSearchParams();
  if (workspaceId) {
    search.set("workspaceId", workspaceId);
  }
  search.set("limit", String(Math.max(1, Math.min(limit, 500))));
  return request<{ items: MemoryMaintenanceRecommendationRecord[] }>(
    `/api/v1/memory/maintenance/recommendations?${search.toString()}`,
  );
}

export async function acceptMemoryMaintenanceRecommendation(
  recommendationId: string,
  input: MemoryMaintenanceRecommendationAcceptInput,
): Promise<MemoryMaintenanceRecommendationAcceptance> {
  return request<MemoryMaintenanceRecommendationAcceptance>(
    `/api/v1/memory/maintenance/recommendations/${encodeURIComponent(recommendationId)}/accept`,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export async function rejectMemoryMaintenanceRecommendation(
  recommendationId: string,
  input: MemoryMaintenanceRecommendationDecisionInput,
): Promise<MemoryMaintenanceRecommendationRecord> {
  return request<MemoryMaintenanceRecommendationRecord>(
    `/api/v1/memory/maintenance/recommendations/${encodeURIComponent(recommendationId)}/reject`,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export async function forgetMemory(input: LegacyMemoryForgetClientRequest): Promise<MemoryForgetApprovalOutcome> {
  validateMemoryForgetRequest(input);
  return request<MemoryForgetApprovalOutcome>("/api/v1/memory/forget", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchMemoryEntities(input?: {
  workspaceId?: string;
  status?: "active" | "forgotten" | "superseded" | "all";
  query?: string;
  limit?: number;
}): Promise<{ items: MemoryEntityRecord[] }> {
  const params = buildStructuredMemoryParams(input);
  return request<{ items: MemoryEntityRecord[] }>(`/api/v1/memory/entities?${params.toString()}`);
}

export async function createMemoryEntity(input: MemoryEntityInput): Promise<MemoryEntityRecord> {
  return request<MemoryEntityRecord>("/api/v1/memory/entities", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function forgetMemoryEntity(entityId: string): Promise<MemoryEntityRecord> {
  return request<MemoryEntityRecord>(`/api/v1/memory/entities/${encodeURIComponent(entityId)}/forget`, {
    method: "POST",
  });
}

export async function fetchMemoryRelations(input?: {
  workspaceId?: string;
  status?: "active" | "forgotten" | "superseded" | "all";
  entityId?: string;
  limit?: number;
}): Promise<{ items: MemoryRelationRecord[] }> {
  const params = buildStructuredMemoryParams(input);
  if (input?.entityId) params.set("entityId", input.entityId);
  return request<{ items: MemoryRelationRecord[] }>(`/api/v1/memory/relations?${params.toString()}`);
}

export async function createMemoryRelation(input: MemoryRelationInput): Promise<MemoryRelationRecord> {
  return request<MemoryRelationRecord>("/api/v1/memory/relations", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchMemoryDecisions(input?: {
  workspaceId?: string;
  status?: "active" | "forgotten" | "superseded" | "all";
  dueForReview?: boolean;
  limit?: number;
}): Promise<{ items: MemoryDecisionRecord[] }> {
  const params = buildStructuredMemoryParams(input);
  if (input?.dueForReview !== undefined) params.set("dueForReview", String(input.dueForReview));
  return request<{ items: MemoryDecisionRecord[] }>(`/api/v1/memory/decisions?${params.toString()}`);
}

export async function createMemoryDecision(input: MemoryDecisionInput): Promise<MemoryDecisionRecord> {
  return request<MemoryDecisionRecord>("/api/v1/memory/decisions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function addMemoryDecisionRetrospective(
  decisionId: string,
  input: MemoryDecisionRetrospectiveInput,
): Promise<MemoryDecisionRecord> {
  return request<MemoryDecisionRecord>(`/api/v1/memory/decisions/${encodeURIComponent(decisionId)}/retrospective`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function forgetMemoryDecision(decisionId: string): Promise<MemoryDecisionRecord> {
  return request<MemoryDecisionRecord>(`/api/v1/memory/decisions/${encodeURIComponent(decisionId)}/forget`, {
    method: "POST",
  });
}

export async function fetchStructuredMemoryHistory(
  kind: "entity" | "relation" | "decision",
  id: string,
  limit = 100,
): Promise<{ items: MemoryChangeEvent[] }> {
  return request<{ items: MemoryChangeEvent[] }>(
    `/api/v1/memory/structured/${kind}/${encodeURIComponent(id)}/history?limit=${Math.max(1, Math.min(limit, 500))}`,
  );
}

function buildStructuredMemoryParams(input?: {
  workspaceId?: string;
  status?: "active" | "forgotten" | "superseded" | "all";
  query?: string;
  limit?: number;
}): URLSearchParams {
  const params = new URLSearchParams();
  if (input?.workspaceId) params.set("workspaceId", input.workspaceId);
  if (input?.status) params.set("status", input.status);
  if (input?.query) params.set("query", input.query);
  params.set("limit", String(Math.max(1, Math.min(input?.limit ?? 100, 500))));
  return params;
}

export async function fetchKnowledgeDocuments(
  query: { namespace?: string; limit?: number } = {},
): Promise<KnowledgeDocumentListResponse> {
  const params = new URLSearchParams();
  if (query.namespace) params.set("namespace", query.namespace);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const suffix = params.size ? `?${params}` : "";
  return request<KnowledgeDocumentListResponse>(`/api/v1/knowledge/documents${suffix}`);
}
