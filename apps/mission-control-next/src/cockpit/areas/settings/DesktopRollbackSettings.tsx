import { useId, useState } from "react";
import type { DesktopRollbackOption, DesktopRollbackRequest, DesktopUpdateStatus } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { TimeText } from "../../ui/TimeText";

type ReadyOption = Extract<DesktopRollbackOption, { state: "ready" }>;

function reviewBinding(status: DesktopUpdateStatus, option: ReadyOption) {
  return JSON.stringify([
    status.installedVersion,
    status.installedCommit,
    option.version,
    option.installedAt,
    option.restorePointAt,
    option.recoveryBackupName,
    option.request.targetBuild,
    option.request.installerSha256,
    option.request.backupName,
  ]);
}

export function DesktopRollbackSettings({
  status,
  disabled,
  onRollback,
}: {
  status: DesktopUpdateStatus;
  disabled: boolean;
  onRollback: (request: DesktopRollbackRequest) => void;
}) {
  const staleDescription = useId();
  const [review, setReview] = useState<{ option: ReadyOption; binding: string }>();
  // Older desktop hosts do not publish any rollback inventory.
  if (!status.rollbackOptions) return null;
  const options = status.rollbackOptions.slice(0, 2);
  const selected = review?.option;
  const current = options.find(
    (option) => option.state === "ready" && reviewBinding(status, option) === review?.binding,
  );
  return (
    <section aria-label="Previous versions" className="space-y-3 border-t border-line pt-3">
      <header>
        <h4 className="text-sm font-semibold text-fg">Previous versions</h4>
        <p className="mt-1 text-sm text-fg-secondary">Restore an earlier version and its matching backup.</p>
      </header>
      {options.length === 0 ? (
        <p className="text-sm text-fg-secondary">There are no previous versions saved on this device.</p>
      ) : (
        <ul className="divide-y divide-line">
          {options.map((option) => (
            <li key={option.targetBuild} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div>
                <strong className="text-sm text-fg">{option.version}</strong>
                <p className="text-xs text-fg-secondary">
                  Installed <TimeText value={option.installedAt} absolute />
                </p>
                {option.state === "ready" ? (
                  <p className="text-xs text-fg-secondary">
                    Installer and backup available · <TimeText value={option.restorePointAt} />
                  </p>
                ) : (
                  <p className="text-xs text-fg-secondary">{option.reason}</p>
                )}
              </div>
              {option.state === "ready" ? (
                <Button
                  size="sm"
                  disabled={disabled}
                  aria-label={`Review rollback to ${option.version}`}
                  onClick={() => setReview({ option, binding: reviewBinding(status, option) })}
                >
                  Review rollback
                </Button>
              ) : (
                <span className="text-xs text-fg-secondary">Unavailable</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {selected ? (
        <Dialog
          open
          title={`Roll back to ${selected.version}?`}
          description="GoatCitadel will close, install the retained version, restore its backup, and reopen."
          onOpenChange={(open) => {
            if (!open) setReview(undefined);
          }}
        >
          <div className="space-y-3">
            <dl className="grid gap-2 text-sm text-fg-secondary sm:grid-cols-2">
              <div>
                <dt>Installed now</dt>
                <dd className="font-semibold text-fg">{status.installedVersion}</dd>
              </div>
              <div>
                <dt>Restore point</dt>
                <dd className="font-semibold text-fg">
                  <TimeText value={selected.restorePointAt} absolute />
                </dd>
              </div>
            </dl>
            <p className="text-sm text-fg-secondary">
              Changes made since this restore point will be lost from the running copy. Setup must first verify the
              recovery backup <strong className="break-words font-mono text-fg">{selected.recoveryBackupName}</strong>.
              To recover those changes, upgrade again to the version that created it. Then restore the recovery backup
              in a separate offline step.
            </p>
            <p className="text-sm text-fg-secondary">
              The backup covers the SQLite database, transcripts, audit logs and settings under config/. Save
              runtime-root/.env and other files separately. You may need to reconnect accounts.
            </p>
            {!current ? (
              <p id={staleDescription} className="text-sm text-status-failed">
                The installed build or restore point changed. Close and review again.
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={() => setReview(undefined)}>Cancel</Button>
              <Button
                variant="danger"
                aria-describedby={current ? undefined : staleDescription}
                disabled={disabled || !current}
                onClick={() => {
                  if (disabled || !current) return;
                  setReview(undefined);
                  onRollback(selected.request);
                }}
              >
                Back up and roll back
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}
