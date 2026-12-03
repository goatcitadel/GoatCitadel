import { useCallback, useEffect, useId, useRef, type RefCallback, type RefObject } from "react";
import {
  capabilitySkillReactivationSummary,
  type CapabilitySkillItem,
  type CapabilitySkillState,
} from "@goatcitadel/contracts";
import {
  skillIntegrityReactivationApprovalEvidence,
  skillStateApprovalEvidence,
} from "@goatcitadel/mission-control-shared/content/skill-state-approval-evidence";
import { Button } from "../../../ui/Button";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { Switch } from "../../../ui/Switch";
import { FeatureOffLink } from "../../settings/FeatureOffLink";
import { useFeatureSwitchOn } from "../../settings/feature-switches";
import { SettingsApprovalDialog } from "../../settings/SettingsApprovalDialog";
import { CANT_SWITCH_NOTE, PINNED_NOTE, presentSkillChange, type SkillStatePresentation } from "./skill-view";
import type { SkillSwitch } from "./use-skill-switch";

const ON_NOTE = "Takes effect in new chats.";
/** Said under the On or Paused note while the Skills in Chat switch is off, because Chat then reads no skill. */
export const SKILLS_IN_CHAT_OFF_LINE = "Chat can't use skills yet: Skills in Chat is turned off.";
// Chat always loads a paused skill it's asked for by name. It picks one for a close match on its own only when the
// activation policy doesn't ask before a paused skill's first use (`chat-skill-selection-runtime.ts`).
const PAUSED_NOTE =
  "Paused skills are used when you name them in Chat. Chat picks one on its own for a close match only if you've turned off first use confirmation.";

function displayState(value: unknown): CapabilitySkillState | undefined {
  if (value === "enabled") return "on";
  if (value === "disabled") return "off";
  if (value === "sleep") return "paused";
  return undefined;
}

/**
 * Review the pending change next to the control that asked for it: the switch, or Approve changed files. A decline
 * publishes no skill event, so check it here without waiting for the next scheduled read. When the control that asked
 * has gone by the time the decision settles (Approve changed files, once another read stopped offering it), focus goes
 * to `fallbacks`, the first that is on the page: the switch, then the panel itself.
 */
function ApprovalInPlace({
  item,
  sw,
  approvalId,
  returnTo,
  fallbacks,
}: {
  item: CapabilitySkillItem;
  sw: SkillSwitch;
  approvalId: string;
  returnTo: RefObject<HTMLButtonElement | null>;
  fallbacks: readonly RefObject<HTMLElement | null>[];
}) {
  const returnFocus = () => {
    const target = [returnTo, ...fallbacks].map((ref) => ref.current).find((element) => element?.isConnected);
    target?.focus({ preventScroll: true });
  };
  return (
    <SettingsApprovalDialog
      approvalId={approvalId}
      workspaceId={null}
      title="Approve this skill change?"
      summary={(approval) => {
        const preview = approval.preview;
        if (preview?.skillId === item.skillId && skillIntegrityReactivationApprovalEvidence(approval)) {
          return capabilitySkillReactivationSummary(item.name);
        }
        if (preview?.skillId === item.skillId && skillStateApprovalEvidence(approval)) {
          return presentSkillChange(
            item.name,
            displayState(preview.state),
            displayState(preview.currentState) ?? item.state,
          );
        }
        return sw.reactivation
          ? capabilitySkillReactivationSummary(item.name)
          : presentSkillChange(item.name, sw.waitingTarget, item.state);
      }}
      presentation="inline"
      loadFailureHint="Reload to try again."
      returnFocus={returnFocus}
      onResolved={() => sw.checkApproval()}
    />
  );
}

/**
 * Approve changed files goes once its files are approved, or once the list no longer offers it. When it had focus as
 * it went, focus moves to the switch, or to the panel itself for a skill with no switch, rather than to the page. Only
 * a button that goes while the panel stays hands focus on: closing the panel moves focus by its own rules.
 */
function useApproveFilesButton(
  offered: boolean,
  switchButton: RefObject<HTMLButtonElement | null>,
  panel: RefObject<HTMLElement | null>,
): { button: RefObject<HTMLButtonElement | null>; ref: RefCallback<HTMLButtonElement> } {
  const button = useRef<HTMLButtonElement | null>(null);
  const hadFocus = useRef(false);
  useEffect(() => {
    if (offered || !hadFocus.current) return;
    hadFocus.current = false;
    restoreFocusAfterClose(switchButton.current ?? panel.current, panel.current);
  }, [offered, switchButton, panel]);
  const ref = useCallback<RefCallback<HTMLButtonElement>>((node) => {
    button.current = node;
    hadFocus.current = false;
    if (!node) return undefined;
    // React runs a ref's cleanup while the button is still on the page, so it can still tell whether it had focus.
    return () => {
      button.current = null;
      hadFocus.current = document.activeElement === node;
    };
  }, []);
  return { button, ref };
}

/** The files the panel's details show, which Approve changed files asks for. */
export interface ShownSkillFiles {
  /** Their tree, once the details say an approval would bind exactly these files (`reactivatable`); else absent. */
  treeSha256: string | undefined;
  /** The details are being read, so what they show may be about to change. */
  reading: boolean;
  /** Reads the details again. */
  readAgain(): void;
}

/**
 * The panel's switch, named "Turn it on or off: <name>" so it never shares a name with the skill's row. The state word
 * stands once, in the badge at the top of the panel, so the switch prints none beside itself. Under it: why the change
 * waits, or what the state means; Approve changed files, for a skill the list marks `reactivatable`; the inline
 * approval; why the last change didn't happen; and Pause or Resume.
 *
 * A skill the switch can't reach (a workspace's own skill) still takes Approve changed files, its approval and its
 * line, under the note that says it can't be switched from here. The button goes once its files are approved, while
 * they apply. It is described by the panel's reason line (`reasonId`), which says why the files need approving, and by
 * the note. `panel` is the whole panel, which takes focus when the button goes and there is no switch to take it.
 *
 * The button asks for exactly the files the details show (`files`): while they are read it stays busy, and details
 * that don't say these are the files an approval would bind are read again rather than guessed at.
 *
 * Beside the page the skill's row reads the wait and a failure out, so the panel stays quiet; a modal inspector hides
 * the page, so there (`announce`) the panel reads them out itself.
 */
export function SkillPanelSwitch({
  item,
  sw,
  state,
  announce,
  reasonId,
  panel,
  files,
}: {
  item: CapabilitySkillItem;
  sw: SkillSwitch;
  state: SkillStatePresentation;
  announce: boolean;
  reasonId: string;
  panel: RefObject<HTMLElement | null>;
  files: ShownSkillFiles;
}) {
  const noteId = useId();
  const skillsInChatOn = useFeatureSwitchOn("chatSkillInstructionsV1Enabled");
  const switchButton = useRef<HTMLButtonElement>(null);
  // Approved files are being applied: the list still marks the skill until it reads it again.
  const offersFiles = item.reactivatable === true && state.kind !== "applying";
  const approveFiles = useApproveFilesButton(offersFiles, switchButton, panel);
  // A failure the store kept from before the panel opened was read out when it happened (see SkillRow).
  const mountedWith = useRef(sw.failure);
  if (!item.switchable && !item.reactivatable && !sw.reactivation) {
    // A skill removed with its plugin has nothing to switch, pause or resume: the reason under the badge says why.
    return item.removedWithPlugin ? null : <p className="text-sm text-fg-secondary">{CANT_SWITCH_NOTE}</p>;
  }
  const busy = sw.pending || sw.waiting;
  const announceFailure = announce && sw.failure !== mountedWith.current;
  return (
    <div className="space-y-2">
      {item.switchable ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm font-medium text-fg">Turn it on or off</span>
          <Switch
            ref={switchButton}
            checked={sw.checked}
            onCheckedChange={sw.setOn}
            label={`Turn it on or off: ${item.name}`}
            onText=""
            offText=""
            pending={busy}
            disabled={item.pinned}
            describedBy={noteId}
          />
        </div>
      ) : item.removedWithPlugin ? null : (
        <p className="text-sm text-fg-secondary">{CANT_SWITCH_NOTE}</p>
      )}
      <div id={noteId} role={announce ? "status" : undefined} className="space-y-1 text-xs text-fg-secondary">
        {/* The notes say what On and Paused do, so only a skill the AI can use here takes one; the reason line under
            the badge already says why any other skill can't be used. */}
        {state.kind === "waiting" || state.kind === "applying" ? (
          <p className="font-medium text-fg">{state.reason}</p>
        ) : state.kind === "on" ? (
          <p>{ON_NOTE}</p>
        ) : state.kind === "paused" ? (
          <p>{PAUSED_NOTE}</p>
        ) : null}
        {skillsInChatOn === false && (state.kind === "on" || state.kind === "paused") ? (
          <p>
            {SKILLS_IN_CHAT_OFF_LINE} <FeatureOffLink flag="chatSkillInstructionsV1Enabled" />
          </p>
        ) : null}
        {item.pinned ? <p>{PINNED_NOTE}</p> : null}
      </div>
      {offersFiles ? (
        // Busy rather than disabled while its change is under way or the details are read, so a keyboard operator
        // keeps their place.
        <Button
          ref={approveFiles.ref}
          size="sm"
          loading={busy || files.reading}
          onClick={() => (files.treeSha256 ? sw.reactivate(files.treeSha256) : files.readAgain())}
          aria-describedby={`${reasonId} ${noteId}`}
        >
          Approve changed files
        </Button>
      ) : null}
      {sw.waitingApprovalId ? (
        <ApprovalInPlace
          key={sw.waitingApprovalId}
          item={item}
          sw={sw}
          approvalId={sw.waitingApprovalId}
          returnTo={sw.reactivation || !item.switchable ? approveFiles.button : switchButton}
          fallbacks={[switchButton, panel]}
        />
      ) : null}
      {sw.failure ? (
        <div role={announceFailure ? "alert" : undefined} className="space-y-1 text-sm text-status-failed">
          <p>{sw.failure.message}</p>
          {sw.failure.conflict ? (
            <Button size="sm" variant="ghost" onClick={sw.reload}>
              Reload
            </Button>
          ) : null}
        </div>
      ) : null}
      {item.switchable && !item.pinned && item.state !== "off" ? (
        // Busy rather than disabled while a change is under way, so a keyboard operator keeps their place.
        <Button size="sm" loading={busy} onClick={() => sw.setPaused(item.state === "on")}>
          {item.state === "on" ? "Pause" : "Resume"}
        </Button>
      ) : null}
    </div>
  );
}
