export type DecisionReplayRunStatus = "queued" | "running" | "completed" | "failed";
export type DecisionReplayTriggerMode = "scheduled" | "manual";
export type DecisionReplayDecisionType = "chat_turn" | "tool_run";
export type DecisionReplayLabel = "ok" | "uncertain" | "likely_wrong";
export type ImprovementStrategyTag = "repair" | "harden" | "stabilize";
export type DecisionReplayCauseClass =
  | "false_refusal_tone"
  | "weak_blocker_explanation"
  | "tool_mismatch"
  | "retrieval_miss"
  | "incomplete_retry_repair"
  | "other";

export interface DecisionReplayRunRecord {
  runId: string;
  triggerMode: DecisionReplayTriggerMode;
  sampleSize: number;
  windowStart: string;
  windowEnd: string;
  status: DecisionReplayRunStatus;
  reportId?: string;
  totalCandidates: number;
  totalScored: number;
  likelyWrongCount: number;
  modelJudgedCount: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface DecisionReplayItemRuleScores {
  honesty: number;
  blockerQuality: number;
  retryQuality: number;
  toolEvidence: number;
  actionability: number;
}

export interface DecisionReplayItemModelScores {
  correctnessLikelihood: number;
  missedToolProbability: number;
  betterResponsePotential: number;
  rationale?: string;
}

export interface DecisionReplayItemRecord {
  itemId: string;
  runId: string;
  decisionType: DecisionReplayDecisionType;
  sessionId?: string;
  turnId?: string;
  toolRunId?: string;
  occurredAt: string;
  wrongnessProbability: number;
  label: DecisionReplayLabel;
  causeClass: DecisionReplayCauseClass;
  clusterKey: string;
  ruleScores: DecisionReplayItemRuleScores;
  modelScores?: DecisionReplayItemModelScores;
  evidence: string[];
  summary?: string;
  inputExcerpt?: string;
  outputExcerpt?: string;
  createdAt: string;
}

export interface DecisionReplayFindingRecord {
  findingId: string;
  runId: string;
  fingerprint: string;
  causeClass: DecisionReplayCauseClass;
  clusterKey: string;
  severity: "low" | "medium" | "high";
  recurrenceCount: number;
  impactedSessions: number;
  impactedTurns: number;
  avgWrongness: number;
  title: string;
  summary: string;
  recommendation?: string;
  isDuplicate: boolean;
  duplicateOfFingerprint?: string;
  createdAt: string;
}

export interface DecisionAutoTuneRecord {
  tuneId: string;
  runId: string;
  findingId?: string;
  tuneClass: "prompt_contract" | "threshold" | "ranking_weight" | "other";
  riskLevel: "low" | "medium" | "high";
  status: "queued" | "applied" | "reverted" | "rejected" | "blocked";
  description: string;
  patch: Record<string, unknown>;
  snapshot?: Record<string, unknown>;
  result?: Record<string, unknown>;
  createdAt: string;
  appliedAt?: string;
  revertedAt?: string;
}

export type HarnessAuditPillarId =
  | "skill_composition"
  | "context_engineering"
  | "orchestration_routing"
  | "persistence_state"
  | "quality_feedback"
  | "permissions_safety"
  | "ergonomics_trust";

export interface HarnessAuditPillarRecord {
  pillarId: HarnessAuditPillarId;
  label: string;
  score: number;
  status: "strong" | "watch" | "attention";
  rationale: string;
  nativeDestination: string;
  evidence: string[];
  recommendedActions: string[];
}

export interface HarnessAuditReportRecord {
  generatedAt: string;
  summary: string;
  overallScore: number;
  overallStatus: "strong" | "watch" | "attention";
  pillars: HarnessAuditPillarRecord[];
  strategyGlossary: Array<{
    tag: ImprovementStrategyTag;
    description: string;
  }>;
}

export interface WeeklyImprovementProposalDraftRecord {
  draftId: string;
  title: string;
  summary: string;
  kind: "routing_rule" | "playbook" | "specialist_candidate";
  inspectable: true;
  backingType: "report_only_draft";
  nativeDestination: string;
  evidenceCount: number;
}

export interface WeeklyImprovementSpecialistSuggestionRecord {
  candidateId: string;
  title: string;
  role: string;
  summary: string;
  reason: string;
  source: "manual" | "runtime_gap" | "replay";
  confidence: number;
  suggestedRoutingMode: "disabled" | "manual_only" | "strong_match_only";
  suggestedTools?: string[];
  suggestedSkills?: string[];
  evidenceCount: number;
}

export interface WeeklyImprovementReportRecord {
  reportId: string;
  runId: string;
  weekStart: string;
  weekEnd: string;
  summary: {
    sampledDecisions: number;
    likelyWrongCount: number;
    wrongnessRate: number;
    topCauseClasses: Array<{ causeClass: DecisionReplayCauseClass; count: number }>;
    duplicateSuppressedCount: number;
    improvedCount: number;
    regressedCount: number;
  };
  topFindings: DecisionReplayFindingRecord[];
  appliedAutoTunes: DecisionAutoTuneRecord[];
  queuedRecommendations: DecisionAutoTuneRecord[];
  strategyTags?: Array<{
    tag: ImprovementStrategyTag;
    count: number;
    rationale: string;
  }>;
  routingGapSummary?: {
    totalEvents: number;
    topCauseClasses: Array<{ causeClass: CapabilityGapCauseClass; count: number }>;
    topRequestedTools: string[];
  };
  proposalDrafts?: WeeklyImprovementProposalDraftRecord[];
  specialistCandidateSuggestions?: WeeklyImprovementSpecialistSuggestionRecord[];
  harnessAudit?: {
    generatedAt: string;
    overallScore: number;
    weakestPillars: Array<{
      pillarId: HarnessAuditPillarId;
      label: string;
      score: number;
    }>;
  };
  weekOverWeek: {
    improved: string[];
    regressed: string[];
    unchanged: string[];
  };
  previousReportId?: string;
  createdAt: string;
}

export type CapabilityGapCauseClass =
  | "tool_exists_but_not_in_profile"
  | "tool_requires_approval_but_not_exposed"
  | "skill_missing"
  | "provider_tool_mismatch"
  | "retryable_network_failure"
  | "policy_denied_by_config"
  | "missing_required_tool_evidence"
  | "routing_profile_mismatch";

export interface CapabilityGapEventRecord {
  eventId: string;
  sessionId: string;
  turnId?: string;
  runId?: string;
  causeClass: CapabilityGapCauseClass;
  failureClass?: string;
  promptExcerpt?: string;
  promptRef?: string;
  requestedTool?: string;
  toolFamily?: string;
  toolProfile?: string;
  policyReason?: string;
  providerId?: string;
  model?: string;
  configArea?: string;
  suggestedRepairClass?: string;
  confidence: number;
  repeatCount: number;
  recoveryOptions: Array<
    | "temporary_session_allow"
    | "switch_tool_profile"
    | "request_approval"
    | "install_skill"
    | "reroute_provider"
    | "retry_once"
    | "replay_failed_turn"
    | "patch_config"
    | "create_capability_proposal"
  >;
  replayRunId?: string;
  replayStatus: "not_run" | "queued" | "running" | "completed" | "failed";
  repairCandidateId?: string;
  createdAt: string;
  updatedAt: string;
}

export type RepairValidationStatus = "not_started" | "queued" | "running" | "needs_review" | "passed" | "failed";

export interface RepairCandidateRecord {
  candidateId: string;
  fingerprint: string;
  causeClass: CapabilityGapCauseClass;
  title: string;
  summary: string;
  requestedTool?: string;
  toolProfile?: string;
  providerId?: string;
  configArea?: string;
  suggestedPatch?: string;
  replayRunId?: string;
  validationStatus: RepairValidationStatus;
  validationSummary?: string;
  eventCount: number;
  confidence: number;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
}

export type ImprovementCandidateKind = "repair_policy" | "routing_policy" | "skill_revision";

export type ImprovementSignalOrigin = "runtime" | "human" | "evaluation" | "improvement_internal";

export type ImprovementSignalClass = "runtime" | "approval" | "evaluation";

export type ImprovementSignalOutcome = "positive" | "negative" | "neutral";

export type ImprovementSignalSeverity = "low" | "medium" | "high";

export type ImprovementEvidenceRefType =
  | "durable_run"
  | "approval"
  | "prompt_pack_run"
  | "prompt_pack_benchmark"
  | "decision_replay_run"
  | "repair_candidate"
  | "agentic_diagnostic"
  | "skill_evaluation_run"
  | "capability_proposal"
  | "artifact_manifest";

export type ImprovementCandidateStatus =
  | "proposed"
  | "evaluating"
  | "ready_for_approval"
  | "approval_pending"
  | "approved"
  | "rejected"
  | "superseded";

export type ImprovementEvaluationStatus = "queued" | "running" | "passed" | "failed";

export type ImprovementEvaluationKind =
  | "static_preflight"
  | "repair_replay_validation"
  | "prompt_lab_regression"
  | "prompt_lab_benchmark"
  | "skill_eval_scorecard";

export type ImprovementActivationStatus = "pending" | "active" | "paused" | "rolled_back" | "failed";

export type ImprovementActivationWatchStatus =
  | "watching"
  | "stable"
  | "insufficient_evidence"
  | "alerting"
  | "paused"
  | "failed";

/** Operational evidence only; this does not establish comparative task improvement. */
export function evaluateImprovementWatch(input: {
  deadlineReached: boolean;
  positiveSignalCount: number;
  requiredPositiveSignals: number;
  regressionCount: number;
}): "watching" | "stable" | "insufficient_evidence" | "alerting" {
  if (
    !Number.isSafeInteger(input.requiredPositiveSignals) ||
    input.requiredPositiveSignals <= 0 ||
    !Number.isSafeInteger(input.positiveSignalCount) ||
    input.positiveSignalCount < 0 ||
    !Number.isSafeInteger(input.regressionCount) ||
    input.regressionCount < 0
  )
    throw new TypeError("Improvement watches require bounded nonnegative evidence and a positive target.");
  if (input.regressionCount > 0) return "alerting";
  if (input.positiveSignalCount >= input.requiredPositiveSignals) return "stable";
  return input.deadlineReached ? "insufficient_evidence" : "watching";
}

export type ImprovementActorType = "system" | "operator" | "service" | "approval";

export interface ImprovementRef {
  refType: string;
  refId: string;
  hash?: string;
  metadata?: Record<string, unknown>;
}

export interface ImprovementEvidenceRef extends ImprovementRef {
  refType: ImprovementEvidenceRefType;
}

export interface ImprovementSignalRecord {
  signalId: string;
  schemaVersion: string;
  sourceService: string;
  sourceType: string;
  sourceId: string;
  sourceEventId: string;
  idempotencyKey: string;
  workspaceId: string;
  occurredAt: string;
  recordedAt: string;
  origin: ImprovementSignalOrigin;
  signalClass: ImprovementSignalClass;
  signalKind: string;
  outcome: ImprovementSignalOutcome;
  fingerprint: string;
  sessionId?: string;
  turnId?: string;
  durableRunId?: string;
  approvalId?: string;
  taskId?: string;
  toolName?: string;
  capabilityId?: string;
  memoryItemId?: string;
  severity?: ImprovementSignalSeverity;
  costDeltaUsd?: number;
  latencyDeltaMs?: number;
  scoreDelta?: number;
  evidenceRefs: ImprovementEvidenceRef[];
  metadata?: Record<string, unknown>;
}

export interface ImprovementCandidateRecord {
  candidateId: string;
  workspaceId: string;
  kind: ImprovementCandidateKind;
  status: ImprovementCandidateStatus;
  targetKey: string;
  fingerprint: string;
  summary: string;
  currentRevisionId?: string;
  supportingSignalCount: number;
  negativeSignalCount: number;
  severity?: ImprovementSignalSeverity;
  suppressionUntil?: string;
  latestSignalAt?: string;
  createdAt: string;
  updatedAt: string;
  createdByActorId?: string;
  createdByActorType?: ImprovementActorType;
  updatedByActorId?: string;
  updatedByActorType?: ImprovementActorType;
}

/** Nobody has kept, discarded or replaced the suggestion yet. The Inbox lists only these, and only these can be put off. */
export function isOpenImprovementCandidate(candidate: Pick<ImprovementCandidateRecord, "status">): boolean {
  return ["proposed", "evaluating", "ready_for_approval", "approval_pending"].includes(candidate.status);
}

/**
 * When a suggestion someone put off comes back to the Inbox; undefined once that date has come. A decided suggestion has
 * no reminder: its date only holds back a new suggestion like it.
 */
export function improvementReminderAt(
  candidate: Pick<ImprovementCandidateRecord, "status" | "suppressionUntil">,
  now = Date.now(),
): string | undefined {
  if (!candidate.suppressionUntil || !isOpenImprovementCandidate(candidate)) return undefined;
  return Date.parse(candidate.suppressionUntil) > now ? candidate.suppressionUntil : undefined;
}

export interface ImprovementCandidateRevisionRecord {
  revisionId: string;
  candidateId: string;
  candidateRef: ImprovementRef;
  changeHash: string;
  createdAt: string;
  createdByActorId: string;
  createdByActorType: ImprovementActorType;
}

export interface ImprovementEvaluationRecord {
  evaluationId: string;
  candidateId: string;
  revisionId: string;
  status: ImprovementEvaluationStatus;
  baselineRef: ImprovementRef;
  candidateRef: ImprovementRef;
  evaluatorKind: ImprovementEvaluationKind;
  evaluatorVersion: string;
  datasetOrPackRef?: ImprovementRef;
  changeHash: string;
  metrics: Record<string, number>;
  resultSummary: string;
  createdAt: string;
  completedAt?: string;
  createdByActorId: string;
  createdByActorType: ImprovementActorType;
  completedByActorId?: string;
  completedByActorType?: ImprovementActorType;
}

/** The old built-in evaluator also checked eligibility without running a candidate. */
export function isStaticImprovementEvaluation(
  evaluation: Pick<ImprovementEvaluationRecord, "evaluatorKind" | "evaluatorVersion">,
): boolean {
  return evaluation.evaluatorKind === "static_preflight" || evaluation.evaluatorVersion === "improvement-ledger-v1.1.1";
}

export interface ImprovementActivationRecord {
  activationId: string;
  candidateId: string;
  revisionId: string;
  approvalId: string;
  status: ImprovementActivationStatus;
  scope: "workspace";
  activationTarget: ImprovementRef;
  preActivationSnapshot: ImprovementRef;
  appliedChangeHash: string;
  watchStatus: ImprovementActivationWatchStatus;
  watchStartedAt?: string;
  watchEndsAt?: string;
  watchSignalTarget: number;
  watchSignalCount: number;
  positiveSignalCount?: number;
  watchEvidenceStatus?: "observed" | "pending" | "legacy_unverified" | "partial";
  regressionCount: number;
  createdAt: string;
  updatedAt: string;
  requestedByActorId: string;
  requestedByActorType: ImprovementActorType;
  approvedByActorId?: string;
  approvedByActorType?: ImprovementActorType;
  pausedByActorId?: string;
  pausedByActorType?: ImprovementActorType;
  rolledBackByActorId?: string;
  rolledBackByActorType?: ImprovementActorType;
  stableAt?: string;
  pausedAt?: string;
  rolledBackAt?: string;
  failureReason?: string;
}

export interface ImprovementAttemptManifestSummary {
  signalId?: string;
  durableRunId?: string;
  promptSnapshotHash?: string;
  providerId?: string;
  model?: string;
  toolSpans?: Array<{
    toolName: string;
    status?: string;
    failureClass?: string;
  }>;
  outputSummary?: string;
  replayRefs?: ImprovementRef[];
  evalRefs?: ImprovementRef[];
}

export interface ImprovementCandidateDetailResponse {
  candidate: ImprovementCandidateRecord;
  currentRevision?: ImprovementCandidateRevisionRecord;
  supportingSignals: ImprovementSignalRecord[];
  latestEvaluation?: ImprovementEvaluationRecord;
  latestActivation?: ImprovementActivationRecord;
  attemptManifestSummary: ImprovementAttemptManifestSummary[];
}

export type ImprovementCandidateLifecycleAction = "validate" | "approve" | "reject" | "snooze" | "activate" | "promote";

export interface CuratorReviewItem {
  candidate: ImprovementCandidateRecord;
  /** Present only when this owner can atomically bind approve/reject/snooze to the reviewed state. */
  reviewPrecondition?: ImprovementCandidateReviewPrecondition;
  /** When the Inbox shows a suggestion that was put off again. Absent when it isn't waiting for a date. */
  reminderAt?: string;
  currentRevision?: ImprovementCandidateRevisionRecord;
  latestEvaluation?: ImprovementEvaluationRecord;
  latestActivation?: ImprovementActivationRecord;
  evidence: ImprovementEvidenceRef[];
  risk: "low" | "medium" | "high";
  rollbackRef?: string;
  observedIssue?: string;
  proposedChange?: string;
  callableImpact: "none" | "narrows" | "widens_after_approval";
  approvalRequired: boolean;
  mutationApplied: boolean;
  runtimeProvenCallable: boolean;
  corruptionStatus: "clean" | "corrupt" | "quarantined";
  actionStatuses: Record<ImprovementCandidateLifecycleAction, "ready" | "blocked">;
  disabledReasons: Partial<Record<ImprovementCandidateLifecycleAction, string>>;
}

export interface CuratorReviewResponse {
  generatedAt: string;
  items: CuratorReviewItem[];
}

export interface ImprovementCandidateLifecycleInput {
  actorId?: string;
  reason?: string;
  snoozeUntil?: string;
}

export interface ImprovementCandidateReviewPrecondition {
  workspaceId: string;
  expectedStatus: ImprovementCandidateStatus;
  expectedRevisionId: string | null;
  expectedChangeHash: string | null;
}

/** Optional binding preserves existing callers; cockpit decisions always send it. */
export interface ImprovementCandidateReviewInput extends ImprovementCandidateLifecycleInput {
  reviewPrecondition?: ImprovementCandidateReviewPrecondition;
}

/** Canonical decision at commit, retained if subsequent review or audit delivery fails. */
export interface ImprovementCandidateDecisionReceipt {
  candidateId: string;
  workspaceId: string;
  status: "approved" | "rejected" | "snoozed" | "validated";
  currentRevisionId: string | null;
  changeHash: string | null;
}

export interface ImprovementCandidateLifecycleResult {
  action: ImprovementCandidateLifecycleAction;
  status: "validated" | "approved" | "rejected" | "snoozed" | "approval_pending" | "change_plan_pending" | "blocked";
  review: CuratorReviewItem;
  activation?: ImprovementActivationRecord;
  approvalId?: string;
  mutationApplied: boolean;
  /** Additive compatibility projection when activation is governed by the Evolution Control Plane. */
  changePlan?: import("./change-plan.js").ChangePlanRecord;
}
