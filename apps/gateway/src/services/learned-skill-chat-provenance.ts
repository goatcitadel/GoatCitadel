import { turnMaySaveMemory } from "@goatcitadel/contracts";
import type {
  ChatMessageRecord,
  ChatToolRunRecord,
  ChatTurnTraceRecord,
  LearnedSkillAssessment,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";

export type LearnedSkillChatStorage = Pick<
  AsyncStorage,
  | "sessions"
  | "chatSessionMeta"
  | "chatTurnTraces"
  | "chatMessages"
  | "chatToolRuns"
  | "contextManifests"
  | "durableRuns"
  | "chatThreadKnowledgeAttachments"
  | "externalSessionAttachments"
>;

export type LearnedSkillChatProvenance = Pick<
  LearnedSkillAssessment,
  "privateOperatorChat" | "unattendedSource" | "outsideContent"
>;

/** A longer chat is reported as having outside content: nothing here proves the turns that were not read. */
export const LEARNED_SKILL_MAX_CHAT_TURNS = 200;
const MAX_CHAT_MESSAGES = 1_000;
const MAX_TOOL_RUNS_PER_TURN = 100;

/**
 * Tools whose results carry nothing from outside the conversation. It is an allowlist because stored web and browser
 * results have no trust label to look for; any tool not named here, including one that reads a file, counts as outside.
 */
const NO_OUTSIDE_CONTENT_TOOLS: ReadonlySet<string> = new Set([
  "time.now",
  "session.status",
  "fs.write",
  "artifacts.create",
  "documents.create",
  "presentations.create",
  "project.files.save",
  "obsidian.append",
  // The tool catalog, which every turn is offered anyway.
  "capabilities.search",
  "capabilities.describe",
]);

/** Models that look things up on the web by themselves. No tool run records it. */
const SEARCHES_BY_ITSELF = /perplexity|sonar|search|online|compound/iu;

/** Built in, or reviewed in this workspace. An installed skill is someone else's text. */
const OWN_SKILL_ID = /^(?:bundled:|extra:reviewed-[0-9a-f]{12}$)/u;

const UNSAFE: LearnedSkillChatProvenance = { privateOperatorChat: false, unattendedSource: true, outsideContent: true };

/** The conversation behind one turn, newest first. A turn that was retried or edited away is not in it. */
export async function listLearnedSkillChatTurns(
  storage: LearnedSkillChatStorage,
  input: { sessionId: string; turnId: string },
): Promise<ChatTurnTraceRecord[]> {
  return await storage.chatTurnTraces.listLineageFrom(input.sessionId, input.turnId, LEARNED_SKILL_MAX_CHAT_TURNS);
}

/**
 * What reached a chat up to one turn, read from stored records. The whole conversation behind that turn counts, not
 * only the turn itself: an earlier web page can shape a later answer. A fact that can't be read is the unsafe value.
 */
export async function readLearnedSkillChatProvenance(
  storage: LearnedSkillChatStorage,
  input: { workspaceId: string; sessionId: string; turnId: string },
): Promise<LearnedSkillChatProvenance> {
  const { sessionId, turnId, workspaceId } = input;
  const lineage = await listLearnedSkillChatTurns(storage, { sessionId, turnId });
  const source = lineage[0];
  if (source?.turnId !== turnId) return UNSAFE;

  const [session, meta, messages] = await Promise.all([
    storage.sessions.listBySessionIds([sessionId]),
    storage.chatSessionMeta.get(sessionId),
    readMessagesUpTo(storage, sessionId, source),
  ]);
  const userMessages = messages.items.filter((message) => message.role !== "assistant");
  const userMessageIds = new Set(userMessages.map((message) => message.messageId));
  // An answer from a retried or edited branch is in the same chat, but its turn is not checked here.
  const checkedMessageIds = new Set([...userMessageIds, ...lineage.map((trace) => trace.assistantMessageId)]);
  return {
    privateOperatorChat:
      session.get(sessionId)?.kind === "dm" &&
      meta?.workspaceId === workspaceId &&
      meta.origin === "operator" &&
      meta.lifecycleStatus === "active" &&
      turnMaySaveMemory(source),
    unattendedSource:
      lineage.some((trace) => !userMessageIds.has(trace.userMessageId) || Boolean(trace.proactive?.runId)) ||
      userMessages.some((message) => !isOperatorMessage(message)) ||
      (await hasAutonomousRun(storage, lineage)),
    outsideContent:
      !messages.complete ||
      Boolean(lineage.at(-1)?.parentTurnId) ||
      messages.items.some(hasAttachedContent) ||
      lineage.some(hasOutsideTrace) ||
      (await storage.chatThreadKnowledgeAttachments.listBySession(sessionId)).length > 0 ||
      (await storage.externalSessionAttachments.listBySession(workspaceId, sessionId, 1)).length > 0 ||
      (await someTurn(lineage, (trace) => turnUsedOutsideContent(storage, trace, checkedMessageIds))),
  };
}

async function readMessagesUpTo(
  storage: LearnedSkillChatStorage,
  sessionId: string,
  source: ChatTurnTraceRecord,
): Promise<{ items: ChatMessageRecord[]; complete: boolean }> {
  const complete = (await storage.chatMessages.countBySession(sessionId)) <= MAX_CHAT_MESSAGES;
  const until = source.finishedAt ?? source.startedAt;
  const items = await storage.chatMessages.list(sessionId, MAX_CHAT_MESSAGES);
  // Every message by then, not only the ones that opened a turn: a message can be added to a turn that is running.
  return {
    items: items.filter((message) => message.timestamp <= until || message.messageId === source.userMessageId),
    complete,
  };
}

function isOperatorMessage(message: ChatMessageRecord): boolean {
  return message.role === "user"
    ? message.actorType === "user" && message.sourceAuthority === "operator" && !message.parentDelegationStepId
    : false;
}

export function hasAttachedContent(message: ChatMessageRecord): boolean {
  return Boolean(message.attachments?.length) || Boolean(message.parts?.some((part) => part.type !== "text"));
}

/** Whether a turn's own record shows text from outside the conversation, also when no tool run does. */
export function turnIsOutside(trace: ChatTurnTraceRecord): boolean {
  return hasOutsideTrace(trace) || searchesByItself(trace);
}

function hasOutsideTrace(trace: ChatTurnTraceRecord): boolean {
  return (
    trace.citations.some((citation) => citation.sourceType !== "memory" || Boolean(citation.knowledge)) ||
    Boolean(
      trace.codeModeRunId ||
      trace.orchestration ||
      trace.routing.confirmedDelegation ||
      trace.routing.routedContext ||
      trace.routing.forkImport,
    )
  );
}

async function hasAutonomousRun(storage: LearnedSkillChatStorage, lineage: ChatTurnTraceRecord[]): Promise<boolean> {
  const runs = await storage.durableRuns.getRunsByIds(lineage.map((trace) => trace.durable?.runId));
  return [...runs.values()].some((run) => run.metadata?.autonomousAdmission !== undefined);
}

async function someTurn(
  lineage: ChatTurnTraceRecord[],
  check: (trace: ChatTurnTraceRecord) => Promise<boolean>,
): Promise<boolean> {
  for (const trace of lineage) if (await check(trace)) return true;
  return false;
}

async function turnUsedOutsideContent(
  storage: LearnedSkillChatStorage,
  trace: ChatTurnTraceRecord,
  checkedMessageIds: ReadonlySet<unknown>,
): Promise<boolean> {
  const tools = await storage.chatToolRuns.readCompleteByTurn(trace.turnId, MAX_TOOL_RUNS_PER_TURN);
  if (!tools || tools.some(toolRunIsOutside)) return true;
  const calledModel = trace.completion?.providerCallCount !== 0;
  if (calledModel && modelMaySearch(trace)) return true;
  const context = await storage.contextManifests.maybeGetDetailByTurn(trace.turnId);
  // Chat records what the model is given before each call, so only a turn that called no model has no record.
  if (!context) return calledModel;
  for (const entry of context.entries) {
    if (hasInstalledSkill(entry.metadata.admittedSkills)) return true;
    if (entry.kind !== "memory_context") continue;
    const cited = entry.metadata.sourceCitations;
    if (!Array.isArray(cited) || Number(entry.metadata.citationsCount) !== cited.length) return true;
    if (!cited.every((citation) => isCheckedSource(citation, checkedMessageIds))) return true;
  }
  return false;
}

function isCheckedSource(
  citation: { sourceType?: unknown; sourceRef?: unknown } | null,
  checkedMessageIds: ReadonlySet<unknown>,
): boolean {
  if (citation?.sourceType === "memory_item" || citation?.sourceType === "memory_learning") return true;
  return (
    citation?.sourceType === "transcript" &&
    typeof citation.sourceRef === "string" &&
    checkedMessageIds.has(citation.sourceRef)
  );
}

function modelMaySearch(trace: ChatTurnTraceRecord): boolean {
  return (!trace.model && !trace.routing.effectiveModel) || searchesByItself(trace);
}

function searchesByItself({ model, routing }: ChatTurnTraceRecord): boolean {
  return [
    model,
    routing.effectiveProviderId,
    routing.effectiveModel,
    routing.primaryProviderId,
    routing.primaryModel,
    routing.fallbackProviderId,
    routing.fallbackModel,
  ].some((name) => name !== undefined && SEARCHES_BY_ITSELF.test(name));
}

function hasInstalledSkill(skills: unknown): boolean {
  if (skills === undefined) return false;
  return (
    !Array.isArray(skills) ||
    skills.some((skill: { skillId?: unknown } | null) => !OWN_SKILL_ID.test(String(skill?.skillId)))
  );
}

/** Whether a tool's result can hold text from outside the conversation. */
export function toolRunIsOutside(run: ChatToolRunRecord): boolean {
  return !NO_OUTSIDE_CONTENT_TOOLS.has(run.toolName) || carriesUntrustedLabel(run.result);
}

function carriesUntrustedLabel(value: unknown, depth = 0): boolean {
  if (typeof value !== "object" || value === null) return false;
  // Nothing an allowed tool returns nests this deep, so a result that does is not one to vouch for.
  if (depth > 12) return true;
  return Object.entries(value).some(([key, entry]) =>
    key === "contentTrust" || key === "trustLevel"
      ? entry === "mixed_untrusted" || entry === "untrusted_external" || carriesUntrustedLabel(entry, depth + 1)
      : carriesUntrustedLabel(entry, depth + 1),
  );
}
