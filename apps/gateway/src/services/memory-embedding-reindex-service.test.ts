import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbeddingProfile, MemoryEmbeddingsReindexProgress } from "@goatcitadel/contracts";
import type { GeneratedEmbedding } from "@goatcitadel/policy-engine";
import {
  MEMORY_EMBEDDING_REINDEX_BATCH_SIZE,
  MemoryEmbeddingReindexService,
  installMemoryEmbeddingReindex,
  type MemoryEmbeddingReindexDeps,
  type MemoryEmbeddingReindexEmbedInput,
} from "./memory-embedding-reindex-service.js";
import { MemoryCorpusSemanticService } from "./memory-corpus-semantic-service.js";
import {
  applyMemoryEmbeddingsRuntime,
  readMemoryEmbeddingsStatus,
  setMemoryEmbeddingsLocalServerSource,
  setMemoryEmbeddingsReindexSource,
} from "./memory-embeddings-runtime.js";
import { setEmbeddingRemoteWorkspaceGuard, setEmbeddingRuntimeSource } from "@goatcitadel/policy-engine";

const PSEUDO_PROFILE_ID = "pseudo:pseudo-hash-v1:64:goatcitadel-embedding-v1";

function realProfile(modelId: string, dimensions: number): MemoryEmbeddingProfile {
  return {
    profileId: `llamacpp:${modelId}:${dimensions}:goatcitadel-embedding-v1`,
    provider: "llamacpp",
    modelId,
    dimensions,
    version: "goatcitadel-embedding-v1",
    status: "active",
    source: "settings",
  };
}

const NOMIC = realProfile("nomic-embed-text-v1.5-q8_0", 768);
const BGE = realProfile("bge-small-en-v1.5-q8_0", 384);
const PSEUDO: MemoryEmbeddingProfile = {
  profileId: PSEUDO_PROFILE_ID,
  provider: "pseudo",
  modelId: "pseudo-hash-v1",
  dimensions: 64,
  version: "goatcitadel-embedding-v1",
  status: "active",
  source: "default",
};

function generated(profile: MemoryEmbeddingProfile, fallbackReason?: string): GeneratedEmbedding {
  const fallback = fallbackReason
    ? { ...PSEUDO, status: "fallback" as const, requestedProvider: "remote", fallbackReason }
    : undefined;
  const stamped = fallback ?? profile;
  return {
    embedding: new Array(stamped.dimensions).fill(1 / Math.sqrt(stamped.dimensions)),
    profile: stamped,
    method: stamped.provider === "pseudo" ? "pseudo-embedding" : "llamacpp-embedding",
    metadata: {
      provider: stamped.provider as "pseudo" | "llamacpp",
      modelId: stamped.modelId,
      dimensions: stamped.dimensions,
      generatedAt: "2026-12-04T00:00:00.000Z",
      version: stamped.version,
      profileId: stamped.profileId,
    },
  };
}

interface FakeChunk {
  chunkId: string;
  workspaceId: string;
  content: string;
  profileId?: string;
  vector?: number[];
}

/** In-memory stand-in for the repair page, the profile count and the chunk write, with the storage semantics. */
function createFakeStorage(chunks: FakeChunk[]) {
  let generation = 1;
  const rows = new Map(chunks.map((chunk) => [chunk.chunkId, { ...chunk }]));
  const sorted = () => [...rows.values()].sort((a, b) => a.chunkId.localeCompare(b.chunkId));
  const writes: Array<{ chunkId: string; profileId: unknown }> = [];
  const storage: MemoryEmbeddingReindexDeps["storage"] = {
    memoryRecall: {
      isEmbeddingRepairChunkEligible: vi.fn(async ({ chunkId, workspaceId, content }) => {
        const row = rows.get(chunkId);
        return row?.workspaceId === workspaceId && row.content === content;
      }),
      listEmbeddingRepairPage: vi.fn(async ({ targetProfileId, after, limit }) => {
        const remaining = sorted().filter((row) => row.chunkId > (after ?? ""));
        const stale = remaining.filter((row) => row.profileId !== targetProfileId);
        const page = stale.slice(0, limit ?? 200);
        const last = page.at(-1)?.chunkId;
        return {
          chunks: page.map((row) => ({
            chunkId: row.chunkId,
            workspaceId: row.workspaceId,
            content: row.content,
            ...(row.profileId ? { profileId: row.profileId } : {}),
          })),
          hasMore: Boolean(last && remaining.some((row) => row.chunkId > last)),
          ...(last ? { after: last } : {}),
        };
      }),
      countEmbeddingProfiles: vi.fn(async ({ targetProfileId }) => {
        const all = sorted();
        const current = all.filter((row) => row.profileId === targetProfileId).length;
        return { current, stale: all.length - current, total: all.length };
      }),
      updateEmbeddingRepairChunk: vi.fn(async ({ chunkId, workspaceId, content }, vector, metadata) => {
        const row = rows.get(chunkId);
        if (row?.workspaceId !== workspaceId || row.content !== content) return false;
        rows.set(chunkId, { ...row, vector, profileId: metadata?.profileId as string | undefined });
        writes.push({ chunkId, profileId: metadata?.profileId });
        generation += 1;
        return true;
      }),
    },
  };
  return { storage, rows, writes, readGeneration: () => generation };
}

function pseudoChunks(count: number, workspaceId = "default"): FakeChunk[] {
  return Array.from({ length: count }, (_, index) => ({
    chunkId: `chunk-${String(index).padStart(4, "0")}`,
    workspaceId,
    content: `memory ${index}`,
    profileId: PSEUDO_PROFILE_ID,
  }));
}

function createService(input: {
  storage: MemoryEmbeddingReindexDeps["storage"];
  embed: MemoryEmbeddingReindexDeps["embed"];
  target: () => MemoryEmbeddingProfile | undefined;
  yieldBetweenBatches?: () => Promise<void>;
  ready?: () => boolean;
  wait?: MemoryEmbeddingReindexDeps["wait"];
}) {
  const tasks: Promise<void>[] = [];
  const wait = vi.fn(input.wait ?? (async () => {}));
  const service = new MemoryEmbeddingReindexService({
    storage: input.storage,
    embed: input.embed,
    target: input.target,
    ready: input.ready ?? (() => true),
    wait,
    registerBackgroundTask: (task) => {
      tasks.push(task);
    },
    ...(input.yieldBetweenBatches ? { yieldBetweenBatches: input.yieldBetweenBatches } : {}),
  });
  const settle = async () => {
    while (tasks.length) await tasks.shift();
  };
  return { service, settle, wait };
}

afterEach(() => {
  setMemoryEmbeddingsReindexSource(undefined);
  setEmbeddingRuntimeSource(undefined);
  setEmbeddingRemoteWorkspaceGuard(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("MemoryEmbeddingReindexService", () => {
  it("existing pseudo vectors get re-embedded", async () => {
    const fake = createFakeStorage(pseudoChunks(70));
    const embed = vi.fn(async (_input: MemoryEmbeddingReindexEmbedInput) => generated(NOMIC));
    let yields = 0;
    const { service, settle } = createService({
      storage: fake.storage,
      embed,
      target: () => NOMIC,
      yieldBetweenBatches: async () => {
        yields += 1;
      },
    });
    service.start();
    await settle();

    expect(MEMORY_EMBEDDING_REINDEX_BATCH_SIZE).toBe(32);
    expect(
      await fake.storage.memoryRecall.countEmbeddingProfiles({
        targetProfileId: NOMIC.profileId,
        targetDimensions: NOMIC.dimensions,
      }),
    ).toEqual({
      current: 70,
      stale: 0,
      total: 70,
    });
    expect(fake.storage.memoryRecall.listEmbeddingRepairPage).toHaveBeenCalledTimes(3);
    expect(yields).toBe(2);
    expect(embed).toHaveBeenCalledTimes(70);
    // Every chunk is embedded under its own workspace, so the route_local ward guard applies.
    expect(embed.mock.calls.every(([call]) => call.workspaceId === "default")).toBe(true);
    expect(service.progress()).toEqual({
      state: "idle",
      targetProfileId: NOMIC.profileId,
      current: 70,
      stale: 0,
      total: 70,
    });
  });

  it("reindex never overwrites a vector with a pseudo fallback", async () => {
    const fake = createFakeStorage(pseudoChunks(10));
    let calls = 0;
    const embed = vi.fn(async (_input: MemoryEmbeddingReindexEmbedInput) => {
      calls += 1;
      // The embedding server died: the seam degrades to a pseudo fallback on every retry of chunk 4.
      return calls >= 5 && calls <= 8 ? generated(NOMIC, "fetch failed") : generated(NOMIC);
    });
    const { service, settle, wait } = createService({ storage: fake.storage, embed, target: () => NOMIC });
    service.start();
    await settle();

    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([1_000, 4_000, 15_000]);
    expect(embed.mock.calls.slice(4, 8).map(([call]) => call.text)).toEqual(Array(4).fill("memory 4"));
    expect(fake.writes).toHaveLength(4);
    expect(fake.writes.every((write) => write.profileId === NOMIC.profileId)).toBe(true);
    expect(fake.rows.get("chunk-0004")?.profileId).toBe(PSEUDO_PROFILE_ID);
    expect(service.progress()).toMatchObject({
      state: "failed",
      lastError: "provider_error",
      targetProfileId: NOMIC.profileId,
      current: 4,
      stale: 6,
    });

    // The next start resumes from the first stale chunk; nothing else was persisted.
    service.start();
    await settle();
    expect(service.progress()).toMatchObject({ state: "idle", current: 10, stale: 0 });
    expect(embed.mock.calls.slice(8).map(([call]) => call.text)[0]).toBe("memory 4");
  });

  it("transient provider failure is retried before failing", async () => {
    const fake = createFakeStorage(pseudoChunks(10));
    let calls = 0;
    const embed = vi.fn(async (_input: MemoryEmbeddingReindexEmbedInput) => {
      calls += 1;
      // A 429 and a timeout on chunk 4, then the provider answers again.
      return calls === 5 || calls === 6 ? generated(NOMIC, "provider_error") : generated(NOMIC);
    });
    const { service, settle, wait } = createService({ storage: fake.storage, embed, target: () => NOMIC });
    service.start();
    await settle();

    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([1_000, 4_000]);
    expect(embed.mock.calls.slice(4, 7).map(([call]) => call.text)).toEqual(Array(3).fill("memory 4"));
    expect(fake.writes).toHaveLength(10);
    expect(fake.writes.every((write) => write.profileId === NOMIC.profileId)).toBe(true);
    expect(service.progress()).toMatchObject({ state: "idle", current: 10, stale: 0 });
    expect(service.progress().lastError).toBeUndefined();
  });

  it("a retry backoff is abortable: close during it stops the run without failing", async () => {
    const fake = createFakeStorage(pseudoChunks(4));
    const embed = vi.fn(async (_input: MemoryEmbeddingReindexEmbedInput) => generated(NOMIC, "timeout"));
    const { service, settle, wait } = createService({
      storage: fake.storage,
      embed,
      target: () => NOMIC,
      wait: (_ms, signal) =>
        new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    });
    service.start();
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
    await service.close();
    await settle();

    expect(embed).toHaveBeenCalledTimes(1);
    expect(fake.writes).toHaveLength(0);
    expect(service.progress().state).not.toBe("failed");
  });

  it("re-index waits while a settings candidate is uncommitted", async () => {
    const fake = createFakeStorage(pseudoChunks(6));
    let ready = true;
    const embed = vi.fn(async (_input: MemoryEmbeddingReindexEmbedInput) => {
      // A Settings save starts applying its candidate while chunk 2 is being embedded.
      if (embed.mock.calls.length === 3) ready = false;
      return generated(NOMIC);
    });
    const seen: Array<{ embeds: number; writes: number }> = [];
    const { service, settle, wait } = createService({
      storage: fake.storage,
      embed,
      target: () => NOMIC,
      ready: () => ready,
      wait: async () => {
        seen.push({ embeds: embed.mock.calls.length, writes: fake.writes.length });
        if (seen.length === 3) ready = true; // The candidate committed and the owners reconciled.
      },
    });
    service.start();
    await settle();

    // Paused for three polls: no embedding sent and no vector written, not even the one in flight.
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([1_000, 1_000, 1_000]);
    expect(seen).toEqual(Array(3).fill({ embeds: 3, writes: 2 }));
    expect(fake.writes).toHaveLength(6);
    expect(service.progress()).toMatchObject({ state: "idle", current: 6, stale: 0 });
  });

  it("does not dispatch during a Settings change that starts during storage revalidation", async () => {
    const fake = createFakeStorage(pseudoChunks(1));
    let ready = true;
    const eligible = vi.mocked(fake.storage.memoryRecall.isEmbeddingRepairChunkEligible);
    eligible.mockImplementationOnce(async () => {
      await Promise.resolve();
      ready = false;
      return true;
    });
    const embed = vi.fn(async () => generated(NOMIC));
    const { service, settle, wait } = createService({
      storage: fake.storage,
      target: () => NOMIC,
      ready: () => ready,
      embed,
      wait: async () => {
        expect(embed).not.toHaveBeenCalled();
        ready = true;
      },
    });
    service.start();
    await settle();
    expect(wait).toHaveBeenCalledOnce();
    expect(eligible).toHaveBeenCalledTimes(2);
    expect(embed).toHaveBeenCalledOnce();
  });

  it("re-index does not start before reconciliation completes", async () => {
    const fake = createFakeStorage(pseudoChunks(3));
    const embed = vi.fn(async (_input: MemoryEmbeddingReindexEmbedInput) => generated(NOMIC));
    let ready = false;
    let release: (() => void) | undefined;
    const { service, settle, wait } = createService({
      storage: fake.storage,
      embed,
      target: () => NOMIC,
      ready: () => ready,
      wait: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    service.start();
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));

    expect(fake.storage.memoryRecall.countEmbeddingProfiles).not.toHaveBeenCalled();
    expect(fake.storage.memoryRecall.listEmbeddingRepairPage).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(service.progress().state).toBe("idle");
    expect(service.isReindexing(NOMIC.profileId)).toBe(false);

    ready = true;
    release?.();
    await settle();
    expect(service.progress()).toMatchObject({ state: "idle", current: 3, stale: 0 });
  });

  it("re-index resumes once ready", async () => {
    const fake = createFakeStorage(pseudoChunks(40));
    let ready = true;
    let polls = 0;
    const { service, settle } = createService({
      storage: fake.storage,
      embed: vi.fn(async (_input: MemoryEmbeddingReindexEmbedInput) => generated(NOMIC)),
      target: () => NOMIC,
      ready: () => ready,
      // A config transaction opens between the two pages and stays open for five polls.
      yieldBetweenBatches: async () => {
        ready = false;
      },
      wait: async () => {
        polls += 1;
        if (polls === 5) ready = true;
      },
    });
    service.start();
    await settle();

    expect(polls).toBe(5);
    expect(fake.writes).toHaveLength(40);
    expect(service.progress()).toMatchObject({ state: "idle", current: 40, stale: 0 });
    expect(service.progress().lastError).toBeUndefined();
  });

  it("skips route_local-warded chunks without sending or failing the run", async () => {
    const fake = createFakeStorage([
      ...pseudoChunks(2),
      ...pseudoChunks(1, "private").map((chunk) => ({
        ...chunk,
        chunkId: "chunk-private",
      })),
    ]);
    const embed = vi.fn(async ({ workspaceId }: { workspaceId: string }) =>
      workspaceId === "private" ? generated(NOMIC, "route_local_ward") : generated(NOMIC),
    );
    const { service, settle } = createService({ storage: fake.storage, embed, target: () => NOMIC });
    service.start();
    await settle();
    expect(fake.rows.get("chunk-private")?.profileId).toBe(PSEUDO_PROFILE_ID);
    expect(service.progress()).toMatchObject({ state: "idle", current: 2, stale: 1, total: 3 });
  });

  it("is a no-op while the target is pseudo, and stops when the provider goes back to off", async () => {
    const fake = createFakeStorage(pseudoChunks(40));
    let target: MemoryEmbeddingProfile = PSEUDO;
    const embed = vi.fn(async (_input: MemoryEmbeddingReindexEmbedInput) => {
      // The operator turns embeddings off while the first batch runs.
      if (embed.mock.calls.length === 3) target = PSEUDO;
      return generated(NOMIC);
    });
    const { service, settle } = createService({ storage: fake.storage, embed, target: () => target });
    service.start();
    await settle();
    expect(embed).not.toHaveBeenCalled();
    expect(service.progress()).toEqual({ state: "idle", current: 0, stale: 0, total: 0 });

    target = NOMIC;
    service.start();
    await settle();
    expect(fake.writes).toHaveLength(2);
    expect(service.progress()).toEqual({ state: "idle", current: 0, stale: 0, total: 0 });
  });

  it("close stops the run between chunks and never writes after shutdown", async () => {
    const fake = createFakeStorage(pseudoChunks(40));
    let release: (() => void) | undefined;
    const embed = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<GeneratedEmbedding>((resolve, reject) => {
          if (embed.mock.calls.length < 3) {
            resolve(generated(NOMIC));
            return;
          }
          release = () => resolve(generated(NOMIC));
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const { service, settle } = createService({ storage: fake.storage, embed, target: () => NOMIC });
    service.start();
    await vi.waitFor(() => expect(embed).toHaveBeenCalledTimes(3));
    expect(service.isReindexing(NOMIC.profileId)).toBe(true);
    await service.close();
    expect(service.progress().state).toBe("idle");
    expect(service.isReindexing(NOMIC.profileId)).toBe(false);
    release?.();
    await settle();
    expect(fake.writes).toHaveLength(2);
    service.start();
    await settle();
    expect(embed).toHaveBeenCalledTimes(3);
  });

  it("a nudge embeds a chunk saved behind a running pass, and starts a pass when idle", async () => {
    const fake = createFakeStorage(pseudoChunks(2));
    let release: (() => void) | undefined;
    const embed = vi.fn(
      (input: MemoryEmbeddingReindexEmbedInput) =>
        new Promise<GeneratedEmbedding>((resolve) => {
          if (input.text === "memory 1" && !release) release = () => resolve(generated(NOMIC));
          else resolve(generated(NOMIC));
        }),
    );
    const { service, settle } = createService({ storage: fake.storage, embed, target: () => NOMIC });
    service.start();
    await vi.waitFor(() => expect(release).toBeDefined());
    // A learning saved now sorts behind the pass's page cursor.
    fake.rows.set("chunk-00005", { chunkId: "chunk-00005", workspaceId: "default", content: "Our puppy is Biscuit." });
    service.nudge();
    release!();
    await settle();
    expect(fake.writes.map((write) => write.chunkId)).toContain("chunk-00005");

    fake.rows.set("chunk-9999", { chunkId: "chunk-9999", workspaceId: "default", content: "Saved while idle." });
    service.nudge();
    await settle();
    expect(fake.writes.map((write) => write.chunkId)).toContain("chunk-9999");
  });

  it("never sends a chunk whose record was forgotten after its page was read", async () => {
    const fake = createFakeStorage(pseudoChunks(3));
    const forgotten = new Set<string>();
    const storage = {
      ...fake.storage,
      memoryRecall: {
        ...fake.storage.memoryRecall,
        isEmbeddingRepairChunkEligible: vi.fn(async ({ chunkId }: { chunkId: string }) => !forgotten.has(chunkId)),
      },
    };
    const embed = vi.fn(async (input: MemoryEmbeddingReindexEmbedInput) => {
      // The operator forgets the second record while the first is being embedded.
      if (input.text === "memory 0") forgotten.add("chunk-0001");
      return generated(NOMIC);
    });
    const { service, settle } = createService({ storage, embed, target: () => NOMIC });
    service.start();
    await settle();
    expect(embed.mock.calls.map(([input]) => input.text)).toEqual(["memory 0", "memory 2"]);
    expect(fake.writes.map((write) => write.chunkId)).toEqual(["chunk-0000", "chunk-0002"]);
  });

  it("skips stale workspace and content snapshots before dispatch", async () => {
    const fake = createFakeStorage(pseudoChunks(3));
    const embed = vi.fn(async ({ text }: MemoryEmbeddingReindexEmbedInput) => {
      if (text === "memory 0") {
        fake.rows.get("chunk-0001")!.workspaceId = "moved";
        fake.rows.get("chunk-0002")!.content = "edited";
      }
      return generated(NOMIC);
    });
    const { service, settle } = createService({ storage: fake.storage, embed, target: () => NOMIC });
    service.start();
    await settle();
    expect(embed.mock.calls.map(([input]) => input.text)).toEqual(["memory 0"]);
    expect(fake.writes.map((write) => write.chunkId)).toEqual(["chunk-0000"]);
  });

  it("does not stamp an edited chunk as current when the provider returns its old vector", async () => {
    const fake = createFakeStorage(pseudoChunks(1));
    const embed = vi.fn(async () => {
      fake.rows.get("chunk-0000")!.content = "changed during the provider call";
      return generated(NOMIC);
    });
    const { service, settle } = createService({ storage: fake.storage, embed, target: () => NOMIC });
    service.start();
    await settle();
    expect(embed).toHaveBeenCalledOnce();
    expect(fake.writes).toEqual([]);
    expect(service.progress()).toMatchObject({ current: 0, stale: 1, total: 1 });
  });

  it("backfills vector chunks for older learnings before counting, then embeds them", async () => {
    const fake = createFakeStorage([]);
    let pending = 2;
    const backfill = vi.fn(async () => {
      if (pending === 0) return 0;
      pending -= 1;
      const id = `learning-chunk-${pending}`;
      fake.rows.set(id, { chunkId: id, workspaceId: "default", content: `saved fact ${pending}` });
      return 1;
    });
    const storage = {
      ...fake.storage,
      memoryRecall: { ...fake.storage.memoryRecall, backfillLearningVectorArtifacts: backfill },
    };
    const embed = vi.fn(async () => generated(NOMIC));
    const yieldBetweenBatches = vi.fn(async () => {
      expect(embed).not.toHaveBeenCalled();
    });
    const { service, settle } = createService({ storage, embed, target: () => NOMIC, yieldBetweenBatches });
    service.start();
    await settle();
    expect(backfill).toHaveBeenCalledTimes(3);
    expect(yieldBetweenBatches).toHaveBeenCalledTimes(2);
    expect(fake.writes.map((write) => write.chunkId).sort()).toEqual(["learning-chunk-0", "learning-chunk-1"]);
  });

  it("switching models never mixes profiles in one search", async () => {
    const fake = createFakeStorage(pseudoChunks(40));
    let target = NOMIC;
    let openGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const embed = vi.fn(async (_input: MemoryEmbeddingReindexEmbedInput) => {
      const profile = target;
      // The operator switches models while the 10th nomic vector is in flight.
      if (embed.mock.calls.length === 10) target = BGE;
      // Hold the bge pass mid-run so the search below sees it running.
      if (embed.mock.calls.length === 15) await gate;
      return generated(profile);
    });
    const { service, settle } = createService({ storage: fake.storage, embed, target: () => target });
    const semanticStatuses: string[] = [];
    const semantic = new MemoryCorpusSemanticService({
      repository: {
        listVectorPage: vi.fn(async () => ({
          entries: [...fake.rows.values()]
            .filter((row) => row.vector)
            .map((row) => ({
              sourceType: "knowledge_chunk" as const,
              sourceRef: row.chunkId,
              vectorRef: row.chunkId,
              vector: row.vector!,
              metadata: { provider: "llamacpp", profileId: row.profileId },
            })),
          hasMore: false,
        })),
        getEligibleSources: vi.fn(async () => []),
        readGeneration: vi.fn(async () => fake.readGeneration()),
      },
    });
    const lexical = {
      hits: [],
      coverage: {
        generation: fake.readGeneration(),
        lexicalStatus: "ready" as const,
        semanticStatus: "unavailable" as const,
        indexedCount: 40,
        unindexedCount: 0,
        reason: "",
      },
    };
    const query = (profile: MemoryEmbeddingProfile) => ({
      workspaceId: "default",
      sessionId: "dm",
      query: "dog",
      queryEmbedding: { values: new Array(profile.dimensions).fill(0.01), profile },
    });

    // The Gateway registers the installed re-index's progress; semantic search reads it.
    setMemoryEmbeddingsReindexSource(() => service.progress());
    service.start();
    await vi.waitFor(() => expect(embed).toHaveBeenCalledTimes(15));
    const during = await semantic.augment(query(BGE), {
      ...lexical,
      coverage: { ...lexical.coverage, generation: fake.readGeneration() },
    });
    semanticStatuses.push(during.coverage.semanticStatus);
    openGate?.();
    await settle();

    // The run restarted for the new target: every stored vector carries bge, none carries nomic.
    expect(service.progress()).toMatchObject({ state: "idle", targetProfileId: BGE.profileId, stale: 0, current: 40 });
    expect([...fake.rows.values()].every((row) => row.profileId === BGE.profileId)).toBe(true);
    expect(fake.writes.some((write) => write.profileId === NOMIC.profileId)).toBe(true);
    expect(semanticStatuses).toEqual(["building"]);
    // Word match keeps working meanwhile: the lexical hits and status are untouched.
    expect(during.coverage.lexicalStatus).toBe("ready");
    expect(service.isReindexing(BGE.profileId)).toBe(false);
    await semantic.close();
  });

  it("progress appears in retrievalStatus", async () => {
    const progress: MemoryEmbeddingsReindexProgress = {
      state: "running",
      targetProfileId: NOMIC.profileId,
      current: 12,
      stale: 58,
      total: 70,
    };
    setMemoryEmbeddingsReindexSource(() => progress);
    const status = readMemoryEmbeddingsStatus({ config: { assistant: { memory: {} } }, env: {} });
    expect(status.reindex).toEqual(progress);
    expect(status.reindex).not.toBe(progress);
    setMemoryEmbeddingsReindexSource(undefined);
    expect(readMemoryEmbeddingsStatus({ config: { assistant: { memory: {} } }, env: {} }).reindex).toEqual({
      state: "idle",
      current: 0,
      stale: 0,
      total: 0,
    });
  });
});

describe("installMemoryEmbeddingReindex", () => {
  it("boot resumes the re-index after the runtime, shutdown stops it first and unregisters its progress", async () => {
    const config = {
      assistant: {
        memory: {
          embeddings: {
            provider: "local" as const,
            url: "http://127.0.0.1:18090/embedding",
            model: "fixture",
            dimensions: 8,
          },
        },
      },
    };
    applyMemoryEmbeddingsRuntime({ config, env: {} });
    const order: string[] = [];
    const countEmbeddingProfiles = vi.fn(async () => {
      order.push("count");
      return { current: 3, stale: 0, total: 3 };
    });
    let foreground = true;
    const active = vi.fn(() => foreground);
    const lifecycle = installMemoryEmbeddingReindex(
      {
        storage: {
          memoryRecall: {
            countEmbeddingProfiles,
            listEmbeddingRepairPage: vi.fn(),
            isEmbeddingRepairChunkEligible: vi.fn(),
            updateEmbeddingRepairChunk: vi.fn(),
          },
        } as never,
        llmService: { prepareScopedModelUsageDispatch: vi.fn() } as never,
        memoryEmbeddingRuntime: {
          acquireBoundLease: vi.fn(),
          init: vi.fn(async () => {
            order.push("runtime.init");
          }),
          close: vi.fn(async () => {
            order.push("runtime.close");
          }),
        },
      },
      () => true,
      active,
    );
    await lifecycle.init();
    await vi.waitFor(() => expect(active).toHaveBeenCalled());
    expect(countEmbeddingProfiles).not.toHaveBeenCalled();
    foreground = false;
    const targetProfileId = "llamacpp:fixture:8:goatcitadel-embedding-v1";
    await vi.waitFor(
      () =>
        expect(readMemoryEmbeddingsStatus({ config, env: {} }).reindex).toEqual({
          state: "idle",
          targetProfileId,
          current: 3,
          stale: 0,
          total: 3,
        }),
      { timeout: 4000 },
    );
    expect(countEmbeddingProfiles).toHaveBeenCalledWith({ targetProfileId, targetDimensions: 8 });
    await lifecycle.close();
    expect(order).toEqual(["runtime.init", "count", "runtime.close"]);
    expect(readMemoryEmbeddingsStatus({ config, env: {} }).reindex).toEqual({
      state: "idle",
      current: 0,
      stale: 0,
      total: 0,
    });
  });

  /** The installed re-index on the real embedding seam: only the HTTP server, usage store and lease are fakes. */
  function installOnRealSeam(provider: "remote" | "llamacpp") {
    vi.stubEnv("GOATCITADEL_EMBEDDINGS_PROVIDER", provider);
    vi.stubEnv("GOATCITADEL_EMBEDDINGS_URL", "http://127.0.0.1:18090/embedding");
    vi.stubEnv("GOATCITADEL_EMBEDDINGS_MODEL", "fixture");
    vi.stubEnv("GOATCITADEL_EMBEDDINGS_DIMENSIONS", "8");
    const fake = createFakeStorage(pseudoChunks(3));
    const sent: string[] = [];
    const hooks: { onGuard?: () => void; onLease?: () => void; onReserve?: () => void; onRequest?: () => void } = {};
    const usage = { reserved: 0, abandoned: 0, succeeded: 0, failed: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { content?: string; input?: string };
        sent.push(body.content ?? body.input ?? "");
        hooks.onRequest?.();
        const embedding = new Array(8).fill(0.5);
        return Response.json({ embedding, data: [{ embedding }] });
      }),
    );
    setEmbeddingRemoteWorkspaceGuard(async () => {
      hooks.onGuard?.();
      return true;
    });
    const attempt = {
      eventId: "usage",
      observe: () => {},
      observeNormalized: () => {},
      succeed: async () => {
        usage.succeeded += 1;
        return { eventId: "usage" };
      },
      fail: async () => {
        usage.failed += 1;
        return { eventId: "usage" };
      },
      cancel: async () => ({ eventId: "usage" }),
    };
    const lifecycle = installMemoryEmbeddingReindex(
      {
        storage: fake.storage,
        llmService: {
          prepareScopedModelUsageDispatch: async () => {
            usage.reserved += 1;
            hooks.onReserve?.();
            return {
              eventId: "usage",
              accept: async () => attempt,
              abandon: async () => {
                usage.abandoned += 1;
              },
              markDispatchUnknown: async () => {},
            };
          },
        } as never,
        memoryEmbeddingRuntime: {
          acquireBoundLease: async () => {
            hooks.onLease?.();
            return { release: () => {} } as never;
          },
          init: async () => {},
          close: async () => {},
        },
      },
      () => true,
    );
    return { fake, sent, hooks, usage, lifecycle };
  }

  it.each([
    ["remote", "onGuard"],
    ["remote", "onReserve"],
    ["llamacpp", "onLease"],
    ["llamacpp", "onReserve"],
  ] as const)("never sends a record forgotten between its check and the %s request (%s)", async (provider, hook) => {
    const { fake, sent, hooks, usage, lifecycle } = installOnRealSeam(provider);
    let calls = 0;
    hooks[hook] = () => {
      calls += 1;
      // The operator forgets the second record after it passed the re-index's own check.
      if (calls === 2) fake.rows.delete("chunk-0001");
    };
    await lifecycle.init();
    await vi.waitFor(() => expect(lifecycle.reindex.progress()).toMatchObject({ state: "idle", total: 2 }));

    expect(sent).toEqual(["memory 0", "memory 2"]);
    expect(fake.writes.map((write) => write.chunkId)).toEqual(["chunk-0000", "chunk-0002"]);
    expect(lifecycle.reindex.progress()).toMatchObject({ current: 2, stale: 0 });
    expect(usage).toEqual({ reserved: 3, abandoned: 1, succeeded: 2, failed: 0 });
    await lifecycle.close();
  });

  it("saves no vector for a record forgotten while its request is in flight", async () => {
    const { fake, sent, hooks, lifecycle } = installOnRealSeam("remote");
    hooks.onRequest = () => {
      if (sent.length === 2) fake.rows.delete("chunk-0001");
    };
    await lifecycle.init();
    await vi.waitFor(() => expect(lifecycle.reindex.progress()).toMatchObject({ state: "idle", total: 2 }));

    // A request already on the wire cannot be recalled; its answer is dropped.
    expect(sent).toEqual(["memory 0", "memory 1", "memory 2"]);
    expect(fake.writes.map((write) => write.chunkId)).toEqual(["chunk-0000", "chunk-0002"]);
    await lifecycle.close();
  });

  it("stops the run, without sending, when the last check before dispatch cannot be read", async () => {
    const { fake, sent, usage, lifecycle } = installOnRealSeam("remote");
    const eligible = vi.mocked(fake.storage.memoryRecall.isEmbeddingRepairChunkEligible);
    eligible.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("storage read failed"));
    await lifecycle.init();
    await vi.waitFor(() => expect(lifecycle.reindex.progress().state).toBe("failed"));

    expect(sent).toEqual([]);
    expect(fake.writes).toEqual([]);
    expect(usage).toMatchObject({ reserved: 1, abandoned: 1 });
    await lifecycle.close();
  });

  it("re-index target follows the launched embedding model", async () => {
    // No memory model: the managed server launches assistant.llamaCpp.embedding.modelId (bge).
    const config = {
      assistant: {
        memory: { embeddings: { provider: "local" as const } },
        llamaCpp: { embedding: { modelId: "bge-small-en-v1.5-q8_0" } },
      },
    };
    setMemoryEmbeddingsLocalServerSource(() => ({ baseUrl: "http://127.0.0.1:18081", state: { state: "running" } }));
    try {
      applyMemoryEmbeddingsRuntime({ config, env: {} });
      const countEmbeddingProfiles = vi.fn(async () => ({ current: 0, stale: 0, total: 0 }));
      const lifecycle = installMemoryEmbeddingReindex(
        {
          storage: {
            memoryRecall: {
              countEmbeddingProfiles,
              listEmbeddingRepairPage: vi.fn(),
              isEmbeddingRepairChunkEligible: vi.fn(),
              updateEmbeddingRepairChunk: vi.fn(),
            },
          } as never,
          llmService: { prepareScopedModelUsageDispatch: vi.fn() } as never,
          memoryEmbeddingRuntime: {
            acquireBoundLease: vi.fn(),
            init: vi.fn(async () => {}),
            close: vi.fn(async () => {}),
          },
        },
        () => true,
      );
      await lifecycle.init();
      await vi.waitFor(() =>
        expect(countEmbeddingProfiles).toHaveBeenCalledWith({
          targetProfileId: BGE.profileId,
          targetDimensions: BGE.dimensions,
        }),
      );
      await lifecycle.close();
    } finally {
      setMemoryEmbeddingsLocalServerSource(undefined);
    }
  });
});
