import { turnAgentCeiling } from "./agent-access-runtime.js";
import { createHash, randomUUID } from "node:crypto";
import {
  canonicalJsonString,
  ConflictError,
  NotFoundError,
  type ChatDelegateRequest,
  type ChatDelegateResponse,
  type ChatDelegationRunRecord,
  type ChatDelegationStepRecord,
  type ChatUserInputPromptRecord,
  type ChatTurnTraceRecord,
  type DurableRunRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import type { ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { resolveDelegatedAgents, type DelegatedAgent } from "./agent-runtime-resolver.js";
import { describeArchivedRoles, specialistPlanHash, splitArchivedRoles } from "./agent-specialist-service.js";
import type { ChatDelegationRunOptions } from "./chat-delegation-service.js";
import { isRestrictedAutonomousPermissionProfile } from "./code-mode-request-eligibility.js";
import {
  assertChatTurnToolUseOpen,
  CHAT_TURN_CONTROL_KEY,
  readChatTurnControl,
  updateChatTurnControl,
  type ChatTurnControl,
} from "./chat-turn-control.js";

export const CONFIRMED_DELEGATION_WORKFLOW = "chat.confirmed-delegation.v1";
export const CONFIRMED_DELEGATION_WAKE_EVENT = "chat.confirmed_delegation.resolved";

export interface ConfirmedDelegationProposal {
  promptId: string;
  bindingHash: string;
  specialistHash?: string;
  objective: string;
  roles: string[];
  /** Suggested roles left out because their profile is archived, kept so the stored question can name them. */
  archivedRoles?: string[];
  /** Each role that runs on its agent's own model, kept so the stored question can name it. */
  workerModels?: string[];
  declined?: boolean;
}

export interface ConfirmedDelegationHost {
  storage: Storage;
  /** Each role that would run on its agent's own model, for example "qa on a-model". */
  describeWorkerModels(run: ChatTurnAgentRunnerInput, agents: ReadonlyMap<string, DelegatedAgent>): Promise<string[]>;
  assertDelegationExecutionAllowed?(turn: { sessionId: string; turnId: string; workspaceId?: string }): Promise<void>;
  runDelegation(
    sessionId: string,
    request: ChatDelegateRequest,
    options: ChatDelegationRunOptions,
  ): Promise<ChatDelegateResponse>;
}

export type ConfirmedDelegationResult =
  | { prompt: ChatUserInputPromptRecord }
  | { result: ChatDelegateResponse; waiting: boolean; proposalId: string };

/** The stored plan the operator answered "Run this plan" to, read from the parent turn's own durable run. */
function readAcceptedProposal(run: DurableRunRecord): ConfirmedDelegationProposal | undefined {
  const proposal = (run.metadata?.[CHAT_TURN_CONTROL_KEY] as ChatTurnControl | undefined)?.delegationProposal;
  if (
    !proposal ||
    proposal.declined ||
    typeof proposal.bindingHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(proposal.bindingHash) ||
    !Array.isArray(proposal.roles) ||
    !proposal.roles.length
  )
    return undefined;
  const answers = Array.isArray(run.payload.userInputResponses) ? run.payload.userInputResponses : [];
  const answer = answers.find((value) => value && typeof value === "object" && value.promptId === proposal.promptId);
  return answer?.response?.kind === "single_select" && answer.response.optionId === "run_plan" ? proposal : undefined;
}

function matchesProposal(
  delegation: ChatDelegationRunRecord,
  run: DurableRunRecord,
  proposal: ConfirmedDelegationProposal,
): boolean {
  return (
    delegation.parentRunId === run.runId &&
    delegation.workflowTemplate === CONFIRMED_DELEGATION_WORKFLOW &&
    delegation.executionPlanId === proposal.promptId &&
    delegation.mode === "sequential" &&
    delegation.objective === proposal.objective &&
    canonicalJsonString(delegation.roles) === canonicalJsonString(proposal.roles)
  );
}

/**
 * Whether a child step belongs to the exact plan the operator accepted on its parent turn. A parent whose tool use was
 * closed starts no more children, but one already running may still finish: its runner ends it without tools.
 */
export function isAcceptedDelegationPlan(
  parent: DurableRunRecord,
  delegation: ChatDelegationRunRecord,
  step: ChatDelegationStepRecord,
  newDispatch: boolean,
): boolean {
  const proposal = readAcceptedProposal(parent);
  const control = parent.metadata?.[CHAT_TURN_CONTROL_KEY] as ChatTurnControl | undefined;
  return (
    proposal !== undefined &&
    !(newDispatch && control?.toolClosure) &&
    matchesProposal(delegation, parent, proposal) &&
    step.role === proposal.roles[step.index] &&
    step.instructionSnapshot?.objective === proposal.objective
  );
}

/** A projection alone cannot authorize recovery of a parked delegation. */
export async function hasConfirmedDelegationWaitingEvidence(
  storage: Pick<Storage, "chatDelegationRuns">,
  run: DurableRunRecord,
  trace: ChatTurnTraceRecord,
): Promise<boolean> {
  const link = trace.routing?.confirmedDelegation;
  const wait = run.metadata?.waitForEvent as { eventKey?: unknown; correlationId?: unknown } | undefined;
  const proposal = readAcceptedProposal(run);
  if (
    trace.status !== "waiting_for_tool" ||
    link?.waiting !== true ||
    run.workflowKey !== "chat.turn.execute" ||
    run.payload.version !== "chat.turn.execute.v2" ||
    trace.durable?.runId !== run.runId ||
    run.payload.sessionId !== trace.sessionId ||
    run.payload.turnId !== trace.turnId ||
    wait?.eventKey !== CONFIRMED_DELEGATION_WAKE_EVENT ||
    wait.correlationId !== link.runId ||
    proposal?.promptId !== link.proposalId
  )
    return false;
  try {
    const delegation = await storage.chatDelegationRuns.get(link.runId);
    return delegation.sessionId === trace.sessionId && matchesProposal(delegation, run, proposal);
  } catch (error) {
    if (error instanceof NotFoundError) return false;
    throw error;
  }
}

/** Called only inside the canonical wake transaction, after waiting authority verification. */
export async function resumeConfirmedDelegationWait(
  storage: Pick<Storage, "chatDelegationRuns" | "chatTurnTraces">,
  run: DurableRunRecord,
  event: { eventKey: string; correlationId?: string },
): Promise<void> {
  if (event.eventKey !== CONFIRMED_DELEGATION_WAKE_EVENT) return;
  if (run.status !== "waiting" || typeof run.payload.turnId !== "string")
    throw new ConflictError({ message: "Confirmed delegation is no longer waiting." });
  const trace = await storage.chatTurnTraces.get(run.payload.turnId);
  if (
    event.correlationId !== trace.routing?.confirmedDelegation?.runId ||
    !(await hasConfirmedDelegationWaitingEvidence(storage, run, trace))
  )
    throw new ConflictError({ message: "Confirmed delegation wake does not match its stored plan." });
  const resumed = await storage.chatTurnTraces.patchIfStatus(trace.turnId, ["waiting_for_tool"], {
    status: "queued",
    pendingUserInput: null,
    durable: { ...trace.durable!, status: "queued" },
  });
  if (!resumed) throw new ConflictError({ message: "Confirmed delegation wait changed before wake." });
}

const NAMED_DELEGATION_ROLES = [
  [/\barchitect\b/u, "architect"],
  [/\bproduct (?:strategist|goat|agent|specialist)\b/u, "product"],
  [/\bops (?:operator|goat|agent|specialist)\b/u, "ops"],
  [/\bpersonal assistant\b/u, "assistant"],
  [/\bmemory[ _-]maintainer\b/u, "memory_maintainer"],
  [/\b(?:qa|tester|testing specialist)\b/u, "qa"],
  [/\b(?:researcher|research agent)\b/u, "researcher"],
  [/\b(?:coder|coding agent|developer)\b/u, "coder"],
  [/\b(?:reviewer|review agent)\b/u, "reviewer"],
] as const;

const GENERIC_WORKERS = /\b(?:subagents?|agents?|specialists?)\b/u;

const LEADING_WORDS = /^(?:(?:both|the|a|an|my|our|your)\s+)+/u;

/**
 * Reads who gets the work after a verb such as "ask" or "delegate". Names inside the task itself are not workers:
 * "ask QA to check the coder's patch" names one, and "delegate the fix to the coder and the review to QA" names two.
 */
function readAssignment(verb: string, rest: string): { named: string; workers: string[] } {
  const included = rest.split(
    /[.;!?\n]|\b(?:except|excluding|without|instead of|rather than|(?:but )?not|no)\s+/u,
    1,
  )[0]!;
  const upToTask = (clause: string) => clause.split(/\b(?:to|for|on|with|about)\s+/u, 1)[0]!.trim();
  const named = upToTask(included);
  const direct = findNamedRoles(verb, named);
  if (verb.startsWith("delegate")) {
    const clauses = included
      .split(/\bto\s+/u)
      .slice(1)
      .map(upToTask);
    const strict = clauses.filter((clause) => isWorkerTarget(verb, clause, false));
    // "To senior coder" has no article, so it only counts when nothing clearer names the worker.
    const targets = (strict.length ? strict : clauses.filter((clause) => isWorkerTarget(verb, clause, true))).flatMap(
      (clause) => findNamedRoles(verb, clause),
    );
    if (verb !== "delegate") return { named, workers: [...direct, ...targets] };
    return { named, workers: targets.length ? targets : direct };
  }
  if (GENERIC_WORKERS.test(named) && direct.length === 0) {
    const purpose = included.slice(included.indexOf(named) + named.length).match(/^\s*for\s+(.*)$/su)?.[1];
    return { named, workers: purpose ? findNamedRoles(verb, upToTask(purpose)) : [] };
  }
  // "Use the researcher to compare sources and the coder to implement it" assigns a second worker.
  const coordinated = included
    .split(/,\s*|\b(?:and|then|plus)\s+/u)
    .slice(1)
    .filter((piece) => upToTask(piece) !== piece.trim())
    .map(upToTask)
    .filter((worker) => {
      const name = worker.replace(LEADING_WORDS, "");
      return findRoleMatches(verb, name).some(({ index, text }) =>
        index === 0 ? text === name : isWorkerTarget(verb, worker, false),
      );
    })
    .flatMap((worker) => findNamedRoles(verb, worker));
  return { named, workers: [...direct, ...coordinated] };
}

/** "The coder" and "the senior coder" are workers. "Compare the coder" and "the coder notes for the senior" are not. */
function isWorkerTarget(verb: string, clause: string, allowNoArticle: boolean): boolean {
  const name = clause.replace(LEADING_WORDS, "");
  if (findRoleMatches(verb, name)[0]?.index === 0) return true;
  if (name === clause && !allowNoArticle) return false;
  const first = name.split(/[,&+]|\b(?:and|then|plus)\b/u, 1)[0]!.trim();
  const role = findRoleMatches(verb, first)[0];
  if (!role || role.index + role.text.length !== first.length) return false;
  return /^(?:(?!(?:the|an?|of|by|from|in)\s)[\w-]+\s+){1,3}$/u.test(first.slice(0, role.index));
}

function findNamedRoles(verb: string, clause: string): string[] {
  return findRoleMatches(verb, clause).map(({ role }) => role);
}

function findRoleMatches(verb: string, clause: string): Array<{ index: number; role: string; text: string }> {
  const matches = NAMED_DELEGATION_ROLES.flatMap(([pattern, role]) => {
    // "The coder's patch" is a thing to work on, not a worker.
    const hit = [...clause.matchAll(new RegExp(pattern.source, "gu"))].find(
      (candidate) => !/^['’]s\b/u.test(clause.slice(candidate.index! + candidate[0].length)),
    );
    return hit ? [{ index: hit.index!, role: role as string, text: hit[0] }] : [];
  });
  // Bare "Product" and "Ops" are role names only in an assignment or a list.
  // "Use this product" and "use the product catalog" should remain ordinary work.
  for (const label of clause.matchAll(/\b(product|ops)\b(?=\s*(?:$|[,&+]|\b(?:and|then|plus)\b))/gu)) {
    const before = clause.slice(0, label.index).trimEnd();
    if (!before || /(?:[,&+]|\b(?:and|then|plus))$/u.test(before) || (before === "the" && verb !== "use")) {
      matches.push({ index: label.index!, role: label[1] === "product" ? "product" : "ops", text: label[1]! });
    }
  }
  return matches.sort((left, right) => left.index - right.index);
}

const HELPERS = String.raw`(?:subagents?|agents?|specialists?|delegat\w*|tools?)\b`;
const REFUSAL = new RegExp(
  String.raw`\b(?:no|without|avoid|never|do not|don't|don’t)\b(?=[^.;!?\n]*\b${HELPERS})`,
  "gu",
);
const DIRECT_REFUSAL = new RegExp(
  String.raw`^\S+(?:\s+not)?\s+(?:(?:use|using|ask|asking|start|run|spawn|call|calling|any|other|more|extra|the|a|an|my|your|need|for|to)\s+){0,4}${HELPERS}`,
  "u",
);

/**
 * "Don't use subagents" refuses help. "Use QA to check that no users have admin tools" is a task about tools: once a
 * worker has a task, only words that refuse the helpers themselves count, and never inside what it should check.
 */
function refusesHelpers(text: string): boolean {
  return [...text.matchAll(REFUSAL)].some((refusal) => {
    const before = text
      .slice(0, refusal.index)
      .split(/[.;!?\n]/u)
      .at(-1)!;
    if (!/\b(?:use|start|run|spawn|ask|delegate)\s.*\b(?:to|for)\s/u.test(before)) return true;
    if (/\b(?:that|whether|if|where|why|how)\s[^,]*$/u.test(before)) return false;
    // "Check no tools are exposed" is the task. "Test this with no tools" and "test this, no tools" refuse them.
    if (refusal[0] === "no" && !/(?:,|\b(?:with|use|using|and|but))\s*$/u.test(before)) return false;
    return DIRECT_REFUSAL.test(text.slice(refusal.index));
  });
}

/** A routing hint for this active turn, never permission to start a child. */
export function suggestActiveTurnDelegationRoles(content: string): string[] {
  const text = content.toLowerCase();
  if (refusesHelpers(text) || /\b(?:answer directly|single run)\b/u.test(text)) return [];
  // Only the names in the assignment are targets. "Ask QA to check the coder's patch"
  // describes one worker, and "use this product to..." is an ordinary request.
  const selected = new Set<string>();
  let explicit = false;
  let refused = false;
  for (const match of text.matchAll(/\b(use|start|run|spawn|ask|delegate(?: to)?)\s+/gu)) {
    // "Don't ask the coder" refuses this worker. "Use QA to check that no users run old versions" doesn't.
    if (/\b(?:never|avoid|do not|don't|don’t)\s+(?:\w+\s+)?$/u.test(text.slice(0, match.index))) {
      refused = true;
      continue;
    }
    const start = match.index! + match[0].length;
    const { named, workers } = readAssignment(match[1]!, text.slice(start, start + 260));
    for (const role of workers) selected.add(role);
    if (GENERIC_WORKERS.test(named)) explicit = true;
  }
  // Keep every explicitly named role in order. Only inferred work streams use the three-role suggestion limit.
  if (selected.size > 0) return [...selected];
  if (refused) return [];
  if (!explicit) {
    // A bounded hint for clearly separate work streams; ordinary questions do
    // not pay for an extra planning completion.
    if (text.length < 90) return [];
    const work = [
      [/\b(?:research|investigate|compare sources)\b/u, "researcher"],
      [/\b(?:implement|refactor|build the)\b/u, "coder"],
      [/\b(?:test|verify|qa)\b/u, "qa"],
      [/\b(?:review|audit)\b/u, "reviewer"],
    ] as const;
    const useful = work.filter(([pattern]) => pattern.test(text)).map(([, role]) => role);
    return useful.length >= 3 ? useful.slice(0, 3) : [];
  }
  return ["researcher"];
}

function bindingHash(input: ChatTurnAgentRunnerInput, content: string): string {
  return createHash("sha256")
    .update(
      canonicalJsonString({
        sessionId: input.sessionId,
        turnId: input.turnId,
        content,
        profileHash: input.capabilityProfile?.hashes.profileHash,
        providerId: input.providerId,
        model: input.model,
        subagentPolicy: input.subagentPolicy,
        permissionProfileId: input.permissionProfileId,
      }),
    )
    .digest("hex");
}

/** Only an operator can answer the question; a scheduled, channel or agent-peer turn would wait for it forever. */
function isOperatorTurn(run: DurableRunRecord, input: ChatTurnAgentRunnerInput): boolean {
  if (isRestrictedAutonomousPermissionProfile(input.permissionProfileId)) return false;
  // Peer turns are admitted with an operator actor kind, so the authentication source tells them apart.
  if (input.authActorSource === "a2a_peer" || input.authActorSource === "mesh_node") return false;
  const actor = run.payload.requestActor;
  return Boolean(actor && typeof actor === "object" && "actorKind" in actor && actor.actorKind === "operator");
}

/** The message as admitted. A resumed turn's own content also carries the answers given while it waited. */
function readAdmittedContent(run: DurableRunRecord, input: ChatTurnAgentRunnerInput): string {
  if (input.capabilityProfileContent) return input.capabilityProfileContent;
  const request = run.payload.request;
  return request && typeof request === "object" && "content" in request && typeof request.content === "string"
    ? request.content
    : input.content;
}

/** Reuses durable prompt response seals and the existing manual delegation aggregate. */
export async function resolveConfirmedDelegation(
  host: ConfirmedDelegationHost,
  input: ChatTurnAgentRunnerInput,
): Promise<ConfirmedDelegationResult | undefined> {
  const storage = host.storage;
  if (
    input.subagentPolicy !== "ask_when_useful" ||
    input.parentDelegationStepId ||
    input.normalizationProfile === "prompt_pack_harness"
  )
    return;
  const trace = await storage.chatTurnTraces.get(input.turnId);
  if (!trace.durable?.runId) return;
  const runId = trace.durable.runId;
  const run = await storage.durableRuns.getRun(runId);
  if (!input.capabilityProfile && !isOperatorTurn(run, input)) return;
  const content = readAdmittedContent(run, input);
  const control = await readChatTurnControl(storage, input.sessionId, input.turnId);
  let proposal = control.delegationProposal;
  if (proposal?.declined) return;
  const expectedHash = bindingHash(input, content);
  if (!proposal) {
    const { agentProfiles } = storage;
    const { roles, archivedRoles } = await splitArchivedRoles(agentProfiles, suggestActiveTurnDelegationRoles(content));
    if (!roles.length) return;
    const agents = await resolveDelegatedAgents(agentProfiles, roles);
    const workerModels = await host.describeWorkerModels(input, agents);
    const proposed: ConfirmedDelegationProposal = {
      promptId: randomUUID(),
      bindingHash: expectedHash,
      specialistHash: specialistPlanHash(agents),
      objective: content,
      roles,
      ...(archivedRoles.length ? { archivedRoles } : {}),
      ...(workerModels.length ? { workerModels } : {}),
    };
    const state = await updateChatTurnControl(storage, input.sessionId, input.turnId, (current) => ({
      ...current,
      delegationProposal: current.delegationProposal ?? proposed,
    }));
    proposal = state.delegationProposal!;
  }
  if (proposal.bindingHash !== expectedHash)
    throw new ConflictError({ message: "The delegation proposal no longer matches its admitted turn." });
  await assertChatTurnToolUseOpen(storage, input.sessionId, input.turnId);
  const answers = Array.isArray(run.payload.userInputResponses) ? run.payload.userInputResponses : [];
  const answer = answers.find((value) => value && typeof value === "object" && value.promptId === proposal!.promptId);
  if (!answer)
    return {
      prompt: {
        promptId: proposal.promptId,
        turnId: input.turnId,
        kind: "single_select",
        required: true,
        dismissible: false,
        title: "Delegate this task?",
        question: `Use ${proposal.roles.join(", ")} for this task?${describeArchivedRoles(proposal.archivedRoles)}${proposal.workerModels?.length ? ` Own models: ${proposal.workerModels.join(", ")}.` : ""}\n\n${proposal.objective.slice(0, 4000)}`,
        options: [
          {
            optionId: "run_plan",
            label: "Run this plan",
            description: "Start the listed specialists with the current permissions.",
          },
          {
            optionId: "answer_directly",
            label: "Answer directly",
            description: "Continue this turn without subagents.",
          },
        ],
      },
    };
  if (answer.response?.kind !== "single_select" || !["run_plan", "answer_directly"].includes(answer.response.optionId))
    throw new ConflictError({ message: "The delegation confirmation is invalid." });
  if (answer.response.optionId === "answer_directly") {
    await updateChatTurnControl(storage, input.sessionId, input.turnId, (current) => ({
      ...current,
      delegationProposal: { ...proposal!, declined: true },
    }));
    return;
  }
  const frozenProposal = proposal;
  const result = await host.runDelegation(
    input.sessionId,
    {
      objective: proposal.objective,
      roles: proposal.roles,
      mode: "sequential",
      providerId: input.providerId,
      model: input.model,
      steps: proposal.roles.map((role, index) => ({
        stepId: `confirmed-${index + 1}`,
        index,
        role,
        objective: proposal!.objective,
        label: role,
        parallelizable: false,
      })),
      operatorId: input.operatorId,
      authActorId: input.authActorId,
      authActorSource: input.authActorSource,
      permissionProfileId: input.permissionProfileId,
      localOperatorOverrideId: input.localOperatorOverrideId,
      policyRunId: runId,
      policyTaskId: input.policyTaskId,
      fullWebAccess: input.fullWebAccess,
    },
    {
      ...(input.capabilityProfile ? { admittedProfile: input.capabilityProfile } : {}),
      abortSignal: input.signal,
      workflowTemplate: CONFIRMED_DELEGATION_WORKFLOW,
      executionPlanId: proposal.promptId,
      stableRunKey: proposal.promptId,
      expectedSpecialistHash: proposal.specialistHash,
      expectedWorkerModels: proposal.workerModels ?? [],
      requireChildWatchers: true,
      agentCeiling: turnAgentCeiling(input.policyContext, input) ?? null,
      preDispatchGuard: async () => {
        await host.assertDelegationExecutionAllowed?.(input);
        await assertChatTurnToolUseOpen(storage, input.sessionId, input.turnId);
        const latest = await readChatTurnControl(storage, input.sessionId, input.turnId);
        if (latest.delegationProposal?.bindingHash !== frozenProposal.bindingHash || latest.delegationProposal.declined)
          throw new ConflictError({ message: "Delegation confirmation is no longer current." });
      },
    },
  );
  return {
    result,
    proposalId: proposal.promptId,
    waiting: result.steps.some((step) => step.status === "pending" || step.status === "running"),
  };
}

/** Resolve the parent's verified immutable profile using server-owned lineage. */
export async function readConfirmedDelegationParentProfile(storage: Storage, stepId?: string) {
  if (!stepId) return undefined;
  const step = await storage.chatDelegationSteps.get(stepId);
  const delegation = await storage.chatDelegationRuns.get(step.runId);
  if (delegation.workflowTemplate !== CONFIRMED_DELEGATION_WORKFLOW) return undefined;
  if (!delegation.parentRunId) throw new ConflictError({ message: "Confirmed delegation has no parent authority." });
  const profile = await storage.chatTurnCapabilityProfiles.findByRun(delegation.parentRunId);
  if (!profile || profile.identity.sessionId !== delegation.sessionId)
    throw new ConflictError({ message: "Confirmed delegation has no admitted capability profile." });
  const control = await readChatTurnControl(storage, profile.identity.sessionId, profile.identity.turnId);
  if (
    control.toolClosure ||
    !control.delegationProposal ||
    control.delegationProposal.promptId !== delegation.executionPlanId ||
    control.delegationProposal.declined
  )
    throw new ConflictError({ message: "Confirmed delegation authority is no longer current." });
  return profile;
}

/** A child can finish after its parent parked or its original observer exited. */
export async function reconcileConfirmedDelegationChild(
  host: {
    storage: Storage;
    materialize: import("./chat-delegation-service.js").ChatDelegationService["materializeTerminalDurableChild"];
    reconcileWaiting(runId: string): Promise<boolean>;
    wake(
      runId: string,
      event: { eventKey: string; correlationId: string; payload: Record<string, unknown> },
    ): Promise<unknown>;
  },
  input: {
    durableRunId: string;
    childSessionId: string;
    childTurnId: string;
    parentDelegationStepId: string;
    trace: import("@goatcitadel/contracts").ChatTurnTraceRecord;
    output?: string;
  },
): Promise<void> {
  if (!["completed", "failed", "partial", "cancelled"].includes(input.trace.status)) return;
  const storage = host.storage;
  const step = await storage.chatDelegationSteps.get(input.parentDelegationStepId);
  const delegation = await storage.chatDelegationRuns.get(step.runId);
  if (delegation.workflowTemplate !== CONFIRMED_DELEGATION_WORKFLOW || !delegation.parentRunId) return;
  const parent = await storage.durableRuns.getRun(delegation.parentRunId);
  if (typeof parent.payload.turnId !== "string" || parent.payload.sessionId !== delegation.sessionId) return;
  const control = await readChatTurnControl(storage, delegation.sessionId, parent.payload.turnId);
  if (control.delegationProposal?.promptId !== delegation.executionPlanId)
    throw new ConflictError({ message: "Delegation completion has a mismatched proposal." });
  const settled = await host.materialize({ ...input, delegationRunId: delegation.runId, stepId: step.stepId });
  if (settled.outcome === "rejected" || ["completed", "failed", "cancelled", "dead_lettered"].includes(parent.status))
    return;
  if (parent.status !== "waiting") return;
  await wakeWaitingParent(host, parent.runId, delegation.runId, { childTurnId: input.childTurnId });
}

/** Without a wake, the next owner tick retries the same stored plan. */
async function wakeWaitingParent(
  host: Parameters<typeof reconcileConfirmedDelegationChild>[0],
  parentRunId: string,
  delegationRunId: string,
  cause: { childTurnId: string } | { recovered: true },
): Promise<void> {
  if (!(await host.reconcileWaiting(parentRunId))) return;
  await host.wake(parentRunId, {
    eventKey: CONFIRMED_DELEGATION_WAKE_EVENT,
    correlationId: delegationRunId,
    payload: { delegationRunId, ...cause },
  });
}

/** Catch up missed child completions after a park/commit race or process exit. */
export async function reconcileWaitingConfirmedDelegations(
  host: Parameters<typeof reconcileConfirmedDelegationChild>[0],
): Promise<void> {
  const storage = host.storage;
  const failures: unknown[] = [];
  for (const runId of await storage.durableRuns.listRunIdsByStatus("waiting")) {
    try {
      const parent = await storage.durableRuns.getRun(runId);
      const wait = parent.metadata?.waitForEvent as { eventKey?: string; correlationId?: string } | undefined;
      if (wait?.eventKey !== CONFIRMED_DELEGATION_WAKE_EVENT || !wait.correlationId) continue;
      const delegation = await storage.chatDelegationRuns.get(wait.correlationId);
      if (
        delegation.parentRunId !== runId ||
        delegation.workflowTemplate !== CONFIRMED_DELEGATION_WORKFLOW ||
        typeof parent.payload.turnId !== "string" ||
        parent.payload.sessionId !== delegation.sessionId
      )
        throw new ConflictError({ message: "Waiting delegation has a mismatched durable owner." });
      const control = await readChatTurnControl(storage, delegation.sessionId, parent.payload.turnId);
      if (control.delegationProposal?.promptId !== delegation.executionPlanId)
        throw new ConflictError({ message: "Waiting delegation has a mismatched plan." });
      for (const step of await storage.chatDelegationSteps.listByRun(delegation.runId)) {
        if (step.status !== "running" || !step.durableRunId || !step.childTurnId || !step.childSessionId) continue;
        const trace = await storage.chatTurnTraces.get(step.childTurnId);
        if (!["completed", "failed", "partial", "cancelled"].includes(trace.status)) continue;
        const message = trace.assistantMessageId ? await storage.chatMessages.get(trace.assistantMessageId) : undefined;
        await host.materialize({
          delegationRunId: delegation.runId,
          stepId: step.stepId,
          durableRunId: step.durableRunId,
          childSessionId: step.childSessionId,
          childTurnId: step.childTurnId,
          trace,
          output: message?.content,
        });
      }
      const steps = await storage.chatDelegationSteps.listByRun(delegation.runId);
      if (!control.toolClosure && steps.some((step) => step.status === "running")) continue;
      await wakeWaitingParent(host, runId, delegation.runId, { recovered: true });
    } catch (error) {
      // A corrupt or temporarily unavailable owner must not starve independent
      // waiting turns. Report failures after the remaining owners reconcile.
      failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(failures, "Confirmed delegation recovery could not reconcile every waiting turn.");
}
