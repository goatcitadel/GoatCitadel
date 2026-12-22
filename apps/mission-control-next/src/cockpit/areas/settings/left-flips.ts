import { useEffect, useRef, useSyncExternalStore } from "react";
import type { TrackedAttempt } from "../../../features/native-routes/settings/mutation-attempt-tracking";
import type { GovernedSettingNotice, GovernedSettingValue } from "./use-governed-runtime-setting";

/** One write: what was asked, on which settings version, and the request itself so its outcome can be checked. */
export type SentWrite<T extends GovernedSettingValue> = {
  submitted: T;
  baseRevision: number;
  applying: boolean;
  transport?: TrackedAttempt;
};

/** How a flip stood when no switch was on screen to say so: known not applied, or not known yet. */
export type LeftFlip<T extends GovernedSettingValue> = { installation: string } & (
  | { notice: GovernedSettingNotice }
  | { sent: SentWrite<T>; planId?: string }
);

// Kept by draft key for this app session, until the switch is on screen again and takes it.
const left = new Map<string, LeftFlip<GovernedSettingValue>>();
// The value of each flip whose save is on its way, kept until that save settles, whichever switch is on screen.
const sending = new Map<string, GovernedSettingValue>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function leaveFlip<T extends GovernedSettingValue>(key: string, flip: LeftFlip<T>) {
  left.set(key, flip);
  notify();
}

export function holdSendingFlip(key: string, submitted: GovernedSettingValue) {
  sending.set(key, submitted);
  notify();
}

export function dropSendingFlip(key: string) {
  if (sending.delete(key)) notify();
}

export function useSendingFlip<T extends GovernedSettingValue>(key: string): T | undefined {
  return useSyncExternalStore(
    subscribe,
    () => sending.get(key) as T | undefined,
    () => undefined,
  );
}

/**
 * The flip left for this switch, if any. The switch takes it over (`adopt`) once it can read the settings, and leaves
 * its own behind when it goes off screen while that flip is `unresolved`.
 */
export function useLeftFlip<T extends GovernedSettingValue>(options: {
  key: string;
  installation: string;
  ready: boolean;
  unresolved: () => SentWrite<T> | undefined;
  adopt: (flip: LeftFlip<T>) => void;
}): LeftFlip<T> | undefined {
  const { key, ready } = options;
  const flip = useSyncExternalStore(
    subscribe,
    () => left.get(key) as LeftFlip<T> | undefined,
    () => undefined,
  );
  const latest = useRef(options);
  latest.current = options;
  useEffect(
    () => () => {
      const { installation, unresolved } = latest.current;
      const sent = unresolved();
      if (sent) leaveFlip(latest.current.key, { installation, sent });
    },
    [],
  );
  useEffect(() => {
    if (!flip || !ready) return;
    if (left.delete(key)) notify();
    // Another Gateway's flip says nothing about this one.
    if (flip.installation === latest.current.installation) latest.current.adopt(flip);
  }, [flip, key, ready]);
  return flip;
}

export function __resetLeftFlipsForTests() {
  left.clear();
  sending.clear();
  notify();
}
