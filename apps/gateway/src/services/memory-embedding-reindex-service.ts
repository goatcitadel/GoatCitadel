import { setImmediate as yieldToForeground, setTimeout as sleep } from "node:timers/promises";
import {
  IDLE_MEMORY_EMBEDDINGS_REINDEX,
  type MemoryEmbeddingProfile,
  type MemoryEmbeddingsReindexProgress,
} from "@goatcitadel/contracts";
import {
  currentEmbeddingProfile,
  EmbeddingDispatchWithheldError,
  generateEmbedding,
  type GeneratedEmbedding,
} from "@goatcitadel/policy-engine";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  setMemoryEmbeddingsProfileChangeListener,
  setMemoryEmbeddingsReindexSource,
} from "./memory-embeddings-runtime.js";
import type { ManagedEmbeddingRuntime } from "./llama-cpp-embedding-runtime.js";
import type { LlmService } from "./llm-service.js";

/**
 * Background re-embed of stored memory vectors whose embedding profile is not
 * the active one: pseudo vectors once a real provider runs, and every vector
 * after a model switch. Writes use a conditional storage update,
 * whose recall trigger bumps the generation, so the semantic index rebuilds.
 *
 * - Only vectors stamped with the target profile are written. A fallback
 *   (server died, 429, timeout) is retried on the same chunk with backoff,
 *   then stops the run as `failed`; it never replaces a vector with a
 *   pseudo hash.
 * - It runs only while runtime reads are ready: startup reconciled and no
 *   Settings candidate is being applied. Otherwise it pauses, never fails,
 *   so a candidate that is rolled back never receives chunk text.
 * - Each chunk is embedded under its own workspace through the shared seam,
 *   so the route_local ward guard and the local/remote URL rules apply. A
 *   ward-protected chunk is skipped, never sent.
 * - A record forgotten before its request starts is skipped: the seam asks
 *   storage again as its last step. A request already started is not recalled,
 *   but the conditional update drops its vector.
 * - Nothing is persisted but the vectors: a restart resumes from the first
 *   stale chunk. A target change restarts the run; "off", a stopped server or
 *   shutdown stops it.
 */

export const MEMORY_EMBEDDING_REINDEX_BATCH_SIZE = 32;

const log = logger.child("memory-embedding-reindex");

export interface MemoryEmbeddingReindexEmbedInput {
  text: string;
  /** The chunk's own workspace: the ward guard decides whether its text may leave this computer. */
  workspaceId: string;
  signal: AbortSignal;
  /** Whether the chunk may still be sent; the seam asks right before the request. */
  confirmDispatch: () => Promise<boolean>;
}

export interface MemoryEmbeddingReindexDeps {
  storage: {
    memoryRecall: Pick<
      AsyncStorage["memoryRecall"],
      | "listEmbeddingRepairPage"
      | "countEmbeddingProfiles"
      | "isEmbeddingRepairChunkEligible"
      | "updateEmbeddingRepairChunk"
    > &
      Partial<Pick<AsyncStorage["memoryRecall"], "backfillLearningVectorArtifacts">>;
  };
  /** One embedding through the shared seam (`generateEmbedding`, purpose `embedding_repair`). */
  embed: (input: MemoryEmbeddingReindexEmbedInput) => Promise<GeneratedEmbedding>;
  /** The active embedding profile; a pseudo or fallback profile means there is nothing to re-index. */
  target: () => MemoryEmbeddingProfile | undefined;
  /** Optional tracking; the owner's `close()` awaits the run either way. */
  registerBackgroundTask?: (task: Promise<void>) => void;
  /** Whether runtime reads may run: runtime owners reconciled and no config generation in flight. */
  ready: () => boolean;
  /** Abortable delay for the readiness poll and the retry backoff. */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  yieldBetweenBatches?: () => Promise<void>;
  onFailure?: (error: unknown) => void;
  onClose?: () => void;
}

const WARD_FALLBACK_REASON = "route_local_ward";
/** Pause between readiness checks while a config generation is in flight. */
export const MEMORY_EMBEDDING_REINDEX_READY_POLL_MS = 1_000;
/** Backoff before each retry of a chunk whose embedding fell back; the run fails after the last. */
export const MEMORY_EMBEDDING_REINDEX_RETRY_BACKOFF_MS: readonly number[] = [1_000, 4_000, 15_000];

type PassOutcome = "done" | "superseded" | "stopped";

export class MemoryEmbeddingReindexService {
  private state: MemoryEmbeddingsReindexProgress = { ...IDLE_MEMORY_EMBEDDINGS_REINDEX };
  private loop?: Promise<void>;
  private controller?: AbortController;
  private activeTargetId?: string;
  private requested = false;
  private closed = false;

  public constructor(private readonly deps: MemoryEmbeddingReindexDeps) {}

  /** Starts (or restarts for a new target) the background run; a no-op while the same target is running. */
  public start(): void {
    if (this.closed) return;
    if (this.loop) {
      if (this.activeTargetId !== undefined && this.activeTargetId === this.currentTargetId()) return;
      this.requested = true;
      this.controller?.abort(new Error("memory embedding target changed"));
      return;
    }
    this.requested = true;
    const loop = this.drain().finally(() => {
      if (this.loop === loop) this.loop = undefined;
      // A nudge that arrived after the last pass checked for one still gets its pass.
      if (this.requested && !this.closed) this.start();
    });
    this.loop = loop;
    this.deps.registerBackgroundTask?.(loop);
  }

  /**
   * Asks for one more pass, e.g. after a saved learning added a memory chunk
   * with no vector yet. A running pass is never cut short; the next pass picks
   * the new chunk up.
   */
  public nudge(): void {
    if (this.closed) return;
    if (this.loop) {
      this.requested = true;
      return;
    }
    this.start();
  }

  public progress(): MemoryEmbeddingsReindexProgress {
    return { ...this.state };
  }

  /** Whether vectors are being rewritten for this profile; semantic search reports `building` meanwhile. */
  public isReindexing(profileId: string): boolean {
    return this.state.state === "running" && this.state.targetProfileId === profileId;
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.requested = false;
    this.controller?.abort(new Error("Gateway service is closing."));
    this.deps.onClose?.();
    await this.loop;
    this.state = { ...IDLE_MEMORY_EMBEDDINGS_REINDEX };
  }

  private async drain(): Promise<void> {
    while (this.requested && !this.closed) {
      this.requested = false;
      const target = this.deps.target();
      if (!isReindexTarget(target)) {
        this.state = { ...IDLE_MEMORY_EMBEDDINGS_REINDEX };
        continue;
      }
      if ((await this.runPass(target)) === "superseded") this.requested = true;
    }
  }

  private async runPass(target: MemoryEmbeddingProfile): Promise<PassOutcome> {
    const controller = new AbortController();
    this.controller = controller;
    this.activeTargetId = target.profileId;
    const targetProfileId = target.profileId;
    try {
      // Not before startup reconciliation, nor while a Settings candidate is applied.
      const notReady = await this.checkpoint(target, controller);
      if (notReady) return notReady;
      // Learnings saved before they were searched by meaning get their (empty) vector chunk first.
      const recall = this.recall;
      const backfill = recall.backfillLearningVectorArtifacts?.bind(recall);
      while (backfill && (await backfill({ limit: 200 })) > 0) {
        await this.yieldAfterPage();
        const halted = await this.checkpoint(target, controller);
        if (halted) return halted;
      }
      this.state = { state: "running", targetProfileId, current: 0, stale: 0, total: 0 };
      const counts = await this.count(target, controller);
      if (typeof counts === "string") return counts;
      this.state = { state: counts.stale ? "running" : "idle", targetProfileId, ...counts };
      if (!counts.stale) return "done";
      let after: string | undefined;
      for (;;) {
        const halted = await this.checkpoint(target, controller);
        if (halted) return halted;
        const page = await recall.listEmbeddingRepairPage({
          targetProfileId,
          targetDimensions: target.dimensions,
          ...(after ? { after } : {}),
          limit: MEMORY_EMBEDDING_REINDEX_BATCH_SIZE,
        });
        const batch = await this.embedBatch(target, controller, page.chunks);
        if (batch !== "done") return batch;
        if (!page.hasMore || !page.after || page.after === after) break;
        after = page.after;
        await this.yieldAfterPage();
      }
      const final = await this.count(target, controller);
      if (typeof final === "string") return final;
      this.state = { state: "idle", targetProfileId, ...final };
      return "done";
    } catch (error) {
      if (controller.signal.aborted) return this.closed ? "stopped" : "superseded";
      this.fail();
      this.deps.onFailure?.(error);
      return "stopped";
    } finally {
      if (this.controller === controller) {
        this.controller = undefined;
        this.activeTargetId = undefined;
      }
    }
  }

  private async embedBatch(
    target: MemoryEmbeddingProfile,
    controller: AbortController,
    chunks: ReadonlyArray<{ chunkId: string; workspaceId: string; content: string }>,
  ): Promise<PassOutcome> {
    for (const chunk of chunks) {
      const generated = await this.embedChunk(target, controller, chunk);
      if (generated === "skip") continue;
      if (typeof generated === "string") return generated;
      if (!(await this.recall.updateEmbeddingRepairChunk(chunk, generated.embedding, { ...generated.metadata })))
        continue;
      this.state = { ...this.state, current: this.state.current + 1, stale: Math.max(0, this.state.stale - 1) };
    }
    return "done";
  }

  /** One chunk's target vector, retrying a fallback with backoff; `skip` for a ward-protected or forgotten chunk. */
  private async embedChunk(
    target: MemoryEmbeddingProfile,
    controller: AbortController,
    chunk: { chunkId: string; workspaceId: string; content: string },
  ): Promise<GeneratedEmbedding | PassOutcome | "skip"> {
    for (let attempt = 0; ; attempt += 1) {
      for (;;) {
        const before = await this.checkpoint(target, controller);
        if (before) return before;
        // Revalidate ownership and text after every readiness pause. The storage read can itself span a Settings change.
        const eligible = await this.recall.isEmbeddingRepairChunkEligible(chunk);
        const halted = this.halted(target, controller);
        if (halted) return halted;
        if (!eligible) return "skip";
        if (this.runtimeReady) break;
      }
      const generated = await this.deps
        .embed({
          text: chunk.content,
          workspaceId: chunk.workspaceId,
          signal: controller.signal,
          confirmDispatch: () => this.recall.isEmbeddingRepairChunkEligible(chunk),
        })
        .catch(skipWhenRefused);
      // Re-check after the call: a switch, shutdown or config change mid-call must not write.
      const after = await this.checkpoint(target, controller);
      if (after) return after;
      if (generated === "skip") return "skip";
      if (generated.profile.fallbackReason === WARD_FALLBACK_REASON) return "skip";
      if (isTargetVector(generated, target)) return generated;
      const backoff = MEMORY_EMBEDDING_REINDEX_RETRY_BACKOFF_MS[attempt];
      if (backoff === undefined) {
        this.fail();
        return "stopped";
      }
      await this.pause(backoff, controller);
    }
  }

  /** `halted()`, after pausing for as long as runtime reads are not ready; a pause never fails the run. */
  private async checkpoint(
    target: MemoryEmbeddingProfile,
    controller: AbortController,
  ): Promise<PassOutcome | undefined> {
    for (;;) {
      const halted = this.halted(target, controller);
      if (halted || this.runtimeReady) return halted;
      await this.pause(MEMORY_EMBEDDING_REINDEX_READY_POLL_MS, controller);
    }
  }

  private async pause(ms: number, controller: AbortController): Promise<void> {
    await yieldToForeground();
    await (this.deps.wait ?? defaultWait)(ms, controller.signal);
  }

  private halted(target: MemoryEmbeddingProfile, controller: AbortController): PassOutcome | undefined {
    if (this.closed) return "stopped";
    if (controller.signal.aborted) return "superseded";
    return this.currentTargetId() === target.profileId ? undefined : "superseded";
  }

  private currentTargetId(): string | undefined {
    return reindexTargetId(this.deps.target());
  }

  private async yieldAfterPage(): Promise<void> {
    await (this.deps.yieldBetweenBatches ?? yieldToForeground)();
  }

  private get runtimeReady(): boolean {
    return this.deps.ready();
  }

  private get recall() {
    return this.deps.storage.memoryRecall;
  }

  private async count(target: MemoryEmbeddingProfile, controller: AbortController) {
    const totals = { current: 0, stale: 0, total: 0 };
    let after: string | undefined;
    for (;;) {
      const halted = await this.checkpoint(target, controller);
      if (halted) return halted;
      const page = await this.recall.countEmbeddingProfiles({
        targetProfileId: target.profileId,
        targetDimensions: target.dimensions,
        ...(after ? { after } : {}),
      });
      totals.current += page.current;
      totals.stale += page.stale;
      totals.total += page.total;
      if (!page.after || page.after === after) return totals;
      after = page.after;
      await this.yieldAfterPage();
    }
  }

  private fail(): void {
    this.state = { ...this.state, state: "failed", lastError: "provider_error" };
  }
}

/** The last check refused the chunk: skip it. A check that failed (`cause`) stops the run like any storage error. */
function skipWhenRefused(error: unknown): "skip" {
  if (error instanceof EmbeddingDispatchWithheldError && error.cause === undefined) return "skip";
  throw error;
}

function defaultWait(ms: number, signal: AbortSignal): Promise<void> {
  return sleep(ms, undefined, { signal });
}

function isReindexTarget(profile: MemoryEmbeddingProfile | undefined): profile is MemoryEmbeddingProfile {
  return Boolean(
    profile && profile.status === "active" && (profile.provider === "llamacpp" || profile.provider === "remote"),
  );
}

function reindexTargetId(profile: MemoryEmbeddingProfile | undefined): string | undefined {
  return isReindexTarget(profile) ? profile.profileId : undefined;
}

/** Only a real vector stamped with the target profile may replace a stored one. */
function isTargetVector(generated: GeneratedEmbedding, target: MemoryEmbeddingProfile): boolean {
  return (
    generated.profile.profileId === target.profileId &&
    generated.metadata.provider !== "pseudo" &&
    generated.metadata.provider === target.provider &&
    generated.embedding.length === target.dimensions
  );
}

/** Process-wide, like the embedding source it follows: one Gateway installs it and removes it on close. */
let installedReindex: MemoryEmbeddingReindexService | undefined;

/** Fills vectors for memory chunks written without one (saved learnings); a no-op before the re-index is installed. */
export function requestMemoryEmbeddingsReindexPass(): void {
  installedReindex?.nudge();
}

/** The Gateway parts the re-index reads: storage, the LLM usage-dispatch port and the managed embedding runtime. */
export interface MemoryEmbeddingReindexHost {
  readonly storage: MemoryEmbeddingReindexDeps["storage"];
  readonly llmService: Pick<LlmService, "prepareScopedModelUsageDispatch">;
  readonly memoryEmbeddingRuntime: Pick<ManagedEmbeddingRuntime, "acquireBoundLease" | "init" | "close">;
}

/** The managed embedding runtime's boot and shutdown, with the re-index resumed after it and stopped before it. */
export interface MemoryEmbeddingsLifecycle {
  readonly reindex: MemoryEmbeddingReindexService;
  init(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Constructs the re-index service on the shared embedding seam and registers
 * it: its progress feeds `retrievalStatus`, and every change of the effective
 * embedding profile (re)starts it. Boot resumes it once the managed runtime
 * is checked; shutdown stops it before the runtime closes, so no write lands
 * after close. Each embedding takes one lease, never a lease per run. `ready`
 * gates every embedding: never before startup reconciliation or while a
 * Settings candidate is applied (the lease's own gate would fail the run).
 */
export function installMemoryEmbeddingReindex(
  host: MemoryEmbeddingReindexHost,
  ready: MemoryEmbeddingReindexDeps["ready"],
  foregroundBusy: () => boolean = () => false,
): MemoryEmbeddingsLifecycle {
  const runtime = host.memoryEmbeddingRuntime;
  const service: MemoryEmbeddingReindexService = new MemoryEmbeddingReindexService({
    storage: host.storage,
    embed: ({ text, workspaceId, signal, confirmDispatch }) =>
      generateEmbedding(text, undefined, undefined, {
        purpose: "embedding_repair",
        signal,
        confirmDispatch,
        acquireLocalServiceLease: (request) => runtime.acquireBoundLease(request),
        prepareModelUsageDispatch: (input) => host.llmService.prepareScopedModelUsageDispatch(input),
        modelUsageAttribution: { workspaceId, utilityKind: "memory_embedding_reindex" },
      }),
    target: () => currentEmbeddingProfile(),
    // Pause repair between chunks, never the query embedding needed by the foreground turn.
    ready: () => ready() && !foregroundBusy(),
    onFailure: (error) =>
      log.warn("Memory re-index stopped; it resumes on the next boot or model change.", {
        errorClass: error instanceof Error ? error.name : typeof error,
      }),
    onClose: () => {
      if (installedReindex !== service) return;
      installedReindex = undefined;
      setMemoryEmbeddingsReindexSource(undefined);
      setMemoryEmbeddingsProfileChangeListener(undefined);
    },
  });
  installedReindex = service;
  setMemoryEmbeddingsReindexSource(() => service.progress());
  setMemoryEmbeddingsProfileChangeListener(() => service.start());
  return {
    reindex: service,
    init: async () => {
      await runtime.init();
      service.start();
    },
    close: async () => {
      await service.close();
      await runtime.close();
    },
  };
}
