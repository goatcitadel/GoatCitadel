import { useEffect, useRef, useState } from "react";
import type { ApprovalRequest, ChangePlanStatus } from "@goatcitadel/contracts";
import { fetchSettings, patchSettings } from "@goatcitadel/mission-control-shared/api/client";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { withFreshReads } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import {
  classifySettingsSaveFailure,
  findActiveSettingsChange,
  describeWaitingChange,
  findWaitingSettingsChange,
  sendTrackedSettingsSave,
  settingsSaveFinished,
  waitingNoticeFor,
  type WaitingSettingsNotice,
} from "../../../features/native-routes/settings/settings-save-outcome";
import {
  settingsChangeIsConfirmed,
  useSettingsChange,
} from "../../../features/native-routes/settings/use-settings-change";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { dropSendingFlip, holdSendingFlip, leaveFlip, useLeftFlip, useSendingFlip, type SentWrite } from "./left-flips";
import { isDenied, SWITCH_COPY, waitingSentence } from "./governed-switch-state";
import { isRuntimeSettingPlan, SAVE_COPY, type GovernedSettingOptions } from "./governed-setting-options";
import { readSavedNow } from "./read-saved-now";

/** A single runtime setting value that one Settings control drafts and saves. */
export type GovernedSettingValue = string | boolean;
export type GovernedSettingNotice = { tone: "done" | "waiting" | "failed"; message: string };

/**
 * The save lifecycle shared by single-value runtime Settings controls: a session draft over the saved
 * revision, a re-read before the write, the Gateway change plan (receipt, approval, continuation), and what a
 * failed write means: an earlier change still waiting for approval (found again, its approval reopened), a plain
 * refusal (nothing applied, no lock), or a lost answer (the lock holds only until the saved value and the open
 * changes have been read again). Each control supplies only its value, patch and copy.
 *
 * The control owns the settings query, so its literal key stays visible to the settings
 * reader inventory (`SETTINGS_READER_KEYS`), which refreshes it after a settings change.
 */
export function useGovernedRuntimeSetting<T extends GovernedSettingValue>(options: GovernedSettingOptions<T>) {
  const route = useCockpitRoute();
  const parameters = new URLSearchParams(route.search);
  parameters.delete("shell");
  parameters.delete("shellScope");
  const recoveryHref = `${options.recovery.path}${parameters.size ? `?${parameters}` : ""}#${options.recovery.anchor}`;
  const { settings } = options;
  const formCopy = options.copy ?? { ...SWITCH_COPY, saved: "Setting saved." };
  const saved = settings.data ? options.read(settings.data) : undefined;
  const current = saved ?? options.fallback;
  const ready = Boolean(
    settings.data &&
    !settings.isError &&
    saved !== undefined &&
    Number.isSafeInteger(settings.data.revision) &&
    settings.data.revision > 0,
  );
  const draft = useSessionDraft(options.draftKey, current, settings.data?.revision, {
    label: options.draftLabel,
    available: ready,
    onSave: () => save(),
    ...(options.rebase ? { rebase: options.rebase } : {}),
  });
  /** Whether a saved value is the one a submitted value asked for. */
  const holds = (value: T | undefined, submitted: T): boolean => {
    if (value === undefined) return false;
    return options.confirms?.(value, submitted) ?? value === (options.normalize?.(submitted) ?? submitted);
  };
  const change = useSettingsChange<T>({
    key: draft.key,
    operation: options.operation,
    matchesPlan: options.matchesPlan,
    matches: (savedSettings, submitted) => holds(options.read(savedSettings), submitted),
    ...(options.confirms
      ? {
          savedValue: (submitted: T, savedSettings: RuntimeSettingsResponse) =>
            options.read(savedSettings) ?? submitted,
        }
      : options.normalize
        ? { savedValue: options.normalize }
        : {}),
    acceptSaved: (savedValue, savedRevision, submitted) => {
      const clean = draft.acceptSaved(savedValue, savedRevision, submitted);
      setApplied({ value: savedValue, revision: savedRevision });
      options.onSaved?.(savedValue);
      return clean;
    },
    reload: () => reread(),
  });
  const [busy, setBusy] = useState(false);
  // Only this control's own reads (Try again, its save's re-read) hold its Save. A background refetch of the shared
  // settings query (the minute poll, another control's re-read) does not: save() reads the saved settings itself
  // before writing and compares the revision, so a moment-old shown value cannot be saved over a newer one.
  const [ownReads, setOwnReads] = useState(0);
  const readingOwn = ownReads > 0;
  const [outcomeUncertain, setOutcomeUncertain] = useState(false);
  const [notice, setNotice] = useState<GovernedSettingNotice | null>(null);
  const [waiting, setWaiting] = useState<WaitingSettingsNotice | null>(null);
  const [checkingOutcome, setCheckingOutcome] = useState(false);
  // The change this visit saw confirmed; it ends when the saved value moves again or another change starts.
  const [applied, setApplied] = useState<{ value: T; revision: number } | null>(null);
  const appliedMoved = Boolean(
    applied && ready && Number(settings.data?.revision) >= applied.revision && current !== applied.value,
  );
  useEffect(() => {
    if (appliedMoved) setApplied(null);
  }, [appliedMoved]);
  // A change that had already ended when this visit, or its latest save, began is not reported as news.
  const endedPlan = change.change && !change.change.blocking ? change.change.receipt.planId : undefined;
  const [pastPlan, setPastPlan] = useState(endedPlan);
  // The open change a lost answer turned out to be: this control's own request, not somebody's earlier one.
  const [ownPlan, setOwnPlan] = useState<string>();
  async function reread() {
    setOwnReads((count) => count + 1);
    try {
      return await settings.refetch();
    } finally {
      if (mounted.current) setOwnReads((count) => count - 1);
    }
  }
  // The write that may or may not have been applied, kept so its outcome can be checked once the answer is lost.
  const attempt = useRef<SentWrite<T> | null>(null);
  // The value a flip asked for while its outcome is unknown. A sent flip is not unsaved work, so no draft holds it.
  const [requested, setRequested] = useState<T>();
  const checking = useRef(false);
  // A lookup that finishes after the control went away, or after another Gateway was chosen, must not land here.
  const installation = getGatewayApiBaseUrl();
  const mounted = useRef(true);
  const waitingIsOwn = Boolean(waiting && waiting.planId === ownPlan);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const leftFlip = useLeftFlip<T>({
    key: draft.key,
    installation,
    ready,
    unresolved: () => (attempt.current?.applying && requested !== undefined ? attempt.current : undefined),
    adopt: (flip) => {
      if ("notice" in flip) return setNotice(flip.notice);
      attempt.current = flip.sent;
      if (flip.planId) {
        // Held as waiting from the start, so the switch isn't free while the earlier change is looked up.
        const held = { planId: flip.planId, unreadable: true } as const;
        setWaiting(held);
        setNotice({ tone: "waiting", message: describeWaitingChange(held) });
        return void followWaiting(flip.planId);
      }
      checkLostAnswer();
    },
  });
  const sendingFlip = useSendingFlip<T>(draft.key);
  const confirmed = settingsChangeIsConfirmed(change.change);

  /**
   * Saves the draft. A control whose draft has just been replaced by an action of its own, such as Clear, passes that
   * value: the draft it renders has not caught up yet, so the value to save is the one it names.
   */
  function save(value?: T): Promise<boolean> {
    return send(value, false);
  }

  /**
   * Saves a switch the moment it is flipped. Nothing was drafted, so the version the operator saw matters less than the
   * value: when only the shared settings version moved, the save continues on the newer one. Every sentence says where
   * the switch ended up, because a flip has no draft to keep.
   */
  function apply(value: boolean): Promise<boolean> {
    return send(value as T, true);
  }

  async function send(value: T | undefined, applying: boolean): Promise<boolean> {
    const submitted = value ?? draft.value;
    if (
      !ready ||
      !settings.data ||
      options.isValid?.(submitted) === false ||
      readingOwn ||
      (!applying && draft.hasRemoteChanges) ||
      !(value === undefined ? draft.isDirty : value !== current) ||
      outcomeUncertain ||
      waiting ||
      leftFlip ||
      !change.beginSave()
    )
      return false;
    setBusy(true);
    setNotice(null);
    setApplied(null);
    setRequested(undefined);
    setPastPlan(endedPlan);
    if (applying) {
      // An older draft of this setting must not lend the flip its version.
      draft.discard();
      holdSendingFlip(draft.key, submitted);
    }
    const copy = applying ? SWITCH_COPY : formCopy;
    let baseRevision = Number(applying ? settings.data.revision : draft.baseRevision);
    let mutationAttempted = false;
    // A flip that did not apply is said where a switch is on screen: here, or on the row the operator comes back to.
    const report = (shown: GovernedSettingNotice) => {
      if (applying && !mounted.current) leaveFlip(draft.key, { installation, notice: shown });
      else setNotice(shown);
    };
    try {
      const latest = await fetchSettings();
      if (applying && latest.revision > baseRevision) baseRevision = latest.revision;
      if (latest.revision !== baseRevision || options.read(latest) !== current) {
        await reread();
        report({ tone: "waiting", message: copy.staleDraft });
        return false;
      }
      mutationAttempted = true;
      const sentWrite: SentWrite<T> = { submitted, baseRevision, applying };
      attempt.current = sentWrite;
      const response = await sendTrackedSettingsSave(
        () => patchSettings({ expectedRevision: baseRevision, ...options.patch(submitted) }),
        (tracked) => {
          if (tracked) sentWrite.transport = tracked;
          else delete sentWrite.transport;
        },
      );
      const accepted = change.receive(response, submitted, baseRevision);
      // A switch row reads the change itself, so it needs no sentence about the save.
      if (!applying)
        setNotice({
          tone: accepted ? "done" : "waiting",
          message: accepted ? formCopy.saved : "Change submitted. Review its status before another save.",
        });
      await reread();
      return accepted;
    } catch (error) {
      const failure = classifySettingsSaveFailure(error);
      if (!mutationAttempted) {
        if (failure.kind === "conflict" || failure.kind === "waiting") {
          await reread();
          report({ tone: "waiting", message: copy.changedElsewhere });
        } else {
          report({
            tone: "failed",
            message: `${applying ? SWITCH_COPY.unreadable : "Could not confirm current settings."} ${describeApiError(error).summary}`,
          });
        }
      } else if (failure.kind === "waiting") {
        // An earlier change to this setting is still open: lead to its approval and keep the draft.
        await reread();
        if (applying && !mounted.current && attempt.current)
          leaveFlip(draft.key, { installation, sent: attempt.current, planId: failure.planId });
        else await followWaiting(failure.planId);
      } else if (failure.kind === "conflict") {
        await reread();
        report({ tone: "waiting", message: copy.changedElsewhere });
      } else if (failure.kind === "refused") {
        report({ tone: "failed", message: `${applying ? "Not changed." : "Not saved."} ${failure.reason}` });
      } else if (applying && !mounted.current && attempt.current) {
        leaveFlip(draft.key, { installation, sent: attempt.current });
      } else checkLostAnswer();
      return false;
    } finally {
      // Whatever is still open or unknown is held by the change itself, by `requested` or by a left flip.
      if (applying) dropSendingFlip(draft.key);
      change.endSave();
      setBusy(false);
    }
  }

  /**
   * Looks at the earlier change a conflict (or a refresh) names and says what it is: still open (shown, with its
   * approval or link), finished (nothing to show; the saved setting speaks), not a Settings change (the ordinary
   * conflict copy), or unreadable (kept, with its Inbox link).
   */
  async function followWaiting(planId: string): Promise<void> {
    const lookup = await findWaitingSettingsChange(planId);
    if (!mounted.current || getGatewayApiBaseUrl() !== installation) return;
    if (lookup.kind === "unreadable" && waiting && !("unreadable" in waiting)) return;
    const flipped = attempt.current?.applying ? attempt.current : undefined;
    if (flipped && lookup.kind === "finished") return settleFlip(flipped.submitted, planId, lookup.status);
    const held = waitingNoticeFor(lookup, planId);
    setWaiting(held);
    if (held) setNotice({ tone: "waiting", message: waitingSentence(held, Boolean(flipped) && planId === ownPlan) });
    else {
      setRequested(undefined);
      setNotice(
        lookup.kind === "foreign"
          ? { tone: "waiting", message: (flipped ? SWITCH_COPY : formCopy).changedElsewhere }
          : null,
      );
      await reread();
    }
  }

  function checkLostAnswer() {
    if (attempt.current?.applying) setRequested(attempt.current.submitted);
    setOutcomeUncertain(true);
    setNotice({ tone: "waiting", message: SAVE_COPY.checking });
    void checkOutcome();
  }

  /**
   * The change a flipped switch was waiting on has ended: the saved value says whether the switch moved. Until it can
   * be read nothing is known, so the switch stays locked where it was put, held as waiting even when the change had
   * ended before it was ever shown. Nothing is left to approve, so that hold offers only Check again.
   */
  async function settleFlip(submitted: T, planId: string, status: ChangePlanStatus): Promise<void> {
    const latest = await readSavedNow(options.read);
    if (!mounted.current || getGatewayApiBaseUrl() !== installation) return;
    if (!latest) {
      setWaiting({ planId, stage: "applying" });
      setRequested(submitted);
      setNotice({ tone: "waiting", message: SWITCH_COPY.unconfirmed });
      return;
    }
    await withFreshReads(() => reread());
    setWaiting(null);
    setRequested(undefined);
    if (latest.value === submitted) {
      setNotice(null);
      setApplied(latest);
    } else {
      const wasApplied = status === "completed" || status === "applied";
      setNotice({ tone: "waiting", message: wasApplied ? SWITCH_COPY.movedOn : SWITCH_COPY.earlierEnded });
    }
  }

  /**
   * A switch's change completed, but the saved settings don't confirm it. When a fresh read shows another value, the
   * setting has moved again since, so the change is over; anything else is left to the next look at the change.
   */
  async function settleMovedOn(): Promise<void> {
    const held = change.change;
    if (!held?.blocking || !held.planCompleted) return;
    const latest = await readSavedNow(options.read);
    if (!mounted.current || getGatewayApiBaseUrl() !== installation) return;
    if (!latest || latest.value === held.submitted || latest.revision <= held.baseRevision) return;
    await withFreshReads(() => reread());
    setNotice({ tone: "waiting", message: SWITCH_COPY.movedOn });
    change.release(held.receipt.planId);
  }

  /** Takes a lost save as applied when the saved value, on a newer version, is the one it asked for. */
  async function confirmSaved(sent: SentWrite<T>, { value, revision }: { value: T; revision: number }) {
    if (!holds(value, sent.submitted) || revision <= sent.baseRevision) return false;
    draft.acceptSaved(value, revision, sent.submitted);
    options.onSaved?.(value);
    setApplied({ value, revision });
    setRequested(undefined);
    setOutcomeUncertain(false);
    setNotice(sent.applying ? null : { tone: "done", message: formCopy.saved });
    await reread();
    return true;
  }

  /**
   * After a save whose answer was lost: first asks the Gateway whether that very request has finished. Reads of the
   * open changes and the saved value say "not saved" only once it has, because a request still running can apply after
   * both reads. Then it reads the open changes first and the saved value second, so a change that finishes in between
   * shows up as the saved value. All reads are made after the write, never joined to an older one. Saving stays paused
   * while the request may still be running or a read fails; neither is ever reported as "not saved". A Gateway that
   * stopped mid-save never finishes the request, so for a flip the saved value on a newer version confirms it too.
   */
  async function checkOutcome(): Promise<void> {
    const sent = attempt.current;
    if (!sent || checking.current) return;
    checking.current = true;
    setCheckingOutcome(true);
    const keepLocked = () =>
      setNotice({ tone: "failed", message: sent.applying ? SWITCH_COPY.unanswered : SAVE_COPY.unconfirmed });
    try {
      // Without an attempt identity nothing can say the request is over, so "not saved" cannot be concluded below.
      const finished = sent.transport ? await settingsSaveFinished(sent.transport) : false;
      if (sent.transport && !finished) {
        const saved = sent.applying ? await readSavedNow(options.read) : undefined;
        if (!saved || !(await confirmSaved(sent, saved))) keepLocked();
        return;
      }
      const active = await findActiveSettingsChange(
        (plan) => options.matchesPlan?.(plan, sent.submitted) ?? isRuntimeSettingPlan(plan, options.operation),
      );
      if (active === "unreadable") return keepLocked();
      const latest = await readSavedNow(options.read);
      if (!latest) return keepLocked();
      if (await confirmSaved(sent, latest)) return;
      if (!active && !finished) return keepLocked();
      setOutcomeUncertain(false);
      if (active) {
        setOwnPlan(active.planId);
        setWaiting(active);
        setNotice({ tone: "waiting", message: waitingSentence(active, sent.applying) });
      } else {
        setRequested(undefined);
        setNotice({ tone: "failed", message: sent.applying ? SWITCH_COPY.notSaved : SAVE_COPY.notSaved });
      }
      await reread();
    } finally {
      checking.current = false;
      setCheckingOutcome(false);
    }
  }
  const locked = busy || change.hasPending || outcomeUncertain || Boolean(leftFlip);
  const appliedValue = applied && !appliedMoved ? applied.value : undefined;
  const undoTo = typeof appliedValue === "boolean" ? !appliedValue : undefined;
  return {
    settings,
    ready,
    /** The Gateway has reported a usable value, even if the latest read failed. */
    reported: saved !== undefined,
    current,
    draft,
    change,
    confirmed,
    busy,
    /** This control's own re-read is running (not the shared minute poll). */
    reading: readingOwn,
    outcomeUncertain,
    notice,
    waiting,
    /** Called once the waiting change was decided: the control reads the saved setting again. */
    clearWaiting: (status?: ApprovalRequest["status"]) => {
      if (waiting && attempt.current?.applying) {
        if (!isDenied(status)) return void followWaiting(waiting.planId);
        setWaiting(null);
        setRequested(undefined);
        setNotice({ tone: "waiting", message: SWITCH_COPY.denied });
        void reread();
        return;
      }
      // The waiting sentence goes with the change; a notice set since stays.
      const sentence = waiting ? describeWaitingChange(waiting) : undefined;
      setNotice((shown) => (shown && shown.message === sentence ? null : shown));
      setWaiting(null);
      void reread();
    },
    checkOutcome,
    checkingOutcome,
    // While a change is waiting, its sentence is the notice and stays until the change is settled.
    clearNotice: () => {
      if (!waiting) setNotice(null);
    },
    /** Controls stay read-only while a save, a pending change or an unknown outcome is outstanding. */
    locked,
    canSave:
      draft.isDirty &&
      options.isValid?.(draft.value) !== false &&
      !draft.hasRemoteChanges &&
      !busy &&
      !readingOwn &&
      !change.hasPending &&
      !outcomeUncertain &&
      !waiting,
    save,
    /** Saves a switch as it is flipped (boolean settings only). */
    apply,
    /** The value this visit saw confirmed and that is still the saved one. */
    appliedValue,
    /** Sends the previous value as an ordinary change; there only while this visit's confirmed change still stands. */
    undo:
      undoTo !== undefined && ready && current === appliedValue && !locked && !waiting
        ? () => apply(undoTo)
        : undefined,
    /** The latest change of this visit: still open, or ended since the visit or its latest save began. */
    visitChange:
      change.change && (change.change.blocking || change.change.receipt.planId !== pastPlan)
        ? change.change
        : undefined,
    /** The waiting change is this control's own request, so the value it asked for is still the one to show. */
    waitingIsOwn,
    /** The value a flip asked for while its save is on its way or its outcome is unknown. */
    requested:
      leftFlip && "sent" in leftFlip && !leftFlip.planId ? leftFlip.sent.submitted : (sendingFlip ?? requested),
    settleMovedOn,
    refresh: () => {
      void reread();
      if (change.change) void change.refresh();
      if (waiting) void followWaiting(waiting.planId);
    },
    recoveryHref,
  };
}

export type GovernedRuntimeSetting<T extends GovernedSettingValue> = ReturnType<typeof useGovernedRuntimeSetting<T>>;
