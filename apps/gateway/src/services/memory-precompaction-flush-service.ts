import { turnMaySaveMemory } from "@goatcitadel/contracts";
import { createHash } from "node:crypto";
import type {
  LearnedMemoryItemRecord,
  MemoryItemRecord,
  MemoryLearningRecord,
  TraceMemoryCandidateAuthority,
  TraceMemoryCandidateInput,
  TraceMemoryCandidateRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import { isGoalStepMessageId } from "./chat-goal-run-messages.js";
import type { StoredChatMemorySource } from "./chat-memory-capture-service.js";
import { compactionCandidates } from "./memory-compaction-lessons.js";
import { normalizeMemoryLifecycleText } from "./memory-lifecycle-policy.js";
import { MemoryWriteGateService } from "./memory-write-gate-service.js";

/** At most this many proposals come out of one compaction window. */
export const PRECOMPACTION_FLUSH_MAX_PROPOSALS = 5;
const PRECOMPACTION_FLUSH_ACTOR = "memory-precompaction-flush";
const SOURCE_TEXT_LIMIT = 8000;
/** Rows read per store when matching a candidate against saved and pending memory. */
const SKIP_READ_LIMIT = 500;

const log = logger.child("memory-precompaction-flush");

/** The compaction window about to be summarized. */
export interface PrecompactionFlushWindow {
  /** Set by the selected Chat compaction route, never inferred from model names. */
  local?: boolean;
  workspaceId: string;
  sessionId: string;
  turnIds: readonly string[];
  /** The window's continuity-ledger source hash, recorded on every proposal. */
  sourceHash: string;
}

export interface OperatorWindowMessage {
  messageId: string;
  turnId?: string;
  content: string;
}

/** Text a window's candidates must not repeat. */
export interface PrecompactionFlushSkipTexts {
  /** Memory already saved, or pending review, for the window's workspace and session. */
  known: readonly string[];
  /** Memory context recalled into the window's turns, one memory per line. */
  recalled: readonly string[];
}

export interface MemoryPrecompactionFlushDeps {
  /** Only operator-authored messages of the window; tool, assistant and external text never reach the flush. */
  readWindowOperatorMessages(window: PrecompactionFlushWindow): Promise<OperatorWindowMessage[]>;
  resolveLearnedMemoryPolicy(sessionId: string, messageId?: string): Promise<{ allowWrite: boolean }>;
  readSkipTexts(window: PrecompactionFlushWindow): Promise<PrecompactionFlushSkipTexts>;
  scanContent(
    content: string,
    context: { workspaceId?: string; sessionId?: string; sourceRef?: string },
  ): Promise<{ blocked: boolean }>;
  writeGate?: Pick<MemoryWriteGateService, "evaluate">;
  propose(
    input: TraceMemoryCandidateInput,
    actorId: string,
    authority: TraceMemoryCandidateAuthority,
    options: { deferEmbedding: true },
  ): Promise<unknown>;
  registerBackgroundTask(task: Promise<void>): void;
  isEnabled(): Promise<boolean>;
}

/**
 * Proposal-only memory flush on a compaction window's `before` phase. It reads
 * the window's operator-authored messages, extracts learned-memory candidates
 * and proposes at most {@link PRECOMPACTION_FLUSH_MAX_PROPOSALS} through the
 * governed trace-candidate path. It never writes a memory item, and it runs in
 * the background: a failure is recorded by the task registrar and never
 * reaches compaction. Repeated compactions of one window yield the same
 * proposals, which the trace-candidate dedupe key collapses into one each.
 * A candidate whose normalized text is already saved, pending review or was
 * recalled into the window is skipped and does not count toward the cap.
 */
export class MemoryPrecompactionFlushService {
  private readonly writeGate: Pick<MemoryWriteGateService, "evaluate">;

  public constructor(private readonly deps: MemoryPrecompactionFlushDeps) {
    this.writeGate = deps.writeGate ?? new MemoryWriteGateService();
  }

  /** Fire and forget: never throws and never delays the caller. */
  public schedule(window: PrecompactionFlushWindow): void {
    const task = Promise.resolve().then(() => this.flush(window));
    try {
      this.deps.registerBackgroundTask(task);
    } catch (error) {
      log.warn("Pre-compaction memory flush was not tracked; it still runs.", { errorClass: errorClassOf(error) });
      task.catch((flushError: unknown) =>
        log.warn("Pre-compaction memory flush failed.", { errorClass: errorClassOf(flushError) }),
      );
    }
  }

  /** Use the same canonical private Chat read at review, including the original turn's memory mode. */
  public async isCurrentLessonSource(candidate: TraceMemoryCandidateRecord): Promise<boolean> {
    const { workspaceId, sourceSessionId, sourceMessageId, metadata } = candidate;
    const turnId = candidate.sourceRefs.find((ref) => ref.sourceType === "turn")?.sourceRef;
    if (!turnId || !sourceSessionId || !sourceMessageId || typeof metadata?.sourceHash !== "string") return false;
    const [message] = await this.readEligibleMessages({
      local: true,
      workspaceId,
      sessionId: sourceSessionId,
      turnIds: [turnId],
      sourceHash: metadata.sourceHash,
    });
    return (
      message?.messageId === sourceMessageId &&
      createHash("sha256").update(message.content).digest("hex") === metadata.sourceMessageHash
    );
  }

  private async readEligibleMessages(window: PrecompactionFlushWindow): Promise<OperatorWindowMessage[]> {
    if (window.turnIds.length === 0 || !(await this.deps.isEnabled())) return [];
    const { deps } = this;
    if (!(await deps.resolveLearnedMemoryPolicy(window.sessionId)).allowWrite) return [];
    // A chat's own setting can allow learning while one of its messages, or an agent's notes in it, doesn't.
    const messages: OperatorWindowMessage[] = [];
    for (const message of await deps.readWindowOperatorMessages(window)) {
      if ((await deps.resolveLearnedMemoryPolicy(window.sessionId, message.messageId)).allowWrite)
        messages.push(message);
    }
    return messages;
  }

  private async flush(window: PrecompactionFlushWindow): Promise<void> {
    let remaining = PRECOMPACTION_FLUSH_MAX_PROPOSALS;
    const messages = await this.readEligibleMessages(window);
    const allowed = new Map<OperatorWindowMessage, boolean>();
    let skip: Set<string> | undefined;
    for (const candidate of compactionCandidates(messages, window.local === true)) {
      const { message, lesson } = candidate;
      if (!allowed.has(message)) allowed.set(message, await this.isAllowedSource(window, message));
      if (!allowed.get(message)) continue;
      skip ??= await this.readSkipSet(window);
      const normalized = normalizeMemoryLifecycleText(candidate.content);
      if (skip.has(normalized)) continue;
      if ((await this.scan(window, message.messageId, candidate.content)).blocked) continue;
      await this.deps.propose(
        {
          workspaceId: window.workspaceId,
          candidateType: candidate.candidateType,
          sourceSessionId: window.sessionId,
          sourceMessageId: message.messageId,
          sourceText: window.local ? candidate.content : message.content.slice(0, SOURCE_TEXT_LIMIT),
          proposedInsight: candidate.content,
          confidence: candidate.confidence,
          sourceRefs: [
            { sourceType: "session", sourceRef: window.sessionId },
            ...(lesson && message.turnId ? [{ sourceType: "turn" as const, sourceRef: message.turnId }] : []),
            { sourceType: "manual", sourceRef: message.messageId },
          ],
          metadata: {
            origin: "precompaction_flush",
            sourceHash: window.sourceHash,
            ...(lesson
              ? {
                  compactionLesson: lesson,
                  sourceMessageHash: createHash("sha256").update(message.content).digest("hex"),
                }
              : { learnedMemoryItemType: candidate.itemType }),
          },
        },
        PRECOMPACTION_FLUSH_ACTOR,
        "agent_proposed",
        { deferEmbedding: true },
      );
      skip.add(normalized);
      if (--remaining === 0) return;
    }
  }

  /** Normalized saved, pending and recalled text, read once per flush. */
  private async readSkipSet(window: PrecompactionFlushWindow): Promise<Set<string>> {
    const { known, recalled } = await this.deps.readSkipTexts(window);
    return new Set(
      [...known.map(normalizeMemoryLifecycleText), ...recalled.flatMap(recalledMemoryLines)].filter(Boolean),
    );
  }

  private async isAllowedSource(window: PrecompactionFlushWindow, message: OperatorWindowMessage): Promise<boolean> {
    if ((await this.scan(window, message.messageId, message.content)).blocked) return false;
    return (
      this.writeGate.evaluate({ authority: "operator", content: message.content, existingClaims: [] }).decision !==
      "blocked"
    );
  }

  private scan(window: PrecompactionFlushWindow, sourceRef: string, content: string): Promise<{ blocked: boolean }> {
    return this.deps.scanContent(content, { workspaceId: window.workspaceId, sessionId: window.sessionId, sourceRef });
  }
}

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Recalled context renders one memory per line as `- <text> [<citations>]`
 * (the composer's facts and fallback lines, and the standing operator
 * profile), so each line is matched without its list marker and trailing
 * citation bracket.
 */
function recalledMemoryLines(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) =>
      normalizeMemoryLifecycleText(line.replace(/^\s*(?:[-+*]|\d+[.)])\s+/u, "").replace(/\s*\[[^\]]*\]\s*$/u, "")),
    );
}

export interface OperatorWindowSources {
  traces: Pick<AsyncStorage["chatTurnTraces"], "get">;
  readStoredMessage(messageId: string, sessionId: string): Promise<StoredChatMemorySource | undefined>;
  learnings: Pick<AsyncStorage["memoryLearnings"], "readOperatorSource">;
}

/**
 * Reads each window turn's user message and keeps it only when the canonical
 * operator-source read (the rule `captureNaturalChatMemoryIntent` applies)
 * vouches for that exact content: an operator-origin, active DM session, a
 * user-role operator message outside any delegation. A turn whose trace is
 * missing or belongs to another session is skipped, so it fails closed.
 */
export async function readOperatorWindowMessages(
  sources: OperatorWindowSources,
  window: PrecompactionFlushWindow,
): Promise<OperatorWindowMessage[]> {
  const messages: OperatorWindowMessage[] = [];
  for (const turnId of window.turnIds) {
    // A missing trace (the repository throws NotFound) leaves the turn unread.
    const trace = await Promise.resolve()
      .then(() => sources.traces.get(turnId))
      .catch(() => undefined);
    if (!trace?.userMessageId || trace.sessionId !== window.sessionId || !turnMaySaveMemory(trace)) continue;
    if (window.local && trace.status !== "completed") continue;
    const messageId = trace.userMessageId;
    if (isGoalStepMessageId(messageId)) continue;
    const stored = await sources.readStoredMessage(messageId, window.sessionId);
    if (stored?.role !== "user" || stored.source_authority !== "operator" || typeof stored.content !== "string")
      continue;
    const source = await sources.learnings.readOperatorSource({
      workspaceId: window.workspaceId,
      sessionId: window.sessionId,
      messageId,
    });
    if (source?.sourceHash !== createHash("sha256").update(stored.content).digest("hex")) continue;
    messages.push({ messageId, turnId, content: stored.content });
  }
  return messages;
}

/** The existing MemoryLifecycleService reads the flush matches candidates against. */
export interface MemoryPrecompactionFlushReads {
  listSessionLearnedMemory(
    sessionId: string,
    limit: number,
  ): Promise<{ items: Array<Pick<LearnedMemoryItemRecord, "content" | "status" | "redacted">> }>;
  listMemoryLearnings(input: {
    workspaceId: string;
    status: "trusted" | "proposed";
    limit: number;
  }): Promise<Array<Pick<MemoryLearningRecord, "insight">>>;
  listTraceMemoryCandidates(input: {
    workspaceId: string;
    status: "proposed";
    limit: number;
  }): Promise<Array<Pick<TraceMemoryCandidateRecord, "proposedInsight">>>;
  listMemoryItems(input: {
    workspaceId: string;
    status: "active";
    limit: number;
  }): Promise<Array<Pick<MemoryItemRecord, "content">>>;
}

type RecallManifests = Pick<AsyncStorage["contextManifests"], "maybeGetDetailByTurn">;

/**
 * Saved memory (the session's active learned items, the workspace's trusted
 * learnings and active memory items) plus memory pending review (proposed
 * learnings and proposed trace candidates), and the memory context recalled
 * into the window's turns as their context manifests recorded it.
 */
export async function readPrecompactionSkipTexts(
  reads: MemoryPrecompactionFlushReads,
  manifests: RecallManifests | undefined,
  window: PrecompactionFlushWindow,
): Promise<PrecompactionFlushSkipTexts> {
  const scope = { workspaceId: window.workspaceId, limit: SKIP_READ_LIMIT };
  const [session, trusted, proposed, candidates, items, recalled] = await Promise.all([
    reads.listSessionLearnedMemory(window.sessionId, SKIP_READ_LIMIT),
    reads.listMemoryLearnings({ ...scope, status: "trusted" }),
    reads.listMemoryLearnings({ ...scope, status: "proposed" }),
    reads.listTraceMemoryCandidates({ ...scope, status: "proposed" }),
    reads.listMemoryItems({ ...scope, status: "active" }),
    manifests ? readRecalledContextTexts(manifests, window) : [],
  ]);
  return {
    known: [
      ...session.items.filter((item) => item.status === "active" && !item.redacted).map((item) => item.content),
      ...[...trusted, ...proposed].map((learning) => learning.insight),
      ...candidates.map((candidate) => candidate.proposedInsight),
      ...items.map((item) => item.content),
    ],
    recalled,
  };
}

/** The recalled memory context and admitted operator profile each window turn sent to the model. */
async function readRecalledContextTexts(
  manifests: RecallManifests,
  window: PrecompactionFlushWindow,
): Promise<string[]> {
  const texts: string[] = [];
  for (const turnId of window.turnIds) {
    const detail = await manifests.maybeGetDetailByTurn(turnId);
    if (detail?.manifest.sessionId !== window.sessionId) continue;
    for (const entry of detail.entries) {
      const recalled =
        entry.kind === "memory_context" ||
        (entry.kind === "system_message" && Array.isArray(entry.metadata.admittedMemories));
      if (recalled && entry.contentText) texts.push(entry.contentText);
    }
  }
  return texts;
}

/** The memory lifecycle dependencies the flush reads. */
export interface MemoryPrecompactionFlushSources {
  readonly recallStorage?: Partial<Pick<AsyncStorage, "chatTurnTraces" | "contextManifests">>;
  readonly learnings?: Pick<AsyncStorage["memoryLearnings"], "readOperatorSource">;
  readonly writeGate?: Pick<MemoryWriteGateService, "evaluate">;
  resolveLearnedMemoryPolicy(sessionId: string, messageId?: string): Promise<{ allowWrite: boolean }>;
  isLearningRecallEnabled?: () => Promise<boolean>;
  registerBackgroundTask?(task: Promise<void>): void;
}

export interface MemoryPrecompactionFlushHost {
  readStoredMessage: OperatorWindowSources["readStoredMessage"];
  scanContent: MemoryPrecompactionFlushDeps["scanContent"];
  propose(
    input: TraceMemoryCandidateInput,
    actorId: string,
    authority: TraceMemoryCandidateAuthority,
    options: { deferEmbedding: true },
  ): Promise<TraceMemoryCandidateRecord>;
  reads: MemoryPrecompactionFlushReads;
}

/**
 * Builds the flush from the memory lifecycle's own dependencies. Without turn
 * traces, the operator-source read, a background-task registrar or the
 * learning switch it cannot run governed, so it is absent.
 */
export function createMemoryPrecompactionFlush(
  sources: MemoryPrecompactionFlushSources,
  host: MemoryPrecompactionFlushHost,
): MemoryPrecompactionFlushService | undefined {
  const { chatTurnTraces: traces, contextManifests } = sources.recallStorage ?? {};
  const { learnings, isLearningRecallEnabled, registerBackgroundTask } = sources;
  if (!traces || !learnings || !isLearningRecallEnabled || !registerBackgroundTask) return undefined;
  const windowSources: OperatorWindowSources = { traces, learnings, readStoredMessage: host.readStoredMessage };
  return new MemoryPrecompactionFlushService({
    readWindowOperatorMessages: (window) => readOperatorWindowMessages(windowSources, window),
    resolveLearnedMemoryPolicy: (...target) => sources.resolveLearnedMemoryPolicy(...target),
    readSkipTexts: (window) => readPrecompactionSkipTexts(host.reads, contextManifests, window),
    scanContent: host.scanContent,
    writeGate: sources.writeGate,
    propose: host.propose,
    registerBackgroundTask: (task) => registerBackgroundTask(task),
    isEnabled: () => isLearningRecallEnabled(),
  });
}
