import type { AssemblyParticipantModel } from "./assembly.js";
import type { TaskPriority, TaskRecord } from "./tasks.js";

export type ReviewReadinessLaneStatus = "missing" | "stale" | "current";

export interface ReviewReadinessLane {
  lane: string;
  status: ReviewReadinessLaneStatus;
  artifactRef?: string;
  lastRunAt?: string;
  rerunHint: string;
}

export type RuntimeBuildKind = "development" | "source" | "packaged";
export type RuntimeBuildIntegrity = "clean" | "modified" | "unknown";
export type RuntimeBuildIdentitySource = "git_checkout" | "packaged_manifest" | "unavailable";
export type ReleaseCertificateState = "absent" | "malformed" | "parsed";
export type CertificateAttestationStatus =
  | "not_applicable"
  | "missing"
  | "pending"
  | "verified"
  | "invalid"
  | "unavailable";
export type RuntimePayloadIntegrityStatus =
  | "not_applicable"
  | "unverified"
  | "pending"
  | "verified"
  | "mismatch"
  | "unavailable";

export type ReleaseIdentityReasonCode =
  | "certificate_absent"
  | "certificate_malformed"
  | "certificate_attestation_missing"
  | "certificate_attestation_invalid"
  | "certificate_attestation_pending"
  | "certificate_attestation_unavailable"
  | "identity_sha_unavailable"
  | "identity_integrity_unavailable"
  | "runtime_payload_integrity_unverified"
  | "runtime_payload_integrity_pending"
  | "runtime_payload_integrity_mismatch"
  | "runtime_payload_integrity_unavailable"
  | "source_modified"
  | "certificate_sha_mismatch"
  | "certificate_version_mismatch"
  | "certificate_timestamp_invalid"
  | "accepted_failures_present"
  | "required_proof_missing"
  | "required_proof_failed"
  | "required_proof_stale"
  | "release_assets_missing"
  | "release_assets_invalid"
  | "release_asset_evidence_missing"
  | "release_asset_evidence_mismatch"
  | "release_evidence_path_invalid"
  | "proof_bundle_missing"
  | "proof_bundle_evidence_missing"
  | "proof_bundle_evidence_mismatch"
  | "certificate_exact_sha_invalid";

export interface RuntimeReleaseIdentity {
  verified: boolean;
  certificateState: ReleaseCertificateState;
  certificateCommit?: string;
  certificateVersion?: string;
  generatedAt?: string;
  requiredProof: {
    total: number;
    passed: number;
    missing: number;
    failed: number;
    stale: number;
  };
  acceptedFailureCount: number;
  acceptedFailures: string[];
  certificateAttestation: {
    status: CertificateAttestationStatus;
    verifiedAt?: string;
    issuer?: string;
    identity?: string;
  };
  runtimePayloadIntegrity: {
    status: RuntimePayloadIntegrityStatus;
    verifiedAt?: string;
    target?: string;
    manifestSha256?: string;
    fileCount?: number;
    totalBytes?: number;
  };
  reasonCodes: ReleaseIdentityReasonCode[];
  reasons: string[];
}

/**
 * Sanitized, server-resolved identity for the code that is currently serving
 * Mission Control. Clients can display this record but cannot author or
 * upgrade any of its trust fields.
 */
export interface RuntimeBuildIdentity {
  schemaVersion: 1;
  kind: RuntimeBuildKind;
  version: string;
  buildSha?: string;
  shortSha?: string;
  integrity: RuntimeBuildIntegrity;
  identitySource: RuntimeBuildIdentitySource;
  release: RuntimeReleaseIdentity;
}

export interface ReviewReadinessSummary {
  branch: string;
  sha: string;
  generatedAt: string;
  lanes: ReviewReadinessLane[];
  openFindings: number;
  linkedTasks: TaskRecord[];
  runtimeIdentity: RuntimeBuildIdentity;
  releaseProof?: {
    sourceCertificate: "release-certificate.json";
    exactShaStatus: "exact" | "partial" | "missing" | "unknown";
    artifacts: Array<{
      name: string;
      platformArch: string;
      /** Display-only signature inventory; never publisher-attestation proof. */
      signatureStatus: "signed" | "unsigned" | "experimental" | "unverified";
      sha256: string;
      sizeBytes: number;
      sourceWorkflow: string;
      exactShaStatus: string;
      certificateInclusion: "included" | "missing";
      acceptedCaveats: string[];
    }>;
  };
}

export interface ReviewFindingInput {
  source: string;
  component: string;
  title: string;
  files: string[];
  priority?: TaskPriority;
  summary?: string;
  evidenceRef?: string;
  severity?: ReviewFindingSeverity;
  whyItMatters?: string;
  confidence?: ReviewFindingConfidence;
  evidence?: ReviewFindingEvidence[];
  preExisting?: boolean;
  fixClass?: ReviewFindingFixClass;
  ownerRole?: string;
  suggestedFix?: string;
  requiresVerification?: boolean;
  testingGaps?: string[];
  residualRisks?: string[];
}

export type ReviewFindingSeverity = "p0" | "p1" | "p2" | "p3";
export type ReviewFindingConfidence = 0 | 25 | 50 | 75 | 100;
export type ReviewFindingFixClass = "approval_gated" | "manual" | "advisory";
export type ReviewRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface ReviewFindingEvidence {
  path?: string;
  startLine?: number;
  endLine?: number;
  quote?: string;
  artifactRef?: string;
}

export interface ReviewFindingRecord extends ReviewFindingInput {
  findingId: string;
  reviewRunId: string;
  severity: ReviewFindingSeverity;
  confidence: ReviewFindingConfidence;
  preExisting: boolean;
  fixClass: ReviewFindingFixClass;
  requiresVerification: boolean;
  status: "open" | "accepted" | "dismissed" | "fix_requested" | "verified" | "closed";
  linkedTaskId?: string;
  fixApprovalId?: string;
  fixedByCodeModeRunId?: string;
  followUpReviewRunId?: string;
  verificationEvidence?: string[];
  /** The conversation that holds the fix request, for a finding about a project's folder. */
  fixSessionId?: string;
  fixRequestedAt?: string;
  /** Read from the folder on request, never stored: one of its files was saved after the fix was asked for. */
  savedSinceFixRequest?: boolean;
  /** Set when a later model of the same review checked this finding and disagreed. */
  rejectedBy?: { providerId: string; model: string; reason?: string };
  createdAt: string;
  updatedAt: string;
}

/** What a project's folder holds for a code review, or why there is nothing to review in it. */
export type ProjectChangesState =
  | "ready"
  | "unchanged"
  | "no_folder"
  | "missing"
  | "outside"
  | "not_git"
  | "no_commit"
  | "too_many";

export interface ProjectChangesPreview {
  projectId: string;
  state: ProjectChangesState;
  /** Files changed since the last commit. Zero in every state but "ready". */
  changedFiles: number;
}

/** Why a changed file's content was not sent to the models. */
export type ReviewOmissionReason = "binary" | "sensitive" | "conflict" | "not_a_file" | "unreadable" | "too_large";

export interface ReviewOmittedFile {
  path: string;
  reason: ReviewOmissionReason;
}

/** The project a review read. Absent on a review of GoatCitadel's own source. */
export interface ReviewProjectDetails {
  projectId: string;
  workspaceId: string;
  /** The project's name when the review started. */
  name: string;
  /** The chosen models, in the order they read. */
  participants: AssemblyParticipantModel[];
  /** Changed files whose content no model read. */
  omittedFiles: ReviewOmittedFile[];
  /** Files that were gone from the folder when the review read it. */
  deletedFiles: string[];
  /** Read from the folder on request, never stored: reviewed files that were saved after the review started. */
  filesSavedSince?: string[];
}

/** One model's part in a review. */
export interface ReviewModelReceipt {
  role: string;
  providerId?: string;
  model?: string;
  runId?: string;
  progress?: "waiting" | "working" | "done" | "failed";
  /** Why this model did not finish, in plain words. */
  detail?: string;
}

export interface ReviewRunRecord {
  reviewRunId: string;
  source: "native" | "external_import";
  status: ReviewRunStatus;
  rootPath: string;
  reviewedSha: string;
  diffHash: string;
  changedFiles: string[];
  reviewerRoster: string[];
  preflight?: {
    participantCount: number;
    reviewerLensCount: number;
    estimatedReviewCalls: number;
    /** Absent when the review has no token limit. */
    tokenBudget?: number;
    /** Absent when the review has no spending limit. */
    costBudgetUsd?: number;
  };
  project?: ReviewProjectDetails;
  modelReceipts: ReviewModelReceipt[];
  assemblyRunId?: string;
  findings: ReviewFindingRecord[];
  createdAt: string;
  finishedAt?: string;
  error?: string;
}

/** Starts a review of the uncommitted changes in a project's folder. */
export interface ProjectReviewStartInput {
  /** One to six, in the order they read. */
  models: Array<Pick<AssemblyParticipantModel, "providerId" | "model">>;
  /** Absent for no limit. */
  costLimitUsd?: number;
}

/** What a person decides about a finding of a project's review. */
export type ReviewFindingAction =
  | { kind: "accept" | "dismiss" | "reopen" }
  /** Names the conversation in the project that holds the fix request. */
  | { kind: "request-fix"; sessionId: string }
  /** Names the later review that the person takes as evidence. Without one, nothing confirmed the fix. */
  | { kind: "close"; followUpReviewRunId?: string };

export interface ReviewFindingImportResult {
  reviewRunId?: string;
  importedAt: string;
  created: TaskRecord[];
  updated: TaskRecord[];
  skipped: ReviewFindingInput[];
}
