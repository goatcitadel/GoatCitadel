import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../ui/Button";
import { DisclosureSummary } from "../../ui/DisclosureSummary";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { Switch } from "../../ui/Switch";
import { cn } from "../../lib/cn";
import { ApprovedSettingsContinuation } from "./ApprovedSettingsContinuation";
import { GovernedSettingLoadState, GovernedSettingNoticeLine, GovernedSettingRecovery } from "./GovernedSettingParts";
import { SettingsApprovalDialog } from "./SettingsApprovalDialog";
import { SettingsApprovalOwnerAction } from "./SettingsApprovalOwnerAction";
import { WaitingSettingsChangeNotice } from "./WaitingSettingsChangeNotice";
import { approvalIdOf, describeGovernedSwitch, type ApprovalDecision } from "./governed-switch-state";
import type { SettingsApprovalOwner } from "./settings-approval-owner";
import type { GovernedRuntimeSetting } from "./use-governed-runtime-setting";

export interface GovernedSwitchDetails {
  /** The feature flag's technical name, shown with the settings version. */
  flag: string;
  usedIn?: string;
  setup?: { label: string; href: string };
}

/**
 * One on/off setting that applies when it is flipped: its approval opens in place, and a confirmed change offers Undo.
 * The switch shows the saved position, or the requested one while that change is open or its outcome is unknown.
 *
 * Anything the operator needs before deciding goes in `description` or `children`, which stay visible; `details` goes
 * behind More.
 */
export function GovernedSwitchRow({
  governed,
  label,
  description,
  anchor,
  owner,
  details,
  children,
  inList = false,
  tryAgain,
  unavailable = false,
}: {
  governed: GovernedRuntimeSetting<boolean>;
  label: string;
  description: ReactNode;
  anchor: string;
  owner: SettingsApprovalOwner;
  details: GovernedSwitchDetails;
  children?: ReactNode;
  /** One of several rows under a section's own heading, separated by hairlines. */
  inList?: boolean;
  /** Off where the section offers one Try again for all its rows. */
  tryAgain?: boolean;
  /** The switch can't be used now, for the reason `children` gives. */
  unavailable?: boolean;
}) {
  const [decision, setDecision] = useState<ApprovalDecision>();
  const switchRef = useRef<HTMLButtonElement>(null);
  const { draft, change, waiting, undo } = governed;
  const { checked, open, pending, message } = describeGovernedSwitch(governed, decision);
  const approvalId = approvalIdOf(open);
  // A failed background read hides an idle switch, but never one whose change is open or whose outcome is unknown.
  // With neither a saved value nor a requested one there is no position to show.
  const known = governed.reported || governed.requested !== undefined || Boolean(open);
  const showSwitch = governed.ready || (known && (governed.locked || Boolean(waiting)));

  // Each look at a completed change that still isn't confirmed asks again whether the setting has moved on.
  const settleMovedOn = useRef(governed.settleMovedOn);
  settleMovedOn.current = governed.settleMovedOn;
  const held = change.change;
  useEffect(() => {
    if (held?.blocking && held.planCompleted) void settleMovedOn.current();
  }, [held]);

  // A switch has no unsaved state, so a draft left under its key goes.
  const { discard, isDirty } = draft;
  useEffect(() => {
    if (isDirty) discard();
  }, [discard, isDirty]);

  const Heading = inList ? "h4" : "h3";
  const titleId = `${anchor}-title`;
  const descriptionId = `${anchor}-description`;
  const contextId = `${anchor}-context`;
  const refresh = (
    <Button size="sm" onClick={() => void change.refresh()}>
      Refresh change status
    </Button>
  );
  const inbox = open ? (
    <SettingsApprovalOwnerAction
      plan={open.plan}
      receipt={open.receipt}
      owner={owner}
      workspaceId="default"
      viewIdentity={draft.key}
      label="Open in Inbox"
    />
  ) : null;
  // A change that can't be confirmed keeps both ways on in the row itself, so the dialog doesn't repeat them.
  const unconfirmed = Boolean(open?.error);
  return (
    <section
      id={anchor}
      tabIndex={-1}
      aria-labelledby={inList ? undefined : titleId}
      className={cn("border-line-subtle", inList ? "border-b py-4 last:border-b-0" : "mt-4 border-t pt-4")}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 max-w-2xl flex-1">
          <Heading id={titleId} className={cn("font-semibold text-fg", inList ? "text-sm" : "text-md")}>
            {label}
          </Heading>
          <p id={descriptionId} className="mt-1 text-sm text-fg-secondary">
            {description}
          </p>
          {children ? (
            <div id={contextId} className="mt-2 text-xs text-fg-muted">
              {children}
            </div>
          ) : null}
        </div>
        {showSwitch ? (
          <Switch
            ref={switchRef}
            checked={checked}
            label={label}
            onText=""
            offText=""
            describedBy={children ? `${descriptionId} ${contextId}` : descriptionId}
            disabled={unavailable && !pending}
            pending={pending}
            onCheckedChange={(next) => void governed.apply(next)}
          />
        ) : null}
      </div>
      <GovernedSettingLoadState
        governed={governed}
        loading="Loading setting…"
        incomplete="GoatCitadel did not report this setting. Try again, or update GoatCitadel, before changing it."
        tryAgain={tryAgain}
      />
      {message || open ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {message ? <GovernedSettingNoticeLine notice={message} /> : null}
          {undo && !unavailable ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Undo: ${label}`}
              onClick={() => {
                // This button goes away with the change it undoes, so focus moves to the switch it acts on.
                switchRef.current?.focus();
                void undo();
              }}
            >
              Undo
            </Button>
          ) : null}
          {open && approvalId ? (
            <SettingsApprovalDialog
              approvalId={approvalId}
              installationSetting
              onResolved={(status) => {
                if (status && status !== "pending") setDecision({ approvalId, status });
                return change.refresh();
              }}
              loadFailureActions={
                unconfirmed ? (
                  <></>
                ) : (
                  <>
                    {refresh}
                    {inbox}
                  </>
                )
              }
            />
          ) : null}
          {open && (unconfirmed || !approvalId) ? refresh : null}
          {unconfirmed ? inbox : null}
        </div>
      ) : null}
      {open && !approvalId ? <ApprovedSettingsContinuation plan={open.plan} onSettled={change.refresh} /> : null}
      {waiting ? (
        <WaitingSettingsChangeNotice
          waiting={waiting}
          onResolved={governed.clearWaiting}
          showSentence={false}
          onCheckAgain={governed.refresh}
          installationSetting
          {...(governed.waitingIsOwn ? { reviewLabel: "Review approval" } : {})}
        />
      ) : null}
      <GovernedSettingRecovery governed={governed} label={`Inspect ${label} setting activity`} />
      <SwitchDetails governed={governed} label={label} details={details} />
    </section>
  );
}

function SwitchDetails({
  governed: { settings, current },
  label,
  details: { flag, usedIn, setup },
}: {
  governed: GovernedRuntimeSetting<boolean>;
  label: string;
  details: GovernedSwitchDetails;
}) {
  const sources: Partial<Record<string, string>> | undefined = settings.data?.featurePreferences?.sources;
  return (
    <details className="mt-2 text-xs text-fg-muted">
      <DisclosureSummary className="cursor-pointer whitespace-nowrap font-medium text-accent">
        More<span className="sr-only"> about {label}</span>
      </DisclosureSummary>
      <div className="mt-2 max-w-2xl space-y-1">
        {usedIn ? <p>Used in: {usedIn}</p> : null}
        {setup ? (
          <p>
            <NativeOwnerLink href={setup.href} scope={flag}>
              {setup.label}
            </NativeOwnerLink>
          </p>
        ) : null}
        {current && sources?.[flag] === "default" ? <p>On by default</p> : null}
        <p className="break-all font-mono">
          features.{flag}
          {settings.data ? ` · Settings version ${settings.data.revision}` : null}
        </p>
      </div>
    </details>
  );
}
