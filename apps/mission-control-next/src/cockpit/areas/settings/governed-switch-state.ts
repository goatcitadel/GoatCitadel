import type { ApprovalRequest } from "@goatcitadel/contracts";
import { settingsChangeIsConfirmed } from "../../../features/native-routes/settings/use-settings-change";
import type { GovernedRuntimeSetting, GovernedSettingNotice } from "./use-governed-runtime-setting";

/**
 * What a flipped switch says when its change did not apply. It never mentions a draft: the switch goes back to the
 * saved position, so there is nothing kept to save again.
 */
export const SWITCH_COPY = {
  staleDraft: "This setting changed elsewhere, so your change wasn't sent. The switch shows the saved setting.",
  changedElsewhere: "Not changed. Settings changed elsewhere while this was being saved. Try again.",
  unreadable: "Not changed. The current settings couldn't be read.",
  notSaved: "Not changed. GoatCitadel didn't save this. Try again.",
  earlierEnded: "Not changed. The change that was waiting has ended. Try again if you still want this.",
  denied: "Not changed. You denied it.",
  expired: "Not changed. The approval expired. Try again if you still want this.",
  cancelled: "Not changed. The change was cancelled.",
} as const;

type Governed = GovernedRuntimeSetting<boolean>;
type VisitChange = NonNullable<Governed["visitChange"]>;
export type SwitchMessage = { tone: GovernedSettingNotice["tone"] | "quiet"; message: string };
export type ApprovalDecision = { approvalId: string; status: ApprovalRequest["status"] };

const quiet = (message: string): SwitchMessage => ({ tone: "quiet", message });

export function approvalIdOf(change: VisitChange | undefined): string | undefined {
  const action = change?.receipt.requiredAction;
  return action?.kind === "approval" ? action.approvalId : undefined;
}

function describeOpen(change: VisitChange, decided: ApprovalRequest["status"] | undefined): SwitchMessage {
  if (decided === "rejected") return quiet(SWITCH_COPY.denied);
  if (change.error)
    return { tone: "waiting", message: "GoatCitadel couldn't confirm this change yet. It keeps checking." };
  if (decided) return quiet("Approved. GoatCitadel is applying this change.");
  if (approvalIdOf(change)) return { tone: "waiting", message: "Waiting for your approval" };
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
  let checked = needsDraft || !draft.isDirty ? draft.value : current;
  if (open) checked = decided === "rejected" ? current : open.submitted === true;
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
