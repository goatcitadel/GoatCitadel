import {
  canonicalJsonString,
  ConflictError,
  isDurableRunTerminal,
  NotFoundError,
  readDurableChatTurnExecutionPayloadAuthority,
  type ChatDelegateRequest,
  type DurableRunRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { buildStableDelegationId } from "./chat-delegation-identity.js";
import { readChatTurnControl } from "./chat-turn-control.js";
import { freezeChatTurnRequestActor } from "./session-control-service.js";

const OPERATOR_DELEGATION_ID_PREFIX = "operator-delegation";
/** How far back the active branch is searched when its newest turns cannot parent a delegation. */
const PARENT_LINEAGE_LIMIT = 50;

export type DelegationParentStorage = Pick<
  AsyncStorage,
  | "chatDelegationRuns"
  | "chatDelegationSteps"
  | "chatMessages"
  | "chatSessionBranchState"
  | "chatSessionLifecycles"
  | "chatSessionMeta"
  | "chatTurnTraces"
  | "durableRuns"
  | "runImmediateTransaction"
>;

export interface DelegationParentRequest extends Pick<
  ChatDelegateRequest,
  "policyRunId" | "operatorId" | "authActorId" | "authActorSource"
> {
  sessionId: string;
}

/**
 * Finds the durable Chat turn an operator-started delegation runs under when the request does not name one.
 *
 * Mission Control, slash commands and goals know the chat, and sometimes its previous delegation, but not the
 * durable run id that child admission requires. The newest turn on the active branch that this operator could still
 * start children from is used. The admission check verifies the choice again, so this lookup grants nothing.
 *
 * Returns undefined when the request already names a durable run; that run is then the parent.
 */
export async function resolveOperatorDelegationParent(
  storage: DelegationParentStorage,
  input: DelegationParentRequest,
): Promise<string | undefined> {
  const requestedRunId = input.policyRunId?.trim();
  if (requestedRunId && (await findDurableRun(storage, requestedRunId))) return undefined;

  const meta = await storage.chatSessionMeta.get(input.sessionId);
  const intent = meta?.lifecycleIntentId
    ? await storage.chatSessionLifecycles.getIntent(meta.lifecycleIntentId)
    : undefined;
  const leaf = await storage.chatSessionBranchState.get(input.sessionId);
  if (meta && intent && leaf) {
    const actor = canonicalJsonString(
      freezeChatTurnRequestActor({
        content: "",
        operatorId: input.operatorId,
        authActorId: input.authActorId,
        authActorSource: input.authActorSource,
      }),
    );
    const turns = await storage.chatTurnTraces.listLineageFrom(
      input.sessionId,
      leaf.activeLeafTurnId,
      PARENT_LINEAGE_LIMIT,
    );
    for (const turn of turns) {
      const run = turn.durable?.runId ? await findDurableRun(storage, turn.durable.runId) : undefined;
      if (!run || (isDurableRunTerminal(run.status) && run.status !== "completed")) continue;
      const authority = readDurableChatTurnExecutionPayloadAuthority({
        workflowKey: run.workflowKey,
        durableRunId: run.runId,
        payload: run.payload,
      });
      if (
        authority?.sessionId !== input.sessionId ||
        authority.turnId !== turn.turnId ||
        authority.workspaceId !== meta.workspaceId ||
        authority.sessionIncarnationId !== intent.sessionIncarnationId ||
        authority.request.parentDelegationStepId ||
        canonicalJsonString(authority.requestActor) !== actor
      )
        continue;
      // The refusal covers every child of this turn. Falling back to an older turn would get around it.
      if ((await readChatTurnControl(storage, input.sessionId, turn.turnId)).toolClosure)
        throw new ConflictError({
          message: "You denied work on this chat's latest turn. Send a new message in this chat first, then delegate.",
        });
      return run.runId;
    }
  }
  throw new ConflictError({
    message: "This chat has no turn of yours to delegate from. Send a message in this chat first, then delegate.",
  });
}

/** One turn can parent any number of operator-started delegations, so each gets its own id under that turn. */
export function buildOperatorDelegationRunId(sessionId: string, parentRunId: string, uniqueKey: string): string {
  return buildStableDelegationId(OPERATOR_DELEGATION_ID_PREFIX, sessionId, parentRunId, uniqueKey);
}

/** Such a run is not the plan its parent turn owns, so it neither resumes nor conflicts with that plan. */
export function isOperatorDelegationRunId(runId: string): boolean {
  return runId.startsWith(`${OPERATOR_DELEGATION_ID_PREFIX}-`);
}

async function findDurableRun(storage: DelegationParentStorage, runId: string): Promise<DurableRunRecord | undefined> {
  try {
    return await storage.durableRuns.getRun(runId);
  } catch (error) {
    if (error instanceof NotFoundError) return undefined;
    throw error;
  }
}
