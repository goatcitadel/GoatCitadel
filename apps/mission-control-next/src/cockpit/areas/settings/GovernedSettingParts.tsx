import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { cn } from "../../lib/cn";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { SettingsApprovalDialog } from "./SettingsApprovalDialog";
import { WaitingSettingsChangeNotice } from "./WaitingSettingsChangeNotice";
import { SettingsApprovalOwnerAction } from "./SettingsApprovalOwnerAction";
import { ApprovedSettingsContinuation } from "./ApprovedSettingsContinuation";
import { presentChangeStatusLabel } from "./settings-vocabulary";
import type { SettingsApprovalOwner } from "./settings-approval-owner";
import type { GovernedRuntimeSetting, GovernedSettingValue } from "./use-governed-runtime-setting";

/** Loading, read failure, and a saved value the Gateway did not report in a usable form. */
export function GovernedSettingLoadState<T extends GovernedSettingValue>({
  governed,
  loading,
  incomplete,
  tryAgain = true,
}: {
  governed: GovernedRuntimeSetting<T>;
  loading: string;
  incomplete: string;
  /** A section that reads once for many rows offers one Try again of its own and turns the rows' off. */
  tryAgain?: boolean;
}) {
  const { settings, ready } = governed;
  const failed = settings.isError;
  const incompleteRead = Boolean(settings.data) && !settings.isError && !ready;
  return (
    <>
      {settings.isLoading ? (
        <p role="status" className="mt-3 text-sm text-fg-muted">
          {loading}
        </p>
      ) : null}
      {settings.isError ? (
        <p role="alert" className="mt-3 text-sm text-status-failed">
          {describeApiError(settings.error).summary}
        </p>
      ) : null}
      {settings.data && !settings.isError && !ready ? (
        <p role="alert" className="mt-3 text-sm text-status-failed">
          {incomplete}
        </p>
      ) : null}
      {tryAgain && (failed || incompleteRead) ? (
        <Button size="sm" className="mt-2" disabled={governed.reading || governed.busy} onClick={governed.refresh}>
          Try again
        </Button>
      ) : null}
    </>
  );
}

/** The unsaved-draft marker and the prompt to move a draft onto a newer saved version. */
export function GovernedSettingDraftState<T extends GovernedSettingValue>({
  governed,
  unsaved,
  currentLabel,
}: {
  governed: GovernedRuntimeSetting<T>;
  unsaved: string;
  currentLabel: string;
}) {
  const { draft } = governed;
  return (
    <>
      {draft.isDirty ? (
        <p role="status" className="mt-2 text-xs text-status-waiting">
          {unsaved}
        </p>
      ) : null}
      {/* A settings refresh can see our own write before the approval receipt settles. */}
      {draft.hasRemoteChanges && !governed.change.hasPending ? (
        <div role="status" className="mt-2 space-y-2 text-sm text-fg-secondary">
          <p>The saved setting changed after this draft began. Current: {currentLabel}.</p>
          <Button size="sm" onClick={draft.rebaseToCurrent}>
            Apply draft to latest version
          </Button>
        </div>
      ) : null}
    </>
  );
}

const NOTICE_TONES = {
  done: "text-status-done",
  waiting: "text-status-waiting",
  failed: "text-status-failed",
  quiet: "text-fg-secondary",
} as const;

/** The one announced sentence about a save: a failure is an alert, anything else a status. */
export function GovernedSettingNoticeLine({
  notice,
  className,
}: {
  notice: { tone: keyof typeof NOTICE_TONES; message: string };
  className?: string;
}) {
  return (
    <p
      role={notice.tone === "failed" ? "alert" : "status"}
      className={cn("text-sm", NOTICE_TONES[notice.tone], className)}
    >
      {notice.message}
    </p>
  );
}

/** While a save's outcome is unknown: check it again, or look at the setting's activity. */
export function GovernedSettingRecovery<T extends GovernedSettingValue>({
  governed,
  label,
}: {
  governed: GovernedRuntimeSetting<T>;
  label: string;
}) {
  const { change, draft } = governed;
  if (!governed.outcomeUncertain) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      {!governed.checkingOutcome ? (
        <Button size="sm" onClick={() => void governed.checkOutcome()}>
          Check again
        </Button>
      ) : null}
      <NativeOwnerLink
        href={governed.recoveryHref}
        scope={[draft.key, change.change?.receipt.planId, change.change?.receipt.revision]}
        className="inline-block text-sm font-medium text-accent hover:underline"
      >
        {label}
      </NativeOwnerLink>
    </div>
  );
}

/** The submitted change's status, its approval and continuation, the save notice, and recovery after an unknown outcome. */
export function GovernedSettingChangeStatus<T extends GovernedSettingValue>({
  governed,
  owner,
  recoveryLabel,
}: {
  governed: GovernedRuntimeSetting<T>;
  owner: SettingsApprovalOwner;
  recoveryLabel: string;
}) {
  const { change, confirmed, notice, draft } = governed;
  return (
    <>
      {change.change ? (
        <div className="mt-3 border-t border-line-subtle pt-3 text-sm text-fg-secondary">
          <p role="status">
            <strong className="text-fg">{presentChangeStatusLabel(change.change.receipt.status)}</strong> ·{" "}
            {change.change.message}
          </p>
          {change.change.error ? (
            <p role="alert" className="mt-1 text-status-failed">
              {change.change.error}
            </p>
          ) : null}
          {change.change.blocking ? (
            <p className="mt-1">The draft remains unsaved until GoatCitadel confirms the change.</p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" onClick={() => void change.refresh()}>
              Refresh change status
            </Button>
            {change.change.receipt.requiredAction?.kind === "approval" && !confirmed ? (
              <>
                {/* The approval opens here; the Inbox copy stays one link away for whoever prefers it. */}
                {change.change.receipt.requiredAction.approvalId ? (
                  <SettingsApprovalDialog
                    approvalId={change.change.receipt.requiredAction.approvalId}
                    installationSetting
                    onResolved={change.refresh}
                  />
                ) : null}
                <SettingsApprovalOwnerAction
                  plan={change.change.plan}
                  receipt={change.change.receipt}
                  owner={owner}
                  workspaceId="default"
                  viewIdentity={draft.key}
                  label="Open in Inbox"
                />
              </>
            ) : null}
          </div>
          {/* Approving a Settings change applies it (Gateway reconciliation), so the separate Continue step is only
              offered when this card has no in-place approval to decide. */}
          {!confirmed &&
          !(
            change.change.receipt.requiredAction?.kind === "approval" && change.change.receipt.requiredAction.approvalId
          ) ? (
            <ApprovedSettingsContinuation plan={change.change.plan} onSettled={change.refresh} />
          ) : null}
        </div>
      ) : null}
      {notice && !(confirmed && notice.message.startsWith("Change submitted.")) ? (
        <GovernedSettingNoticeLine notice={notice} className="mt-3" />
      ) : null}
      {governed.waiting ? (
        <WaitingSettingsChangeNotice
          waiting={governed.waiting}
          onResolved={governed.clearWaiting}
          showSentence={false}
          onCheckAgain={governed.refresh}
        />
      ) : null}
      <GovernedSettingRecovery governed={governed} label={recoveryLabel} />
    </>
  );
}
