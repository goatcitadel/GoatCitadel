import type { ToolPolicyActorContext } from "@goatcitadel/contracts";
import {
  canonicalJsonString,
  ConflictError,
  readChatTurnFeatureReferences,
  WORKFLOW_SKILL_CAPTURE_MARKER,
  type AgentReference,
  type ChatTurnFeatureReferences,
  type CapabilityCatalogEntry,
  type SkillActivationDecision,
  type SkillLifecycleRecord,
  type ChatProviderFallbackPreference,
} from "@goatcitadel/contracts";
import { createHash } from "node:crypto";
import type { AgentTestTurnSetup, AsyncStorage } from "@goatcitadel/storage";
import type { ActiveTurnAdmission } from "./chat-turn-types.js";
import type { ChatTurnPrepHost } from "./chat-turn-prep-service.js";
import { activateSkillsForRequest, skillInstructionBudgetTokens } from "./chat-skill-activation.js";
import {
  renderGovernedSkillInstructions,
  SkillInstructionBudgetExceededError,
} from "./governed-skill-instruction-service.js";
import { keepSkillsWithinBudget } from "./skill-instruction-budget-fit.js";
import { agentTestCeiling } from "./agent-test-levels.js";
import { turnAgentCeiling } from "./agent-access-runtime.js";
import { currentChatAgentCeiling, readWorkerAccess, resolveChatAgent } from "./agent-runtime-resolver.js";
import { NOT_IN_AGENT_LIST_REASON, type AgentSkillChoice } from "./chat-skill-selection-runtime.js";
import { assertScheduledOccurrenceCurrent } from "./scheduled-chat-authority.js";
import { assertHeartbeatOccurrenceCurrent } from "./heartbeat-chat-authority.js";
import {
  buildFanoutAdmissionReference,
  buildFanoutChildAdmissionReference,
  CHAT_DURABLE_FANOUT_WORKFLOW_TEMPLATE,
} from "./chat-fanout-admission-reference.js";

type FeatureBinding = { references: ChatTurnFeatureReferences; referenceSha256: string };
/** Admitted evidence that does not depend on the provider route. */
const ROUTE_INDEPENDENT_REFERENCE_KEYS: ReadonlySet<string> = new Set([
  "version",
  "agent",
  "agentTest",
  "agentCeiling",
  "skippedSkills",
  "workPassport",
  "workspaceSnapshot",
]);
export interface ChatFeatureAdmissionHost {
  storage: Pick<
    AsyncStorage,
    | "agentProfiles"
    | "agentTests"
    | "chatSessionPrefs"
    | "sessionMutationAdmissions"
    | "durableRuns"
    | "cronRuns"
    | "cronJobs"
    | "permissionProfiles"
    | "chatProjects"
    | "chatSessionProjects"
    | "chatDelegationRuns"
    | "chatDelegationSteps"
    | "chatFanoutInvocations"
    | "heartbeatOccurrences"
  >;
  contextDocs?(workspaceId: string): import("./governed-skill-instruction-service.js").SkillContextDocReader;
  listToolNames(): string[];
  assertTurnAdmissionWrite(admission: ActiveTurnAdmission): Promise<void>;
  isFeatureEnabled(flag: string): Promise<boolean>;
  getSkillSelectionMode(): Promise<"legacy" | "shadow" | "ranked">;
  resolveSkills(
    content: string,
    workspaceId: string,
    sessionId: string,
    agent: AgentSkillChoice,
  ): Promise<SkillActivationDecision>;
  listCallable(workspaceId: string): Promise<CapabilityCatalogEntry[]>;
  listLifecycle(): Promise<SkillLifecycleRecord[]>;
  listLoadedSkills(workspaceId: string): Promise<Array<{ skillId: string; dir: string }>>;
  getModelContextWindow(providerId: string, model: string): number | undefined;
  routeFingerprint(
    primary: { providerId: string; model: string },
    fallback?: ChatProviderFallbackPreference | readonly ChatProviderFallbackPreference[],
    fallbackPreferenceSha256?: string,
  ): string | undefined;
  resolveRequesterConnections?(input: {
    admission: ActiveTurnAdmission;
    content: string;
  }): Promise<import("@goatcitadel/contracts").McpRequesterAdmissionConnection[]>;
  resolveStaticMcpConnections?(input: {
    admission: ActiveTurnAdmission;
    content: string;
  }): Promise<import("@goatcitadel/contracts").McpStaticAdmissionConnection[]>;
  resolveMeshCapabilities?(input: {
    admission: ActiveTurnAdmission;
    content: string;
  }): Promise<import("@goatcitadel/contracts").ChatSelectedMeshCapabilities | undefined>;
  /** Server-owned, path-bridge-verified workspace/Git receipt for exactly one turn. */
  captureWorkspaceSnapshot?(input: {
    sessionId: string;
    turnId: string;
    workspaceId: string;
    request: import("@goatcitadel/contracts").ChatWorkspaceSnapshotRequest;
  }): Promise<import("@goatcitadel/contracts").ChatWorkspaceSnapshotRecord>;
  /** Local deterministic Work Passport classification; advisory evidence only. */
  classifyWorkPassport?(
    workspaceId: string,
    content: string,
  ): Promise<import("@goatcitadel/contracts").WorkPassportRecord>;
  resolveRemotePlacement?(input: {
    admission: ActiveTurnAdmission;
    content: string;
    route: NonNullable<Parameters<NonNullable<ChatTurnPrepHost["resolveChatFeatureAdmission"]>>[0]["route"]>;
    references: ChatTurnFeatureReferences;
  }): Promise<import("@goatcitadel/contracts").ChatRemotePlacement | undefined>;
}

/** Raised before a scheduled occurrence creates a durable Chat child. */
export class ScheduledChatProviderRouteError extends ConflictError {
  constructor() {
    super({
      message:
        "Scheduled Chat could not verify its provider and model. Check the provider settings before scheduling again.",
    });
  }
}

async function resolveSkillReceipts(
  host: ChatFeatureAdmissionHost,
  workspaceId: string,
  content: string,
  decision: SkillActivationDecision,
) {
  const selectedIds = new Set(
    decision.selected
      .filter((skill) => skill.state !== "disabled" && !skill.requiresConfirmation)
      .map((skill) => skill.skillId),
  );
  // A turn with no activatable skills still admits its other feature references.
  if (!selectedIds.size) return { trustedSkills: [], activatedSkills: [] };
  const [catalog, lifecycleRows] = await Promise.all([host.listCallable(workspaceId), host.listLifecycle()]);
  return activateSkillsForRequest({
    content,
    contextDocs: host.contextDocs?.(workspaceId),
    decision,
    callable: catalog.filter((entry) => entry.skillId && selectedIds.has(entry.skillId)),
    lifecycleRows,
  });
}

/** The chat's agent, or for a worker the agent of its step, plus the limits the request arrived with. */
async function readAgentSkillChoice(
  host: ChatFeatureAdmissionHost,
  admission: ActiveTurnAdmission,
  references: ChatTurnFeatureReferences,
): Promise<AgentSkillChoice> {
  const request = admission.admittedRequest as typeof admission.admittedRequest & {
    policyContext?: ToolPolicyActorContext;
  };
  const workerAgent = request.parentDelegationStepId
    ? await host.storage.chatDelegationSteps.findAgent(request.parentDelegationStepId)
    : undefined;
  return {
    ceiling: turnAgentCeiling(request.policyContext, { featureAdmission: { references } }),
    alwaysSkills:
      references.agent?.alwaysSkills ?? (await readWorkerAccess(host.storage.agentProfiles, workerAgent)).alwaysSkills,
  };
}

function listSkippedSkills(
  decision: SkillActivationDecision,
  agent: AgentSkillChoice,
  references: ChatTurnFeatureReferences,
): NonNullable<ChatTurnFeatureReferences["skippedSkills"]> {
  const loaded = new Set(references.selectedSkills?.activatedSkills.map((skill) => skill.skillId));
  return [
    ...decision.blocked
      .filter((entry) => entry.reason === NOT_IN_AGENT_LIST_REASON)
      .map(({ skill }) => ({ skill: skill.slice(0, 200), reason: "not_in_agent_list" as const })),
    ...(agent.alwaysSkills ?? [])
      .filter((skillId) => !loaded.has(skillId))
      .map((skill) => ({ skill: skill.slice(0, 200), reason: "not_loaded" as const })),
  ].slice(0, 64);
}

/** Tells an agent that has its own notes what they are for. Its tool list can still leave the tools out. */
export function renderOwnNotes({ agent, agentTest }: ChatTurnFeatureReferences): string | undefined {
  return agent?.limits?.memory === "own" && !agentTest
    ? "You have your own notes. Only you can read them, and you don't use GoatCitadel's shared memory. If you have memory.search, look there when earlier work may matter. If you have memory.write, save a note there when the user asks you to remember something."
    : undefined;
}

/** Tells the model what it went without, so it can say so instead of pretending. */
export function renderSkippedSkills(references: ChatTurnFeatureReferences): string | undefined {
  if (!references.skippedSkills?.length) return undefined;
  const named = (reason: string) =>
    references.skippedSkills!.filter((entry) => entry.reason === reason).map((entry) => JSON.stringify(entry.skill));
  const notAllowed = named("not_in_agent_list");
  const notLoaded = named("not_loaded");
  return [
    ...(notAllowed.length
      ? [
          `The user asked for these skills, but this agent's skill list leaves them out: ${notAllowed.join(", ")}. Say so briefly, then continue without them.`,
        ]
      : []),
    ...(notLoaded.length
      ? [
          `This agent's settings load these skills for every message, but they are not loaded now: ${notLoaded.join(", ")}. They may be off, waiting for approval, or too long. Mention it only if it affects the answer.`,
        ]
      : []),
  ].join("\n");
}

/** A test chat runs the agent its test froze, under the limits of the test's level, and only while the test runs. */
function bindAgentTest(
  test: AgentTestTurnSetup,
): Pick<ChatTurnFeatureReferences, "agent" | "agentTest" | "agentCeiling"> {
  if (!test.active) throw new ConflictError({ message: "This test has ended. Run a new one." });
  const { runId, resultId, level, agent, candidate } = test;
  const saved = agent && candidate.kind !== "draft";
  const { agentId, roleId, revision, sha256 } = agent ?? {};
  return {
    ...(agent ? { agent } : {}),
    agentTest: {
      runId,
      resultId,
      level,
      ...(saved ? { agent: { agentId, roleId, revision, sha256 } as AgentReference } : {}),
    },
    agentCeiling: agentTestCeiling(level),
  };
}

export async function resolveChatFeatureAdmission(
  host: ChatFeatureAdmissionHost,
  input: Parameters<NonNullable<ChatTurnPrepHost["resolveChatFeatureAdmission"]>>[0],
): Promise<FeatureBinding | undefined> {
  const { storage } = host;
  await host.assertTurnAdmissionWrite(input.admission);
  // One reader for every restoration switch consulted during admission.
  const isEnabled = (flag: string) => host.isFeatureEnabled(flag);
  const existing = await storage.sessionMutationAdmissions.findFeatureReferences(input.admission.identity);
  const scheduledOccurrence = existing?.references.scheduledOccurrence ?? input.scheduledOccurrence;
  if (scheduledOccurrence) {
    await assertScheduledOccurrenceCurrent(host, { reference: scheduledOccurrence, admission: input.admission });
  }
  if (
    input.scheduledOccurrence &&
    existing &&
    JSON.stringify(input.scheduledOccurrence) !== JSON.stringify(existing.references.scheduledOccurrence)
  ) {
    throw new ConflictError({
      message: "Scheduled occurrence differs from the immutable admitted feature references.",
    });
  }
  const heartbeatOccurrence = existing?.references.heartbeatOccurrence ?? input.heartbeatOccurrence;
  if (heartbeatOccurrence)
    await assertHeartbeatOccurrenceCurrent(host, { reference: heartbeatOccurrence, admission: input.admission });
  if (
    input.heartbeatOccurrence &&
    existing &&
    canonicalJsonString(input.heartbeatOccurrence) !== canonicalJsonString(existing.references.heartbeatOccurrence)
  )
    throw new ConflictError({
      message: "Heartbeat occurrence differs from the immutable admitted feature references.",
    });
  if (input.admission.durableClaim || input.expectedReferenceSha256 !== undefined) {
    if (existing?.referenceSha256 !== input.expectedReferenceSha256) {
      throw new ConflictError({ message: "Durable Chat feature references differ from the admitted hash." });
    }
    // Upgrading never activates features in previously admitted work.
    return existing;
  }
  if (existing) return existing;
  const references: ChatTurnFeatureReferences = { version: "chat.turn.feature-references.v1" };
  const test = await storage.agentTests.findTurnSetup(input.admission.identity.sessionId);
  if (test) Object.assign(references, bindAgentTest(test));
  else if (input.agentId) references.agent = await resolveChatAgent(storage.agentProfiles, input.agentId);
  if (input.admission.admittedRequest.parentDelegationStepId && input.admission.admittedRequest.policyRunId) {
    const delegation = await storage.chatDelegationRuns.get(input.admission.admittedRequest.policyRunId);
    if (delegation.workflowTemplate === CHAT_DURABLE_FANOUT_WORKFLOW_TEMPLATE && delegation.executionPlanId) {
      references.childWork = buildFanoutChildAdmissionReference(
        input.admission,
        await storage.chatFanoutInvocations.get(delegation.executionPlanId),
        input.admission.admittedRequest.parentDelegationStepId,
      );
    }
  }
  if (input.scheduledOccurrence) references.scheduledOccurrence = input.scheduledOccurrence;
  if (input.heartbeatOccurrence) {
    references.heartbeatOccurrence = input.heartbeatOccurrence;
    const agentCeiling = await currentChatAgentCeiling(storage, input.admission.identity.sessionId);
    if (agentCeiling) references.agentCeiling = agentCeiling;
  }
  const route = input.route;
  if (
    route?.effectiveProviderId &&
    route.effectiveModel &&
    (input.explicitContextRequested ||
      ((route.providerFallback || route.providerFallbacks?.length) &&
        (await isEnabled("chatProviderFallbackV1Enabled"))))
  ) {
    const primary = { providerId: route.effectiveProviderId, model: route.effectiveModel };
    const enabled = await isEnabled("chatProviderFallbackV1Enabled");
    // A preview can include a listed model without a verifiable context window.
    // Bind only verifiable routes while retaining the hash of the entire saved list.
    const candidates = enabled ? route.providerFallbacks : undefined;
    const verified = candidates?.filter((target) => host.routeFingerprint(target));
    const fallbacks = verified?.length ? verified : undefined;
    const fallback = enabled && !candidates ? route.providerFallback : undefined;
    const fallbackPreferenceSha256 = fallbacks ? route.fallbackPreferenceSha256 : undefined;
    const fingerprint = host.routeFingerprint(primary, fallbacks ?? fallback, fallbackPreferenceSha256);
    if (fingerprint) {
      references.providerRoute = {
        primary,
        ...(fallback ? { fallback } : {}),
        ...(fallbacks ? { fallbacks, fallbackPreferenceSha256 } : {}),
        fingerprint,
      };
    } else if (input.explicitContextRequested)
      throw new ConflictError({ message: "Explicit context requires a verifiable provider route." });
  }
  if (
    input.subagentPolicy === "auto_when_useful" &&
    !input.explicitContextRequested &&
    !input.scheduledOccurrence &&
    !input.heartbeatOccurrence &&
    (await isEnabled("chatAutomaticFanoutV1Enabled"))
  ) {
    const binding = await storage.chatSessionProjects.get(input.admission.identity.sessionId);
    const project = binding?.projectId ? await storage.chatProjects.find(binding.projectId) : undefined;
    if (!project)
      throw new ConflictError({ message: "Automatic fanout requires an active project-bound Chat session." });
    references.childWork = buildFanoutAdmissionReference(input.admission, project);
  }
  // Drafting has no tool execution. Skill mentions in the quoted workflow are evidence of past work.
  if (!input.content.startsWith(WORKFLOW_SKILL_CAPTURE_MARKER) && (await isEnabled("chatSkillInstructionsV1Enabled"))) {
    const workspaceId = input.admission.identity.workspaceId;
    const agent = await readAgentSkillChoice(host, input.admission, references);
    const decision = await host.resolveSkills(input.content, workspaceId, input.admission.identity.sessionId, agent);
    const { trustedSkills, activatedSkills } = await resolveSkillReceipts(host, workspaceId, input.content, decision);
    if (activatedSkills.length > 0) {
      const contextWindow =
        route?.effectiveProviderId && route.effectiveModel
          ? host.getModelContextWindow(route.effectiveProviderId, route.effectiveModel)
          : undefined;
      const selectionMode = await host.getSkillSelectionMode();
      const selectSkills = (skills: readonly { skillId: string }[]) => {
        const ids = new Set(skills.map((skill) => skill.skillId));
        const activated = activatedSkills.filter((skill) => ids.has(skill.skillId));
        return readChatTurnFeatureReferences({
          version: references.version,
          selectedSkills: {
            selectionMode,
            trustedSkills: trustedSkills.filter((skill) => ids.has(skill.skillId)),
            activatedSkills: activated,
            instructionBudgetTokens: skillInstructionBudgetTokens(activated, contextWindow),
          },
        }).selectedSkills;
      };
      // Validate the exact rendered bytes and budget before making the immutable binding.
      const fits = async (skills: readonly { skillId: string }[]) =>
        skills.length === 0 ||
        fitsSkillInstructionBudget(host, { ...references, selectedSkills: selectSkills(skills) }, workspaceId);
      const kept = await keepSkillsWithinBudget(
        activatedSkills.map((skill) => {
          const source = decision.selected.find((entry) => entry.skillId === skill.skillId);
          return { ...skill, name: source?.name ?? skill.skillId, requires: source?.requires ?? [] };
        }),
        fits,
      );
      if (kept.length > 0) {
        const selectedSkills = selectSkills(kept);
        // Skills the operator named are never left out, so this reports the ones that are too large together.
        await renderAdmittedSkillInstructions(host, { ...references, selectedSkills }, workspaceId);
        references.selectedSkills = selectedSkills;
      }
    }
    const skipped = listSkippedSkills(decision, agent, references);
    if (skipped.length) references.skippedSkills = skipped;
  }
  const snapshotRequest = input.admission.admittedRequest.workspaceSnapshot;
  if (snapshotRequest && (await isEnabled("chatWorkspaceSnapshotV1Enabled"))) {
    if (!host.captureWorkspaceSnapshot)
      throw new ConflictError({ message: "Workspace snapshot capture is unavailable in this runtime." });
    const { workspaceId, sessionId, turnId } = input.admission.identity;
    const snapshot = await host.captureWorkspaceSnapshot({ sessionId, turnId, workspaceId, request: snapshotRequest });
    if (snapshot.workspaceId !== workspaceId || snapshot.requestId !== snapshotRequest.requestId)
      throw new ConflictError({ message: "The workspace snapshot does not match the admitted turn." });
    references.workspaceSnapshot = snapshot;
  }
  if (input.admission.admittedRequest.modelCouncil?.enabled && (await isEnabled("chatModelCouncilV1Enabled"))) {
    references.modelCouncil = { version: "chat.model-council.admission.v1" };
  }
  if ((await isEnabled("chatWorkPassportV1Enabled")) && host.classifyWorkPassport) {
    references.workPassport = await host.classifyWorkPassport(input.admission.identity.workspaceId, input.content);
  }
  if ((await isEnabled("chatRequesterMcpV1Enabled")) && host.resolveRequesterConnections) {
    const connections = await host.resolveRequesterConnections({ admission: input.admission, content: input.content });
    if (connections.length) references.requesterConnections = connections;
  }
  if ((await isEnabled("chatStaticMcpV1Enabled")) && host.resolveStaticMcpConnections) {
    const connections = await host.resolveStaticMcpConnections({ admission: input.admission, content: input.content });
    if (connections.length) references.selectedStaticMcp = connections;
  }
  if ((await isEnabled("chatMeshCapabilitiesV1Enabled")) && host.resolveMeshCapabilities) {
    const mesh = await host.resolveMeshCapabilities({ admission: input.admission, content: input.content });
    if (mesh) references.selectedMeshCapabilities = mesh;
  }
  if (
    route?.effectiveProviderId &&
    route.effectiveModel &&
    (await isEnabled("chatRemotePlacementV1Enabled")) &&
    host.resolveRemotePlacement
  ) {
    const placement = await host.resolveRemotePlacement({
      admission: input.admission,
      content: input.content,
      route,
      references,
    });
    if (placement) references.remotePlacement = placement;
  }
  if (
    !references.providerRoute &&
    !references.selectedSkills &&
    !references.skippedSkills &&
    !references.scheduledOccurrence &&
    !references.heartbeatOccurrence &&
    !references.childWork &&
    !references.requesterConnections &&
    !references.selectedStaticMcp &&
    !references.selectedMeshCapabilities &&
    !references.remotePlacement &&
    !references.workspaceSnapshot &&
    !references.modelCouncil &&
    !references.workPassport &&
    !references.agent &&
    !references.agentTest
  )
    return undefined;
  // Every new restored-feature admission pins its route. Selected skill budgets,
  // requester schemas and scheduled scope must not silently move providers on replay.
  // Route-independent evidence alone pins the route only when one resolves.
  const routeIndependentOnly = Object.keys(references).every((key) => ROUTE_INDEPENDENT_REFERENCE_KEYS.has(key));
  if (!references.providerRoute) {
    const primary =
      route?.effectiveProviderId && route.effectiveModel
        ? { providerId: route.effectiveProviderId, model: route.effectiveModel }
        : undefined;
    const fingerprint = primary ? host.routeFingerprint(primary) : undefined;
    if (primary && fingerprint) references.providerRoute = { primary, fingerprint };
    else if (input.scheduledOccurrence) throw new ScheduledChatProviderRouteError();
    else if (!routeIndependentOnly)
      throw new ConflictError({
        message: primary
          ? `GoatCitadel doesn't know the context size of ${primary.model}. Add it to config/llm-model-metadata.json and restart, or choose another model.`
          : "Chat feature admission requires an explicit provider route.",
      });
  }
  await host.assertTurnAdmissionWrite(input.admission);
  if (input.deferBinding) {
    const validated = readChatTurnFeatureReferences(references);
    return {
      references: validated,
      referenceSha256: createHash("sha256").update(canonicalJsonString(validated)).digest("hex"),
    };
  }
  return await storage.sessionMutationAdmissions.bindFeatureReferences({
    ...input.admission.identity,
    ...(input.admission.requestClaim ? { requestRuntimeClaim: input.admission.requestClaim } : {}),
    ...(input.admission.durableClaim ? { durableClaim: input.admission.durableClaim } : {}),
    references: readChatTurnFeatureReferences(references),
  });
}

/**
 * Automatic skill matches are optional context: when they do not fit the
 * model's instruction budget the turn continues without them. A skill the
 * operator named explicitly still fails the turn with the actionable budget
 * error, because silently dropping an explicit request would hide it.
 */
async function fitsSkillInstructionBudget(
  host: ChatFeatureAdmissionHost,
  references: ChatTurnFeatureReferences,
  workspaceId: string,
): Promise<boolean> {
  try {
    await renderAdmittedSkillInstructions(host, references, workspaceId);
    return true;
  } catch (error) {
    if (!(error instanceof SkillInstructionBudgetExceededError)) throw error;
    return false;
  }
}

export async function renderAdmittedSkillInstructions(
  host: ChatFeatureAdmissionHost,
  references: ChatTurnFeatureReferences,
  workspaceId: string,
): Promise<string | undefined> {
  const selected = references.selectedSkills;
  if (!selected) return undefined;
  if (!(await host.isFeatureEnabled("chatSkillInstructionsV1Enabled"))) {
    throw new ConflictError({
      message: "Admitted Chat skill instructions were disabled. Start a fresh turn after review.",
    });
  }
  const [catalog, lifecycleRows, loadedSkills] = await Promise.all([
    host.listCallable(workspaceId),
    host.listLifecycle(),
    host.listLoadedSkills(workspaceId),
  ]);
  const callableIds = new Set(
    catalog.filter((entry) => entry.kind === "skill" && entry.callable).map((entry) => entry.skillId),
  );
  if (selected.activatedSkills.some((receipt) => !callableIds.has(receipt.skillId))) {
    throw new ConflictError({ message: "An admitted skill is no longer callable in this workspace." });
  }
  return renderGovernedSkillInstructions({
    receipts: selected.activatedSkills,
    trustedSkills: selected.trustedSkills,
    loadedSkills,
    lifecycleRows,
    maxTokens: selected.instructionBudgetTokens,
    contextDocs: host.contextDocs?.(workspaceId),
  });
}

/** The skills a turn loaded, and the ones it went without. */
export async function renderTurnSkillInstructions(
  ...args: Parameters<typeof renderAdmittedSkillInstructions>
): Promise<string | undefined> {
  const loaded = await renderAdmittedSkillInstructions(...args);
  return [loaded, renderSkippedSkills(args[1]), renderOwnNotes(args[1])].filter(Boolean).join("\n\n") || undefined;
}
