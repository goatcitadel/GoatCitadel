import { useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TriggerPublicDelivery, TriggerPublicRecord } from "@goatcitadel/contracts";
import {
  getGatewayCallerScopeRevision,
  subscribeGatewayCallerScope,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { fetchGatewayCurrentAccess } from "@goatcitadel/mission-control-shared/api/shell-client";
import { fetchTriggerTestReceipt, sendTriggerTest } from "@goatcitadel/mission-control-shared/api/triggers";
import { useProjectAccess } from "@goatcitadel/mission-control-shared/hooks/use-current-access";
import { receiptLabels } from "./WorkTriggerDeliveryHistory";

interface TestAttempt {
  revision: number;
  attemptKey: string;
  pending: boolean;
  reconciling: boolean;
}

type TestScope = { key: string; current: () => boolean; recheck: () => void };
type TestResult =
  | { type: "receipt"; receipt: TriggerPublicDelivery }
  | { type: "conflict" }
  | { type: "error"; message: string };

// Keep unresolved attempts by installation and verified principal throughout the app session.
const listeners = new Set<() => void>();
let attempts: ReadonlyMap<string, TestAttempt> = new Map();

const keyFor = (scope: TestScope, triggerId: string) => JSON.stringify([scope.key, triggerId]);

function saveTestAttempt(key: string, attempt?: TestAttempt) {
  const next = new Map(attempts);
  if (attempt) next.set(key, attempt);
  else next.delete(key);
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

export function useTriggerTestScope(workspaceId: string, blocked: boolean): TestScope | undefined {
  const access = useProjectAccess(workspaceId);
  const client = useQueryClient();
  const callerRevision = useSyncExternalStore(subscribeGatewayCallerScope, getGatewayCallerScopeRevision, () => 0);
  const queryKey = ["cockpit-trigger-test-caller", access.identity, callerRevision] as const;
  const query = useQuery({
    queryKey,
    queryFn: fetchGatewayCurrentAccess,
    staleTime: 10_000,
    retry: false,
    enabled: !blocked,
  });
  const caller = query.data;
  if (blocked || !query.isSuccess || !caller?.operatorAccess || !caller.actorId) return undefined;
  return {
    key: JSON.stringify([getGatewayApiBaseUrl(), caller.actorSource, caller.actorId, workspaceId]),
    current: () => access.current() && getGatewayCallerScopeRevision() === callerRevision,
    recheck: () => {
      void client.resetQueries({ queryKey, exact: true });
    },
  };
}

export function useTriggerTestAttempts(scope: TestScope | undefined) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => attempts,
    () => attempts,
  );
  return (triggerId: string) => (scope ? snapshot.get(keyFor(scope, triggerId)) : undefined);
}

export async function runTriggerTest(
  scope: TestScope,
  workspaceId: string,
  { triggerId, revision }: TriggerPublicRecord,
): Promise<TestResult | undefined> {
  if (!scope.current()) return;
  const key = keyFor(scope, triggerId);
  const previous = attempts.get(key);
  if (previous?.pending) return;
  const attempt: TestAttempt = {
    revision: previous?.revision ?? revision,
    attemptKey: previous?.attemptKey ?? crypto.randomUUID(),
    pending: true,
    reconciling: !!previous,
  };
  saveTestAttempt(key, attempt);
  let sent = false;
  try {
    const lookup = previous ? await fetchTriggerTestReceipt(workspaceId, triggerId, attempt.attemptKey) : undefined;
    if (!scope.current()) return;
    let receipt: TriggerPublicDelivery;
    if (lookup?.type === "found") {
      receipt = lookup.receipt;
    } else {
      sent = true;
      receipt = await sendTriggerTest(workspaceId, triggerId, attempt.revision, attempt.attemptKey);
    }
    if (!receipt?.deliveryId || receipt.triggerId !== triggerId || !Object.hasOwn(receiptLabels, receipt.outcome)) {
      throw new Error("The test receipt is unavailable.");
    }
    saveTestAttempt(key);
    if (scope.current()) return { type: "receipt", receipt };
  } catch (cause) {
    if (!scope.current()) return;
    if (isApiRequestError(cause) && (cause.status === 401 || cause.status === 403)) {
      scope.recheck();
    }
    if (sent && isRevisionConflict(cause)) {
      saveTestAttempt(key);
      return { type: "conflict" };
    }
    if (!previous && sent && isDefinitiveRefusal(cause)) {
      saveTestAttempt(key);
      return { type: "error", message: describeApiError(cause, "The test could not be sent.").summary };
    }
    return { type: "error", message: "The outcome is still unknown. Check the original test result again." };
  } finally {
    if (attempts.get(key) === attempt) {
      saveTestAttempt(key, { ...attempt, pending: false, reconciling: true });
    }
  }
}

function isRevisionConflict(cause: unknown) {
  return (
    isApiRequestError(cause) &&
    cause.status === 409 &&
    typeof cause.body === "object" &&
    cause.body !== null &&
    "code" in cause.body &&
    cause.body.code === "TRIGGER_REVISION_CONFLICT"
  );
}

function isDefinitiveRefusal(cause: unknown) {
  return (
    isApiRequestError(cause) &&
    cause.kind === "http" &&
    cause.status !== undefined &&
    cause.status >= 400 &&
    cause.status < 500 &&
    cause.status !== 408 &&
    cause.status !== 409
  );
}
