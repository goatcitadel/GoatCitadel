import { createHash } from "node:crypto";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  type ChatLearnedFact,
  type ChatLearnedFactAction,
  type ChatLearnedFactsResponse,
  type LearningReviewSource,
  type MemoryLearningRecord,
  type TraceMemoryCandidateRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { GatewayRuntimeConfig } from "../config.js";
import {
  compareFacts,
  describeFactToOperator,
  findOwnWords,
  isAboutOperator,
  looksLikeSecret,
  personalDetailIn,
} from "./learned-fact-checks.js";
import {
  LEARNED_FACT_CHOOSE_COPY,
  learnedFactConflictCopy,
  LEARNED_FACT_DECLINED_BEFORE_COPY,
  LEARNED_FACT_DECLINED_COPY,
  LEARNED_FACT_NOT_ABOUT_YOU_COPY,
  LEARNED_FACT_PERSONAL_COPY,
  learnedFactReplacesCopy,
  LEARNED_FACT_SAVED_COPY,
  LEARNED_FACT_SECRET_COPY,
  LEARNED_FACT_UNDONE_COPY,
} from "./learned-fact-copy.js";
import { readLearningSourceChat } from "./learned-skill-assessment.js";
import type { LearnedSkillChatStorage } from "./learned-skill-chat-provenance.js";
import type { MemoryLifecycleService } from "./memory-lifecycle-service.js";
import { isNaturalMemoryIntent } from "./memory-proposal-target.js";

/** Saves facts without the operator, and sets aside ones that are saved already. */
export const LEARNED_FACT_ACTOR_ID = "system:learned-memory-auto-save";

/** Since when saving has been available without a break. Anything said earlier was said to a Chat that asks. */
const OPEN_SINCE_KEY = "learned_facts_open_since_v1";
const SCAN_LIMIT = 500;
const SESSION_SCAN_LIMIT = 200;
/** More than this can't be compared, so nothing saves by itself. */
const MAX_HISTORY = 5_000;
const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1_000;
const RECOVERY_INTERVAL_MS = 5 * 60 * 1_000;
const MAX_ATTEMPTS = 3;
const MAX_REMEMBERED = 1_000;

export interface LearnedFactDeps {
  storage: LearnedSkillChatStorage & Pick<AsyncStorage, "memoryLearnings" | "systemSettings" | "workspaces">;
  memory: Pick<
    MemoryLifecycleService,
    | "announceTraceMemoryCandidate"
    | "forgetMemoryLearning"
    | "getTraceMemoryCandidate"
    | "listTraceMemoryCandidates"
    | "promoteTraceMemoryCandidate"
    | "readFactHistory"
    | "rejectTraceMemoryCandidate"
  >;
  memoryEnabled(): boolean;
  readFeatureFlags(): Promise<{
    learnedMemoryAutoSaveV1Enabled?: boolean;
    memoryLifecycleAdminV1Enabled?: boolean;
    autonomyV1Disabled?: boolean;
  }>;
  deploymentProfile(): string | undefined;
  onError(candidateId: string, error: unknown): void;
  now?(): Date;
}

export interface LearnedFactChangeInput {
  sessionId: string;
  workspaceId?: string;
  candidateId: string;
  revision: string;
  actorId: string;
}

/** `ask` has words for the notice. `quiet` waits in Library as it always has. */
type Verdict =
  | { kind: "save" }
  | { kind: "repeat" }
  | { kind: "ask"; reason: string; canSave?: false }
  | { kind: "quiet" };

interface FactSource {
  /** Every turn the words may have been drawn from. */
  turnIds: string[];
  /** The message that says it, when one does. */
  messageId?: string;
}

type KnownFacts = Awaited<ReturnType<MemoryLifecycleService["readFactHistory"]>>;

/**
 * Saves an ordinary fact the operator stated in their own private chat, through the same promotion an operator would
 * give, so its source and hash checks are the same. Anything personal, conflicting or uncertain is left to ask.
 */
export class LearnedFactService {
  /** One at a time, so two proposals of the same fact can't both find it unsaved. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly settled = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private recoveredAt = Number.NEGATIVE_INFINITY;
  private openSince: string | null = null;
  private openSinceStored = true;
  private openSinceLoaded: Promise<void> | undefined;

  public constructor(private readonly deps: LearnedFactDeps) {}

  /** For proposals a finished background review has saved. Never throws: the proposals simply keep waiting. */
  public async saveCandidates(candidateIds: readonly string[], workspaceId: string): Promise<void> {
    for (const candidateId of candidateIds) await this.settle(candidateId, workspaceId);
  }

  /** For what the operator's message stated outright, once its turn has finished. */
  public async saveFromTurn(input: { workspaceId: string; sessionId: string; turnId: string }): Promise<void> {
    try {
      if (!(await this.isOpen())) return;
      const { workspaceId, sessionId, turnId } = input;
      const waiting = (
        await this.deps.memory.listTraceMemoryCandidates({
          workspaceId,
          sessionId,
          status: "proposed",
          limit: SESSION_SCAN_LIMIT,
        })
      ).filter((item) => item.metadata?.sourceTurnId === turnId);
      for (const { candidateId } of waiting)
        // Saving tells an open Chat by itself; a question has to be announced.
        if ((await this.settle(candidateId, workspaceId)) !== "saved")
          await this.deps.memory.announceTraceMemoryCandidate(candidateId);
    } catch (error) {
      this.deps.onError(input.turnId, error);
    }
  }

  /** Finishes what a stopped Gateway left undone. Older proposals are left for the operator. */
  public async recoverPending(now = new Date()): Promise<void> {
    if (!(await this.isOpen())) return;
    if (now.getTime() - this.recoveredAt < RECOVERY_INTERVAL_MS) return;
    this.recoveredAt = now.getTime();
    const since = new Date(now.getTime() - RECOVERY_WINDOW_MS).toISOString();
    for (const { workspaceId } of await this.deps.storage.workspaces.list("active", SCAN_LIMIT)) {
      const waiting = await this.deps.memory.listTraceMemoryCandidates({
        workspaceId,
        status: "proposed",
        limit: SCAN_LIMIT,
      });
      for (const { candidateId, createdAt } of waiting.filter(isLearnedFact)) {
        if (createdAt < since || this.settled.has(candidateId)) continue;
        const attempts = (this.attempts.get(candidateId) ?? 0) + 1;
        if ((await this.settle(candidateId, workspaceId)) === "failed" && attempts < MAX_ATTEMPTS) {
          this.attempts.set(candidateId, attempts);
          continue;
        }
        this.attempts.delete(candidateId);
        remember(this.settled, candidateId);
      }
    }
  }

  public async list(sessionId: string, workspaceId?: string): Promise<ChatLearnedFactsResponse> {
    const chat = await this.requireChat(sessionId, workspaceId);
    if (!chat || !(await this.memoryIsOn())) return { items: [] };
    const candidates = (
      await this.deps.memory.listTraceMemoryCandidates({
        workspaceId: chat.workspaceId,
        sessionId,
        status: "all",
        limit: SESSION_SCAN_LIMIT,
      })
    ).filter(isLearnedFact);
    if (!candidates.length) return { items: [] };
    const [known, open, learnings] = await Promise.all([
      this.readKnown(chat.workspaceId),
      this.isOpen(),
      this.readPromoted(candidates),
    ]);
    const items: ChatLearnedFact[] = [];
    // The operator's exact words come before a summary of them, so the summary is the one left out.
    for (const candidate of [...candidates].sort((a, b) => Number(isNatural(b)) - Number(isNatural(a)))) {
      const item = await this.describe(candidate, { known, open, learnings });
      const shown = items.some(
        (other) => other.state === item?.state && compareFacts(other.text, item.text) === "same",
      );
      if (item && !shown) items.push(item);
    }
    return { items };
  }

  /** The click is the decision. What was shown must still be so. */
  public async change(input: LearnedFactChangeInput, action: ChatLearnedFactAction): Promise<{ status: "done" }> {
    const chat = await this.requireChat(input.sessionId, input.workspaceId);
    const missing = () => new NotFoundError({ entity: "Learned fact", id: input.candidateId });
    if (!chat) throw missing();
    const candidate = await this.deps.memory.getTraceMemoryCandidate(input.candidateId, chat.workspaceId);
    if (candidate.sourceSessionId !== input.sessionId || !isLearnedFact(candidate)) throw missing();
    if (action === "undo") return await this.undo(candidate, input);
    if (candidate.status === (action === "save" ? "promoted" : "rejected")) return { status: "done" };
    if (candidate.status !== "proposed" || revisionOf(candidate) !== input.revision) throw changed();
    const review = { workspaceId: chat.workspaceId, expectedReviewHash: candidate.reviewHash! };
    if (action === "dismiss") {
      await this.deps.memory.rejectTraceMemoryCandidate(candidate.candidateId, input.actorId, review);
      return { status: "done" };
    }
    if (looksLikeSecret(candidate.proposedInsight)) throw new ValidationError({ message: LEARNED_FACT_SECRET_COPY });
    const replaces = candidate.promotionEligibility?.replaces;
    await this.deps.memory.promoteTraceMemoryCandidate(candidate.candidateId, input.actorId, {
      ...review,
      ...(replaces
        ? {
            resolution: {
              kind: "replace" as const,
              learningId: replaces.learningId,
              expectedSourceHash: replaces.sourceHash,
            },
          }
        : {}),
    });
    return { status: "done" };
  }

  private async undo(
    candidate: TraceMemoryCandidateRecord,
    input: LearnedFactChangeInput,
  ): Promise<{ status: "done" }> {
    const learning = (await this.readPromoted([candidate])).get(candidate.candidateId);
    if (learning?.status === "forgotten") return { status: "done" };
    if (learning?.status !== "trusted" || learning.sourceHash !== input.revision) throw changed();
    await this.deps.memory.forgetMemoryLearning(learning.learningId, input.actorId, input.revision);
    return { status: "done" };
  }

  private settle(candidateId: string, workspaceId: string): Promise<"saved" | "waiting" | "failed"> {
    const next = this.queue.then(async () => {
      try {
        return (await this.trySave(candidateId, workspaceId)) ? ("saved" as const) : ("waiting" as const);
      } catch (error) {
        this.deps.onError(candidateId, error);
        return "failed" as const;
      }
    });
    this.queue = next;
    return next;
  }

  /** True once nothing is left to ask. */
  private async trySave(candidateId: string, workspaceId: string): Promise<boolean> {
    if (!(await this.isOpen())) return false;
    const candidate = await this.deps.memory.getTraceMemoryCandidate(candidateId, workspaceId);
    if (candidate.status !== "proposed" || !isLearnedFact(candidate) || !candidate.reviewHash) return false;
    const since = this.openSince;
    let { kind } = judge(candidate, await this.readKnown(workspaceId));
    if (kind === "save") {
      const source = await this.readSource(candidate, since);
      if (!source.messageId || !(await this.chatIsSafe(candidate, source))) return false;
      // Reading the chats takes a while; the operator may have undone or turned down the same fact meanwhile.
      kind = judge(candidate, await this.readKnown(workspaceId)).kind;
    }
    if ((kind !== "save" && kind !== "repeat") || !(await this.isOpen())) return false;
    // Switched off and on again meanwhile.
    if (since === null || this.openSince !== since) return false;
    const review = { workspaceId, expectedReviewHash: candidate.reviewHash };
    if (kind === "repeat")
      await this.deps.memory.rejectTraceMemoryCandidate(candidateId, LEARNED_FACT_ACTOR_ID, review);
    else
      await this.deps.memory.promoteTraceMemoryCandidate(candidateId, LEARNED_FACT_ACTOR_ID, review, {
        automatic: true,
      });
    return true;
  }

  /** A chat with anything from outside, or that ran by itself, is never one to learn from without asking. */
  private async chatIsSafe(candidate: TraceMemoryCandidateRecord, source: FactSource): Promise<boolean> {
    const chat = await readLearningSourceChat(this.deps.storage, {
      workspaceId: candidate.workspaceId,
      sessionId: candidate.sourceSessionId!,
      sourceTurnIds: source.turnIds,
    });
    return chat.privateOperatorChat && !chat.unattendedSource && !chat.outsideContent;
  }

  private async readSource(candidate: TraceMemoryCandidateRecord, saidSince?: string | null): Promise<FactSource> {
    const turnIds = sourceTurnIds(candidate);
    const traces = await this.deps.storage.chatTurnTraces.getByTurnIds(turnIds);
    const messageIds = turnIds.flatMap((turnId) => {
      const trace = traces.get(turnId);
      return trace && trace.sessionId === candidate.sourceSessionId ? [trace.userMessageId] : [];
    });
    const messages = await this.deps.storage.chatMessages.listByMessageIds(messageIds);
    const own = messageIds.flatMap((messageId) => {
      const message = messages.get(messageId);
      if (saidSince && message && !(Date.parse(message.timestamp) >= Date.parse(saidSince))) return [];
      return message?.role === "user" && message.actorType === "user" && message.sourceAuthority === "operator"
        ? [{ messageId, content: message.content }]
        : [];
    });
    return { turnIds, messageId: findOwnWords(candidate.proposedInsight, own) };
  }

  private async describe(
    candidate: TraceMemoryCandidateRecord,
    facts: { known: KnownFacts; open: boolean; learnings: ReadonlyMap<string, MemoryLearningRecord> },
  ): Promise<ChatLearnedFact | undefined> {
    const { candidateId, proposedInsight, status } = candidate;
    const source = await this.readSource(candidate);
    // Said outright, it belongs to its message even when that message is too long or unsure to save from.
    const messageId = source.messageId ?? (isNatural(candidate) ? candidate.sourceMessageId : undefined);
    if (!messageId) return undefined;
    const item = { candidateId, messageId, text: describeFactToOperator(proposedInsight) };
    if (status === "promoted") {
      const learning = facts.learnings.get(candidateId);
      if (learning?.status === "forgotten")
        return { ...item, revision: learning.sourceHash ?? "", state: "undone", reason: LEARNED_FACT_UNDONE_COPY };
      return learning?.status === "trusted" && learning.sourceHash
        ? { ...item, revision: learning.sourceHash, state: "saved", reason: LEARNED_FACT_SAVED_COPY }
        : undefined;
    }
    if (!facts.open || !candidate.reviewHash) return undefined;
    const revision = revisionOf(candidate);
    if (status === "rejected")
      return candidate.actorId === LEARNED_FACT_ACTOR_ID
        ? undefined
        : { ...item, revision, state: "declined", reason: LEARNED_FACT_DECLINED_COPY };
    const verdict = judge(candidate, facts.known);
    if (verdict.kind !== "ask") return undefined;
    return {
      ...item,
      revision,
      state: "asks",
      reason: verdict.reason,
      ...(verdict.canSave === false && { canSave: false }),
    };
  }

  private async readKnown(workspaceId: string): Promise<KnownFacts> {
    return await this.deps.memory.readFactHistory(workspaceId, {
      ignoreRejectionsBy: LEARNED_FACT_ACTOR_ID,
      limit: MAX_HISTORY,
    });
  }

  /** What each saved proposal became, by proposal. */
  private async readPromoted(
    candidates: readonly TraceMemoryCandidateRecord[],
  ): Promise<Map<string, MemoryLearningRecord>> {
    const learnings = await Promise.all(
      candidates.map(async ({ candidateId, promotedLearningId }) => {
        const learning = promotedLearningId
          ? await this.deps.storage.memoryLearnings.get(promotedLearningId)
          : undefined;
        return learning ? [[candidateId, learning] as const] : [];
      }),
    );
    return new Map(learnings.flat());
  }

  private async requireChat(sessionId: string, workspaceId?: string): Promise<{ workspaceId: string } | undefined> {
    const [meta, sessions] = await Promise.all([
      this.deps.storage.chatSessionMeta.get(sessionId),
      this.deps.storage.sessions.listBySessionIds([sessionId]),
    ]);
    if (meta?.lifecycleStatus !== "active" || (workspaceId !== undefined && workspaceId !== meta.workspaceId))
      throw new NotFoundError({ entity: "Chat", id: sessionId });
    return meta.origin === "operator" && sessions.get(sessionId)?.kind === "dm"
      ? { workspaceId: meta.workspaceId }
      : undefined;
  }

  private async memoryIsOn(): Promise<boolean> {
    return this.deps.memoryEnabled() && (await this.deps.readFeatureFlags()).memoryLifecycleAdminV1Enabled === true;
  }

  /** For the start of every turn, before its message exists, so what is said while this is off is known to be. */
  public async noteTurn(): Promise<boolean> {
    try {
      return await this.isOpen();
    } catch (error) {
      this.deps.onError("turn", error);
      return false;
    }
  }

  /** Whether facts may save themselves right now. Looking also records since when. */
  private async isOpen(): Promise<boolean> {
    const open = await this.readGate();
    // Shared, so turns that begin together can't overwrite what the first one recorded.
    this.openSinceLoaded ??= this.loadOpenSince();
    await this.openSinceLoaded;
    if (open !== (this.openSince !== null)) {
      this.openSince = open ? (this.deps.now?.() ?? new Date()).toISOString() : null;
      this.openSinceStored = false;
    }
    if (!this.openSinceStored) {
      const since = this.openSince;
      await this.deps.storage.systemSettings.set(OPEN_SINCE_KEY, since);
      if (this.openSince === since) this.openSinceStored = true;
    }
    return open;
  }

  private async loadOpenSince(): Promise<void> {
    try {
      this.openSince = (await this.deps.storage.systemSettings.get<string | null>(OPEN_SINCE_KEY))?.value ?? null;
    } catch (error) {
      this.openSinceLoaded = undefined;
      throw error;
    }
  }

  private async readGate(): Promise<boolean> {
    if (this.deps.deploymentProfile() === "remote_hardened" || !this.deps.memoryEnabled()) return false;
    const flags = await this.deps.readFeatureFlags();
    return (
      flags.learnedMemoryAutoSaveV1Enabled === true &&
      flags.memoryLifecycleAdminV1Enabled === true &&
      flags.autonomyV1Disabled !== true
    );
  }
}

export function wireFactSaver(
  config: Pick<GatewayRuntimeConfig, "assistant">,
  storage: LearnedFactDeps["storage"],
  memory: LearnedFactDeps["memory"],
  readFeatureFlags: LearnedFactDeps["readFeatureFlags"],
): LearnedFactService {
  return new LearnedFactService({
    storage,
    memory,
    readFeatureFlags,
    memoryEnabled: () => config.assistant.memory.enabled,
    deploymentProfile: () => config.assistant.deploymentProfile,
    onError: (ref, error) => logger.error("A learned fact could not be saved.", { ref, error }),
  });
}

const changed = () =>
  new ConflictError({ message: "This changed since it was shown. Refresh to see it as it is now." });

/** Marked when proposed, so older proposals keep waiting where the operator last saw them. */
const isLearnedFact = (candidate: TraceMemoryCandidateRecord) =>
  candidate.metadata?.learnedFact === true &&
  candidate.authority === "agent_proposed" &&
  !candidate.metadata.governedMemoryPlan &&
  Boolean(candidate.sourceSessionId);

const isNatural = (candidate: TraceMemoryCandidateRecord) => isNaturalMemoryIntent(candidate.metadata?.memoryIntent);

function sourceTurnIds({ metadata }: TraceMemoryCandidateRecord): string[] {
  if (typeof metadata?.sourceTurnId === "string") return [metadata.sourceTurnId];
  const sources = metadata?.learningReviewSources;
  return Array.isArray(sources) ? (sources as LearningReviewSource[]).map((source) => source.sourceTurnId) : [];
}

/** What the fact itself allows. Saving also needs the operator's own words, in a chat nothing outside reached. */
function judge(candidate: TraceMemoryCandidateRecord, known: KnownFacts): Verdict {
  const fact = candidate.proposedInsight;
  if (looksLikeSecret(fact)) return { kind: "ask", reason: LEARNED_FACT_SECRET_COPY, canSave: false };
  if (known.saved.some((saved) => compareFacts(saved, fact) === "same")) return { kind: "repeat" };
  if (known.declined.some((declined) => compareFacts(declined, fact)))
    // A background review would only bring up again what was just turned down.
    return isNatural(candidate) ? { kind: "ask", reason: LEARNED_FACT_DECLINED_BEFORE_COPY } : { kind: "quiet" };
  const conflict = conflictWith(candidate, known);
  if (conflict) return conflict;
  const personal = personalDetailIn(fact);
  if (personal) return { kind: "ask", reason: LEARNED_FACT_PERSONAL_COPY[personal] };
  if (!isAboutOperator(fact))
    return candidate.metadata?.memoryIntent === "explicit_save"
      ? { kind: "ask", reason: LEARNED_FACT_NOT_ABOUT_YOU_COPY }
      : { kind: "quiet" };
  return known.complete ? { kind: "save" } : { kind: "quiet" };
}

function conflictWith(candidate: TraceMemoryCandidateRecord, known: KnownFacts): Verdict | undefined {
  const eligibility = candidate.promotionEligibility;
  if (eligibility?.replaces)
    return { kind: "ask", reason: learnedFactReplacesCopy(describeFactToOperator(eligibility.replaces.insight)) };
  if (eligibility?.allowed === false) return { kind: "ask", reason: LEARNED_FACT_CHOOSE_COPY, canSave: false };
  const saved = known.saved.find((item) => compareFacts(item, candidate.proposedInsight) === "related");
  return saved ? { kind: "ask", reason: learnedFactConflictCopy(describeFactToOperator(saved)) } : undefined;
}

/** The proposal's own digest, and the saved fact it would replace: that can change while the proposal waits. */
function revisionOf({ reviewHash, promotionEligibility }: TraceMemoryCandidateRecord): string {
  return createHash("sha256")
    .update(JSON.stringify([reviewHash, promotionEligibility?.replaces?.sourceHash ?? null]))
    .digest("hex");
}

function remember(seen: Set<string>, id: string): void {
  if (seen.size >= MAX_REMEMBERED) seen.clear();
  seen.add(id);
}
