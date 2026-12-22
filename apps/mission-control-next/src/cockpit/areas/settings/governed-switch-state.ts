import type { ApprovalRequest } from "@goatcitadel/contracts";
import {
  describeWaitingChange,
  type WaitingSettingsNotice,
} from "../../../features/native-routes/settings/settings-save-outcome";
import { settingsChangeIsConfirmed } from "../../../features/native-routes/settings/use-settings-change";
import type { GovernedRuntimeSetting, GovernedSettingNotice } from "./use-governed-runtime-setting";

/**
 * What a flipped switch says when its change did not apply. It never mentions a draft: the switch goes back to the
 * saved position, so there is nothing kept to save again.
 */
export const SWITCH_COPY = {
  waiting: "Waiting for your approval",
  staleDraft: "This setting changed elsewhere, so your change wasn't sent. The switch shows the saved setting.",
  changedElsewhere: "Not changed. Settings changed elsewhere while this was being saved. Try again.",
  unreadable: "Not changed. The current settings couldn't be read.",
  notSaved: "Not changed. GoatCitadel didn't save this. Try again.",
  earlierEnded: "Not changed. The change that was waiting has ended. Try again if you still want this.",
  unconfirmed: "The change that was waiting has ended, but its result isn't confirmed yet. Check again to see it.",
  neverSettles:
    "This change isn't confirmed yet, and GoatCitadel has no record of how it ended. The switch stays locked until you reload the app.",
  movedOn: "This change was applied, but the setting has changed again since. The switch shows the saved setting.",
  settingsMoved: "Not changed. Another settings change was saved first. Try again if you still want this.",
  denied: "Not changed. You denied it.",
  expired: "Not changed. The approval expired. Try again if you still want this.",
  cancelled: "Not changed. The change was cancelled.",
} as const;

/** What the Gateway answers when it refuses to apply an approved change to settings that have moved on. */
const SETTINGS_MOVED_SUMMARY = "Runtime settings changed after this Change Plan was prepared.";

type Governed = GovernedRuntimeSetting<boolean>;
type VisitChange = NonNullable<Governed["visitChange"]>;
export type SwitchMessage = { tone: GovernedSettingNotice["tone"] | "quiet"; message: string };
export type ApprovalDecision = { approvalId: string; status: ApprovalRequest["status"] };

const quiet = (message: string): SwitchMessage => ({ tone: "quiet", message });

/** The Gateway applies only an `approved` approval; it closes an `edited` one as denied. */
export function isDenied(status: ApprovalRequest["status"] | undefined): boolean {
  return status === "rejected" || status === "edited";
}

/** A switch's own request reads like any other change waiting here; an earlier one is named as such. */
export function waitingSentence(held: WaitingSettingsNotice, own: boolean): string {
  return own && !("unreadable" in held) && held.stage === "approval"
    ? SWITCH_COPY.waiting
    : describeWaitingChange(held);
}

export function approvalIdOf(change: VisitChange | undefined): string | undefined {
  const action = change?.receipt.requiredAction;
  return action?.kind === "approval" ? action.approvalId : undefined;
}

function describeOpen(change: VisitChange, decided: ApprovalRequest["status"] | undefined): SwitchMessage {
  if (isDenied(decided)) return quiet(SWITCH_COPY.denied);
  if (change.error)
    return { tone: "waiting", message: "GoatCitadel couldn't confirm this change yet. It keeps checking." };
  if (decided === "approved") return quiet("Approved. GoatCitadel is applying this change.");
  if (approvalIdOf(change)) return { tone: "waiting", message: SWITCH_COPY.waiting };
  if (change.receipt.requiredAction) return { tone: "waiting", message: "This change needs another step from you." };
  return quiet("GoatCitadel is applying this change.");
}

function describeEnded(change: VisitChange): SwitchMessage | undefined {
  if (settingsChangeIsConfirmed(change)) return undefined;
  const { status } = change.receipt;
  const code = change.plan?.result?.failureCode;
  if (code === "approval_denied") return quiet(SWITCH_COPY.denied);
  if (code === "approval_expired" || code === "expired") return quiet(SWITCH_COPY.expired);
  if (status === "cancelled" || status === "rolled_back") return quiet(SWITCH_COPY.cancelled);
  if (change.plan?.result?.summary === SETTINGS_MOVED_SUMMARY)
    return { tone: "waiting", message: SWITCH_COPY.settingsMoved };
  // The write may have got part of the way, so this says what is known and leaves the position to the saved value.
  const reason = change.plan?.result?.summary ?? change.receipt.summary ?? "";
  return { tone: "failed", message: `GoatCitadel couldn't finish this change. ${reason}`.trim() };
}

/** Where a governed switch stands: the position to show, whether it can be flipped, and the one sentence under it. */
export function describeGovernedSwitch(governed: Governed, decision?: ApprovalDecision) {
  const { draft, current, visitChange, notice, appliedValue } = governed;
  const open = visitChange?.blocking ? visitChange : undefined;
  const decided = decision && decision.approvalId === approvalIdOf(open) ? decision.status : undefined;
  // A sent change is held by its receipt. Only a save on its way, or one whose outcome is unknown, needs the draft.
  const needsDraft = !open && (governed.locked || governed.waitingIsOwn);
  let checked = governed.requested ?? (needsDraft || !draft.isDirty ? draft.value : current);
  if (open) checked = isDenied(decided) ? current : open.submitted === true;
  let message: SwitchMessage | undefined;
  if (open) message = describeOpen(open, decided);
  else if (governed.busy || governed.change.hasPending) message = quiet("Saving…");
  else if (notice) message = notice;
  else if (appliedValue !== undefined) message = { tone: "done", message: appliedValue ? "Turned on." : "Turned off." };
  else if (visitChange) message = describeEnded(visitChange);
  return {
    checked,
    open,
    needsDraft,
    pending: governed.locked || governed.reading || Boolean(governed.waiting),
    message,
  };
}
