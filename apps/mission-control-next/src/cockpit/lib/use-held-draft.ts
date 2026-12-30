import { useCallback, useSyncExternalStore } from "react";

/** The oldest text is dropped past this, so a long session can't pile it up. */
const MAX_HELD_DRAFTS = 100;

const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function write(key: string, value: string, empty: string) {
  if (value === (drafts.get(key) ?? empty)) return;
  drafts.delete(key);
  if (value !== empty) drafts.set(key, value);
  if (drafts.size > MAX_HELD_DRAFTS) drafts.delete(drafts.keys().next().value!);
  for (const listener of [...listeners]) listener();
}

/**
 * Like useState for typed text, but the text outlives the field: when a failed refresh or another page takes the form
 * away, it is still there when the form returns. It is kept in memory only, never in browser storage, and a reload
 * clears it. Never use it for a password or another secret.
 */
export function useHeldDraft(
  key: string,
  empty = "",
): [string, (next: string | ((current: string) => string)) => void] {
  const value = useSyncExternalStore(subscribe, () => drafts.get(key) ?? empty);
  const setValue = useCallback(
    (next: string | ((current: string) => string)) =>
      write(key, typeof next === "function" ? next(drafts.get(key) ?? empty) : next, empty),
    [key, empty],
  );
  return [value, setValue];
}

/** For tests, which share this module's memory. */
export function clearHeldDrafts() {
  drafts.clear();
  for (const listener of [...listeners]) listener();
}
