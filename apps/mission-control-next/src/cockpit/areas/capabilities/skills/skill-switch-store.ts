import { useSyncExternalStore } from "react";
import type { CapabilitySkillItem, CapabilitySkillState, SkillLifecycleState } from "@goatcitadel/contracts";

/** Whether the AI could use a skill, and its review state, as the list showed them when a change began. */
export interface SkillReview {
  readonly callable: boolean;
  readonly lifecycleState?: SkillLifecycleState;
}

/**
 * A change the switch asked for and is following: the state it asked for, and the state the list showed when it
 * asked. `target` is unknown for a wait picked up from the list after a reload, so the list's state moving away from
 * `from` is what ends it then.
 *
 * `review` is set for a change that may approve the skill's changed files. Approving them (`kind: "reactivation"`)
 * switches nothing, so only the list's `callable` or review state moving away from `review` ends it, never the state.
 * A wait picked up for a skill whose files changed is taken as approving them until its approval says it switches the
 * skill; it then keeps `review` without `kind`, so either one moving ends it.
 */
export interface SkillChange {
  readonly target?: CapabilitySkillState;
  readonly from: CapabilitySkillState;
  readonly review?: SkillReview;
  readonly kind?: "reactivation";
}

/**
 * Where one skill's switch stands between a click and the list that shows its result. A skill with no entry shows the
 * list's own state. Messages are plain words.
 */
export type SkillSwitchEntry =
  /** The switch's request is on its way. */
  | { readonly phase: "saving" }
  /** The change waits on its approval. The switch keeps the list's state until the approval lands. */
  | ({
      readonly phase: "waiting";
      readonly skillId: string;
      readonly approvalId: string;
      /** Picked up from the list's waiting mark (after a reload) rather than from a click in this tab. */
      readonly recovered?: boolean;
      /** The approval couldn't be read several times in a row; the wait goes on. */
      readonly unreadable?: boolean;
    } & SkillChange)
  /** Approved: the change is being applied, and the list is read until it shows it. */
  | ({ readonly phase: "applying" } & SkillChange)
  /**
   * Why the last change didn't happen. `change` is set only when the checks ran out while the change was still being
   * applied, so the line goes once the list shows it. `revision` is the skill's version in the list when it failed:
   * a line without `change` goes once the skill moves past it some other way, except a conflict, whose line stays until
   * Reload or the next click. `kind` says the change was approving the skill's changed files.
   */
  | {
      readonly phase: "failed";
      readonly message: string;
      readonly conflict: boolean;
      readonly change?: SkillChange;
      readonly revision?: number;
      readonly kind?: "reactivation";
    };

export type FollowingEntry = Extract<SkillSwitchEntry, { phase: "waiting" | "applying" }>;

export const SAVING: SkillSwitchEntry = { phase: "saving" };

/**
 * Whether the list's row shows the change: the state asked for, or after a reload any move away from the old one. A
 * change that may approve the skill's changed files also shows once the AI can use it or its review state moves on;
 * approving them switches nothing, so for that change only its review counts.
 */
export function shows(change: SkillChange, row: CapabilitySkillItem): boolean {
  if (change.target) return row.state === change.target;
  const reviewed =
    change.review !== undefined &&
    (row.callable !== change.review.callable || row.lifecycleState !== change.review.lifecycleState);
  return reviewed || (change.kind !== "reactivation" && row.state !== change.from);
}

/** Only the change an entry follows, without its phase or its wait. */
export const changeOf = ({ target, from, review, kind }: SkillChange): SkillChange => ({
  ...(target ? { target } : {}),
  from,
  ...(review ? { review } : {}),
  ...(kind ? { kind } : {}),
});

/** The change's kind, to spread into an entry or a failure. */
export const kindOf = ({ kind }: SkillChange) => (kind ? { kind } : {});

/** Whether the AI can use the skill, and its review state, as the list shows them now. */
export const reviewOf = ({ callable, lifecycleState }: CapabilitySkillItem): SkillReview => ({
  callable,
  ...(lifecycleState ? { lifecycleState } : {}),
});

/** The change an entry follows, waits on or failed at approves the skill's changed files. */
export const approvesFiles = (entry: SkillSwitchEntry | undefined) =>
  entry !== undefined && entry.phase !== "saving" && entry.kind === "reactivation";

// Entries live for this app session, outside any component. One skill can show as a row and in the open panel at
// once, and a wait for an approval outlasts both. Nothing here is stored in the browser.
const entries = new Map<string, SkillSwitchEntry>();
const listeners = new Set<() => void>();

function publish() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isFollowing(entry: SkillSwitchEntry | undefined): entry is FollowingEntry {
  return entry?.phase === "waiting" || entry?.phase === "applying";
}

// One timer per skill while its entry follows a change, and the reads it started. They don't depend on a mounted
// hook, so closing the panel or leaving the tab doesn't stall the wait, and both stop as soon as the entry
// stops following or leaves the store. What a timer runs belongs to the hook's module, which registers it.
const timers = new Map<string, ReturnType<typeof globalThis.setTimeout>>();
const controllers = new Map<string, AbortController>();
let tickOf: ((skillId: string) => unknown) | undefined;

/** Sets what each skill's timer runs. The hook's module calls it once. */
export function setSkillSwitchTicker(tick: (skillId: string) => unknown) {
  tickOf = tick;
}

/** Runs the skill's next check after `ms`, in place of any check already scheduled. */
export function scheduleSkillSwitchTick(skillId: string, ms: number) {
  const scheduled = timers.get(skillId);
  if (scheduled !== undefined) globalThis.clearTimeout(scheduled);
  timers.set(
    skillId,
    globalThis.setTimeout(() => {
      timers.delete(skillId);
      void tickOf?.(skillId);
    }, ms),
  );
}

/** The signal for the skill's reads while it follows a change. It aborts when the entry stops following. */
export function followSignal(skillId: string): AbortSignal {
  let controller = controllers.get(skillId);
  if (!controller) {
    controller = new AbortController();
    controllers.set(skillId, controller);
  }
  return controller.signal;
}

function stopFollowing(skillId: string) {
  const scheduled = timers.get(skillId);
  if (scheduled !== undefined) globalThis.clearTimeout(scheduled);
  timers.delete(skillId);
  controllers.get(skillId)?.abort();
  controllers.delete(skillId);
}

export function readSkillSwitch(skillId: string): SkillSwitchEntry | undefined {
  return entries.get(skillId);
}

function localApprovalOwner(approvalId: string): string | undefined {
  for (const entry of entries.values()) {
    if (entry.phase === "waiting" && !entry.recovered && entry.approvalId === approvalId) return entry.skillId;
  }
  return undefined;
}

function hasSavingSwitch(): boolean {
  return [...entries.values()].some((entry) => entry.phase === "saving");
}

/** An approval event can reach the browser before the switch request returns its approval ID. */
export async function waitForLocalSkillApproval(approvalId: string): Promise<string | undefined> {
  const owner = localApprovalOwner(approvalId);
  if (owner || !hasSavingSwitch()) return owner;
  return new Promise((resolve) => {
    // Leave unrelated notifications free to show even if a switch request hangs.
    const timer = setTimeout(() => finish(undefined), 1_000);
    const stop = subscribe(() => {
      const skillId = localApprovalOwner(approvalId);
      if (skillId || !hasSavingSwitch()) finish(skillId);
    });
    function finish(skillId: string | undefined) {
      clearTimeout(timer);
      stop();
      resolve(skillId);
    }
  });
}

/** Replaces the skill's entry; `undefined` forgets it, so the switch shows the list's own state again. */
export function setSkillSwitch(skillId: string, entry: SkillSwitchEntry | undefined) {
  if (entries.get(skillId) === entry) return;
  if (entry) entries.set(skillId, entry);
  else entries.delete(skillId);
  if (!isFollowing(entry)) stopFollowing(skillId);
  publish();
}

export function useSkillSwitchEntry(skillId: string): SkillSwitchEntry | undefined {
  return useSyncExternalStore(
    subscribe,
    () => entries.get(skillId),
    () => undefined,
  );
}

export function clearSkillSwitchStore() {
  for (const skillId of [...timers.keys(), ...controllers.keys()]) stopFollowing(skillId);
  entries.clear();
  publish();
}
