import { useSyncExternalStore } from "react";
import {
  subscribeGatewayAccessChange,
  subscribeGatewayCallerScope,
} from "@goatcitadel/mission-control-shared/api/access-scope";

interface TestAttempt {
  revision: number;
  attemptKey: string;
  pending: boolean;
  reconciling: boolean;
}

// Keep unresolved requests across dialog and page navigation for the current caller's app session.
const listeners = new Set<() => void>();
let attempts: ReadonlyMap<string, TestAttempt> = new Map();

const keyFor = (workspaceId: string, triggerId: string) => JSON.stringify([workspaceId, triggerId]);

export function testAttemptFor(workspaceId: string, triggerId: string) {
  return attempts.get(keyFor(workspaceId, triggerId));
}

export function saveTestAttempt(workspaceId: string, triggerId: string, attempt?: TestAttempt) {
  const next = new Map(attempts);
  if (attempt) next.set(keyFor(workspaceId, triggerId), attempt);
  else next.delete(keyFor(workspaceId, triggerId));
  publish(next);
}

function publish(next: ReadonlyMap<string, TestAttempt>) {
  attempts = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function clear() {
  if (attempts.size) publish(new Map());
}

subscribeGatewayAccessChange(clear);
subscribeGatewayCallerScope(clear);

export function useTriggerTestAttempts(workspaceId: string) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => attempts,
    () => attempts,
  );
  return (triggerId: string) => snapshot.get(keyFor(workspaceId, triggerId));
}
