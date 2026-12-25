import { useSyncExternalStore } from "react";

/** What the composer and the goal card tell each other: they load separately, so neither holds the other's state. */
interface ChatGoalUi {
  /** The chat whose goal form is open. */
  formSessionId?: string;
  /** The chat with a goal at work, which changes what its message box says. */
  runningSessionId?: string;
}

/** Marks a refresh the goal card asked for, so the goal itself is not read again for it. */
export const CHAT_GOAL_SIGNAL = "chat_goal";

let state: ChatGoalUi = {};
const listeners = new Set<() => void>();

function update(patch: ChatGoalUi) {
  const next = { ...state, ...patch };
  if (next.formSessionId === state.formSessionId && next.runningSessionId === state.runningSessionId) return;
  state = next;
  for (const listener of listeners) listener();
}

export const openChatGoalForm = (sessionId: string) => update({ formSessionId: sessionId });
export const closeChatGoalForm = () => update({ formSessionId: undefined });
export const setRunningChatGoal = (sessionId: string | undefined) => update({ runningSessionId: sessionId });

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useChatGoalUi(): ChatGoalUi {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
}
