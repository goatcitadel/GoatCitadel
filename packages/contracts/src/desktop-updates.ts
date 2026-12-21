/** Installation metadata owned by the native desktop host, never runtime authority. */
export type DesktopUpdateChannel = "stable" | "preview";
export interface DesktopUpdateAsset {
  name: string;
  url: string;
  sizeBytes: number;
  sha256: string;
}
export interface DesktopUpdateRelease {
  version: string;
  sourceCommit: string;
  buildSequence: number;
  tag: string;
  channel: DesktopUpdateChannel;
  publishedAt: string;
  releaseNotes: string;
  installer: DesktopUpdateAsset;
  publisherSigned: boolean;
}
export interface DesktopRollbackRequest {
  targetBuild: string;
  installerSha256: string;
  backupName: string;
}

export type DesktopRollbackOption = {
  targetBuild: string;
  version: string;
  installedAt: string;
} & (
  | {
      state: "ready";
      restorePointAt: string;
      recoveryBackupName: string;
      request: DesktopRollbackRequest;
    }
  | { state: "blocked"; reason: string }
);

export interface DesktopUpdateStatus {
  channel: DesktopUpdateChannel;
  phase: "idle" | "checking" | "available" | "downloading" | "downloaded" | "error";
  installedVersion: string;
  unsignedNoticeVersion?: string | null;
  /** Informational only. Never a desktop installer offer. */
  manualStableVersion?: string | null;
  installedCommit: string | null;
  rollbackOptions?: DesktopRollbackOption[];
  availableRelease: DesktopUpdateRelease | null;
  lastSuccessfulCheck: string | null;
  nextCheckAt: string | null;
  snoozedUntil: string | null;
  downloadedBytes: number;
  downloadedPath: string | null;
  message: string;
}
export type DesktopUpdateAction =
  | "status"
  | "check"
  | "download"
  | "install"
  | "reveal"
  | "notes"
  | "snooze"
  | "channel"
  | "rollback";
export interface DesktopUpdateRequest {
  type: "goatcitadel.updates.request";
  requestId: string;
  action: DesktopUpdateAction;
  channel?: DesktopUpdateChannel;
  releaseTag?: string;
  rollback?: DesktopRollbackRequest;
}
export interface DesktopUpdateResponse {
  type: "goatcitadel.updates.status";
  requestId?: string;
  error?: string | null;
  status: DesktopUpdateStatus;
}
