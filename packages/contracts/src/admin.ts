export interface BackupManifestFileRecord {
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface BackupManifestContractMinimumSetRecord {
  databasePaths: string[];
  transcriptPaths: string[];
  auditPaths: string[];
  configPaths: string[];
}

export interface BackupManifestContractCoverageRecord {
  contractVersion: "1.0";
  minimumSet: BackupManifestContractMinimumSetRecord;
  /** A SQLite upgrade backup inspected these configured directories and found no JSONL logs. */
  emptySqliteLogDirectories?: { transcripts?: string; audit?: string };
}

export interface BackupManifestRecord {
  backupId: string;
  createdAt: string;
  appVersion: string;
  gitRef?: string;
  rootDir: string;
  files: BackupManifestFileRecord[];
  contractCoverage?: BackupManifestContractCoverageRecord;
}

/** A backup as the list returns it: its manifest and the folder it was saved in. */
export interface BackupListedRecord extends BackupManifestRecord {
  outputPath: string;
}

export interface BackupCreateResponse {
  backupId: string;
  outputPath: string;
  bytes: number;
  manifest: BackupManifestRecord;
}

export interface BackupVerifyIssue {
  code: string;
  message: string;
  path?: string;
}

export interface BackupVerifyContractSection {
  expectedPaths: string[];
  verifiedPaths: string[];
  missingPaths: string[];
  verified: boolean;
}

export interface BackupVerifyContractCoverageRecord {
  contractVersion: "1.0";
  legacyManifest: boolean;
  reasons: string[];
  minimumSet: {
    database: BackupVerifyContractSection;
    transcripts: BackupVerifyContractSection;
    audit: BackupVerifyContractSection;
    config: BackupVerifyContractSection;
  };
}

export interface BackupVerifyResponse {
  backupPath: string;
  backupId?: string;
  verified: boolean;
  contractVerified: boolean;
  filesVerified: number;
  issues: BackupVerifyIssue[];
  manifest?: BackupManifestRecord;
  contractCoverage: BackupVerifyContractCoverageRecord;
}

export interface RetentionPolicy {
  realtimeEventsDays: number;
  backupsKeep: number;
  transcriptsDays?: number;
  auditDays?: number;
}

export interface RetentionPruneResult {
  applied: boolean;
  startedAt: string;
  finishedAt: string;
  removedRealtimeEvents: number;
  removedBackupFiles: number;
  removedTranscriptFiles: number;
  removedAuditFiles: number;
  removedAuditEvents?: number;
  reclaimedBytes: number;
}

export type DatabaseCutoverProfile = "local" | "hosted";
export type DatabaseCutoverMode = "dry_run" | "execute";
export type DatabaseCutoverStatus = "ready" | "completed" | "blocked" | "failed";
export type DatabaseCutoverStepStatus = "pending" | "completed" | "skipped" | "blocked" | "failed";

export interface DatabaseCutoverRequest {
  profile: DatabaseCutoverProfile;
  execute: boolean;
  confirm?: boolean;
  /** Required and positive for execute; optional for a non-mutating dry run. */
  expectedRevision?: number;
}

export interface DatabaseCutoverStepRecord {
  id: string;
  label: string;
  status: DatabaseCutoverStepStatus;
  detail?: string;
}

export interface DatabaseCutoverSummary {
  sourceSessionCount: number;
  sourceTranscriptEventCount: number;
  sourceAuditEventCount: number;
  targetTranscriptEventCount?: number;
  targetAuditEventCount?: number;
}

export interface DatabaseCutoverResponse {
  cutoverId: string;
  profile: DatabaseCutoverProfile;
  mode: DatabaseCutoverMode;
  status: DatabaseCutoverStatus;
  /** Settings generation revision observed or committed by this cutover. */
  revision: number;
  /** Driver persisted in canonical config for the next Gateway process. */
  configuredDriver: "sqlite" | "postgres";
  /** Driver backing the current process's already-created Storage instance. */
  activeStorageDriver: "sqlite" | "postgres";
  /** True when the configured driver will not become active until restart. */
  restartRequired: boolean;
  startedAt: string;
  finishedAt: string;
  backup?: BackupCreateResponse;
  runtimeFlipReady: boolean;
  runtimeFlipBlockedReason?: string;
  summary: DatabaseCutoverSummary;
  steps: DatabaseCutoverStepRecord[];
}

export interface DatabaseVerifyIssue {
  code: string;
  message: string;
  path?: string;
}

export interface DatabaseVerifyResponse {
  source: string;
  target?: string;
  verified: boolean;
  sourceSessionCount: number;
  sourceTranscriptEventCount: number;
  sourceAuditEventCount: number;
  targetTranscriptEventCount?: number;
  targetAuditEventCount?: number;
  issues: DatabaseVerifyIssue[];
}

export interface DatabaseHealthSnapshot {
  driver: "sqlite" | "postgres";
  configured: boolean;
  reachable: boolean;
  migrationVersion?: number;
  latencyMs?: number;
  storageWait?: {
    windowMs: number;
    count: number;
    slowCount: number;
    criticalCount: number;
    p95Ms: number;
    maxMs: number;
    latest?: {
      operationKind: string;
      transactionPosture: "none" | "active";
      sessionPosture: "none" | "pinned";
      outcome: "completed" | "failed" | "timed_out";
      durationMs: number;
    };
  };
  issues: string[];
}
