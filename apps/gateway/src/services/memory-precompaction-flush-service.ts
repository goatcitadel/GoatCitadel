import { createHash } from "node:crypto";
import type {
  TraceMemoryCandidateAuthority,
  TraceMemoryCandidateInput,
  TraceMemoryCandidateRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import { mapLearnedItemTypeToTraceCandidateType, type StoredChatMemorySource } from "./chat-memory-capture-service.js";
import { extractLearnedMemoryCandidates } from "./learned-memory-utils.js";
import { MemoryWriteGateService } from "./memory-write-gate-service.js";

/** At most this many proposals come out of one compaction window. */
export const PRECOMPACTION_FLUSH_MAX_PROPOSALS = 5;
const PRECOMPACTION_FLUSH_ACTOR = "memory-precompaction-flush";
const SOURCE_TEXT_LIMIT = 8000;

const log = logger.child("memory-precompaction-flush");

/** The compaction window about to be summarized. */
export interface PrecompactionFlushWindow {
  workspaceId: string;
  sessionId: string;
  turnIds: readonly string[];
  /** The window's continuity-ledger source hash, recorded on every proposal. */
  sourceHash: string;
}

export interface OperatorWindowMessage {
  messageId: string;
  content: string;
}

export interface MemoryPrecompactionFlushDeps {
  /** Only operator-authored messages of the window; tool, assistant and external text never reach the flush. */
  readWindowOperatorMessages(window: PrecompactionFlushWindow): Promise<OperatorWindowMessage[]>;
  resolveLearnedMemoryPolicy(sessionId: string): Promise<{ allowWrite: boolean }>;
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

  private async flush(window: PrecompactionFlushWindow): Promise<void> {
    if (window.turnIds.length === 0 || !(await this.deps.isEnabled())) return;
    if (!(await this.deps.resolveLearnedMemoryPolicy(window.sessionId)).allowWrite) return;
    let remaining = PRECOMPACTION_FLUSH_MAX_PROPOSALS;
    for (const message of await this.deps.readWindowOperatorMessages(window)) {
      if (remaining <= 0) return;
      const candidates = extractLearnedMemoryCandidates(message.content, "user");
      if (candidates.length === 0 || !(await this.isAllowedSource(window, message))) continue;
      for (const candidate of candidates.slice(0, remaining)) {
        if ((await this.scan(window, message.messageId, candidate.content)).blocked) continue;
        await this.deps.propose(
          {
            workspaceId: window.workspaceId,
            candidateType: mapLearnedItemTypeToTraceCandidateType(candidate.itemType),
            sourceSessionId: window.sessionId,
            sourceMessageId: message.messageId,
            sourceText: message.content.slice(0, SOURCE_TEXT_LIMIT),
            proposedInsight: candidate.content,
            confidence: candidate.confidence,
            sourceRefs: [
              { sourceType: "session", sourceRef: window.sessionId },
              { sourceType: "manual", sourceRef: message.messageId },
            ],
            metadata: {
              origin: "precompaction_flush",
              sourceHash: window.sourceHash,
              learnedMemoryItemType: candidate.itemType,
            },
          },
          PRECOMPACTION_FLUSH_ACTOR,
          "agent_proposed",
          { deferEmbedding: true },
        );
        remaining -= 1;
      }
    }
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
    if (!trace?.userMessageId || trace.sessionId !== window.sessionId) continue;
    const messageId = trace.userMessageId;
    const stored = await sources.readStoredMessage(messageId, window.sessionId);
    if (stored?.role !== "user" || stored.source_authority !== "operator" || typeof stored.content !== "string")
      continue;
    const source = await sources.learnings.readOperatorSource({
      workspaceId: window.workspaceId,
      sessionId: window.sessionId,
      messageId,
    });
    if (source?.sourceHash !== createHash("sha256").update(stored.content).digest("hex")) continue;
    messages.push({ messageId, content: stored.content });
  }
  return messages;
}

/** The memory lifecycle dependencies the flush reads. */
export interface MemoryPrecompactionFlushSources {
  readonly recallStorage?: Partial<Pick<AsyncStorage, "chatTurnTraces">>;
  readonly learnings?: Pick<AsyncStorage["memoryLearnings"], "readOperatorSource">;
  readonly writeGate?: Pick<MemoryWriteGateService, "evaluate">;
  resolveLearnedMemoryPolicy(sessionId: string): Promise<{ allowWrite: boolean }>;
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
  const traces = sources.recallStorage?.chatTurnTraces;
  const { learnings, isLearningRecallEnabled, registerBackgroundTask } = sources;
  if (!traces || !learnings || !isLearningRecallEnabled || !registerBackgroundTask) return undefined;
  const windowSources: OperatorWindowSources = { traces, learnings, readStoredMessage: host.readStoredMessage };
  return new MemoryPrecompactionFlushService({
    readWindowOperatorMessages: (window) => readOperatorWindowMessages(windowSources, window),
    resolveLearnedMemoryPolicy: (sessionId) => sources.resolveLearnedMemoryPolicy(sessionId),
    scanContent: host.scanContent,
    writeGate: sources.writeGate,
    propose: host.propose,
    registerBackgroundTask: (task) => registerBackgroundTask(task),
    isEnabled: () => isLearningRecallEnabled(),
  });
}
