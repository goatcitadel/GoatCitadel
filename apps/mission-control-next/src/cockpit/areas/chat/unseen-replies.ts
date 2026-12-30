import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { ChatSessionRecord } from "@goatcitadel/contracts";

/**
 * Which finished replies this browser has not shown yet. Only the last visit to each conversation is kept, on this
 * device: it is a reading aid, not a record.
 */
interface SeenReplies {
  /** Replies finished before this were there before the list started tracking, so they are never new. */
  since: number;
  /** When each conversation was last on screen, or its newest reply shown there. */
  seen: Readonly<Record<string, number>>;
}

type ActivitySession = Pick<ChatSessionRecord, "sessionId" | "activity">;

const STORAGE_KEY = "goatcitadel.chat.seen_replies.v1";
export const MAX_SEEN_CONVERSATIONS = 500;
const listeners = new Set<() => void>();
let cachedRaw: string | null = null;
let cached: SeenReplies | null = null;

function parse(raw: string | null): SeenReplies | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<SeenReplies> | null;
    if (!value || !Number.isFinite(value.since) || typeof value.seen !== "object" || !value.seen) return null;
    return {
      since: value.since as number,
      seen: Object.fromEntries(Object.entries(value.seen).filter(([, at]) => Number.isFinite(at))),
    };
  } catch {
    return null;
  }
}

function read(): SeenReplies | null {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return cached; // Storage is blocked: this page still remembers what it showed.
  }
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cached = parse(raw);
  }
  return cached;
}

/** Forgets the oldest visits past the limit, and stops calling anything that old new. */
function bounded(state: SeenReplies): SeenReplies {
  const entries = Object.entries(state.seen).sort(([, a], [, b]) => b - a);
  if (entries.length <= MAX_SEEN_CONVERSATIONS) return state;
  const newestDropped = entries[MAX_SEEN_CONVERSATIONS]?.[1] ?? state.since;
  return {
    since: Math.max(state.since, newestDropped),
    seen: Object.fromEntries(entries.slice(0, MAX_SEEN_CONVERSATIONS)),
  };
}

function write(next: SeenReplies): void {
  cached = bounded(next);
  const raw = JSON.stringify(cached);
  try {
    window.localStorage.setItem(STORAGE_KEY, raw);
    cachedRaw = raw;
  } catch {
    /* Intentionally ignored: storage is full or blocked, and this page still remembers what it showed. */
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  const fromAnotherTab = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", fromAnotherTab);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", fromAnotherTab);
  };
}

/** When the latest reply finished, also one that ended incomplete; null while work is under way or after a failure. */
function finishedReplyAt({ activity }: ActivitySession): number | null {
  const latest = activity?.latestTurn;
  if ((latest?.status !== "completed" && latest?.status !== "partial") || !latest.finishedAt) return null;
  if (Object.values(activity?.turnCounts ?? {}).some((count) => count > 0)) return null;
  const at = Date.parse(latest.finishedAt);
  return Number.isFinite(at) ? at : null;
}

export function markConversationSeen(sessionId: string, at: number): void {
  const state = read() ?? { since: at, seen: {} };
  if ((state.seen[sessionId] ?? -Infinity) >= at) return;
  write({ ...state, seen: { ...state.seen, [sessionId]: at } });
}

/** Tells whether a conversation has a finished reply that was not on screen yet. */
export function useIsReplyUnseen(): (session: ActivitySession) => boolean {
  const state = useSyncExternalStore(subscribe, read, () => null);
  return useCallback(
    (session) => {
      const finishedAt = finishedReplyAt(session);
      return state !== null && finishedAt !== null && finishedAt > (state.seen[session.sessionId] ?? state.since);
    },
    [state],
  );
}

/**
 * Records what the operator has seen: the conversation on screen, for as long as the page is visible. Leaving it
 * records the moment, because the list may not have caught up with a reply that finished just before.
 */
export function useTrackSeenReplies(
  sessions: readonly ActivitySession[],
  shownSessionId: string | null | undefined,
): void {
  // The Gateway's clock, so replies already in the list are not all new the first time.
  const observedAt = Math.max(...sessions.map((session) => Date.parse(session.activity?.observedAt ?? "") || 0), 0);
  useEffect(() => {
    if (observedAt > 0 && read() === null) write({ since: observedAt, seen: {} });
  }, [observedAt]);

  const shown = sessions.find((session) => session.sessionId === shownSessionId);
  const finishedAt = shown ? finishedReplyAt(shown) : null;
  useEffect(() => {
    if (!shownSessionId || finishedAt === null) return;
    const markWhileVisible = () => {
      if (document.visibilityState === "visible") markConversationSeen(shownSessionId, finishedAt);
    };
    markWhileVisible();
    document.addEventListener("visibilitychange", markWhileVisible);
    return () => document.removeEventListener("visibilitychange", markWhileVisible);
  }, [shownSessionId, finishedAt]);

  useEffect(() => {
    if (!shownSessionId) return;
    let visible = document.visibilityState === "visible";
    const onVisibility = () => {
      const next = document.visibilityState === "visible";
      if (visible && !next) markConversationSeen(shownSessionId, Date.now());
      visible = next;
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (visible) markConversationSeen(shownSessionId, Date.now());
    };
  }, [shownSessionId]);
}
