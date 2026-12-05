/**
 * Manual, opt-in recall-quality check for the local embedding models (F1, O2).
 * It is skipped unless GOATCITADEL_RECALL_QUALITY_SERVERS is set, so ordinary
 * test runs and CI never reach a model server.
 *
 * It runs the 20 paraphrase pairs in `memory-recall-quality.fixture.ts` through
 * `MemoryContextService.compose` against each running embedding server and
 * reports mean reciprocal rank (MRR). The corpus is every pair's memory plus its
 * word-overlap distractors. A memory that is not cited counts as rank 0.
 *
 * Before running it, start one llama-server per catalog model yourself, with the
 * pinned GGUF files you have already downloaded, for example:
 *
 *   llama-server -m <nomic-embed-text-v1.5.Q8_0.gguf> --embedding --pooling mean -c 2048 -b 2048 -ub 2048 -np 1 --host 127.0.0.1 --port 18081
 *   llama-server -m <bge-small-en-v1.5-q8_0.gguf> --embedding --pooling cls -c 512 -b 512 -ub 512 -np 1 --host 127.0.0.1 --port 18082
 *
 * Then, from the repository root in PowerShell:
 *
 *   $env:NODE_OPTIONS = '--no-experimental-webstorage'
 *   $env:GOATCITADEL_RECALL_QUALITY_SERVERS = 'nomic-embed-text-v1.5-q8_0=http://127.0.0.1:18081/embedding,bge-small-en-v1.5-q8_0=http://127.0.0.1:18082/embedding'
 *   pnpm --filter @goatcitadel/gateway exec vitest run src/services/memory-recall-quality.manual.test.ts --maxWorkers=1
 *
 * Each entry is `<catalog model id>=<loopback /embedding URL>`. Set
 * GOATCITADEL_RECALL_QUALITY_OUT to a file path to also write the results as JSON.
 * Record both MRR values in the PR body. Keep nomic unless bge-small is more
 * than 0.05 MRR higher.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { MemoryItemRecord } from "@goatcitadel/contracts";
import { generateEmbedding, setEmbeddingRuntimeSource } from "@goatcitadel/policy-engine";
import { MemoryContextService } from "./memory-context-service.js";
import { findMemoryEmbeddingModel } from "./memory-embedding-model-catalog.js";
import { MEMORY_RECALL_QUALITY_PAIRS, meanReciprocalRank } from "./memory-recall-quality.fixture.js";

const SERVERS_ENV = "GOATCITADEL_RECALL_QUALITY_SERVERS";
const OUT_ENV = "GOATCITADEL_RECALL_QUALITY_OUT";
const MRR_MARGIN = 0.05;

interface ServerUnderTest {
  modelId: string;
  url: string;
}

interface ModelResult {
  modelId: string;
  mrr: number;
  ranks: Record<string, number | null>;
}

const servers = parseServers(process.env[SERVERS_ENV]);
const results: ModelResult[] = [];
const tempRoots: string[] = [];

describe.skipIf(servers.length === 0)("memory recall quality (manual, opt-in)", () => {
  afterAll(async () => {
    setEmbeddingRuntimeSource(undefined);
    for (const root of tempRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
    if (results.length === 0) return;
    const report = { generatedAt: new Date().toISOString(), results, recommendation: recommend(results) };
    console.info(JSON.stringify(report, null, 2));
    const out = process.env[OUT_ENV];
    if (out) await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  });

  for (const server of servers) {
    it(`reports MRR for ${server.modelId}`, async () => {
      results.push(await measure(server));
    }, 600_000);
  }
});

async function measure(server: ServerUnderTest): Promise<ModelResult> {
  const entry = findMemoryEmbeddingModel(server.modelId);
  if (!entry) throw new Error(`${server.modelId} is not in the memory embedding model catalog.`);
  setEmbeddingRuntimeSource({
    provider: "llamacpp",
    url: server.url,
    modelId: entry.id,
    dimensions: entry.dimensions,
    ...(entry.queryPrefix ? { queryPrefix: entry.queryPrefix } : {}),
    ...(entry.documentPrefix ? { documentPrefix: entry.documentPrefix } : {}),
  });
  const items = await embedCorpus();
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-recall-quality-"));
  tempRoots.push(rootDir);
  await fs.mkdir(path.join(rootDir, "workspace"), { recursive: true });
  const service = new MemoryContextService(
    createStorage(items) as never,
    createFailingDistiller() as never,
    createConfig(rootDir) as never,
    async () => undefined,
  );
  const ranks: Record<string, number | null> = {};
  for (const pair of MEMORY_RECALL_QUALITY_PAIRS) {
    let queryEmbeddedByModel = false;
    const pack = await service.compose(
      {
        scope: "chat",
        workspaceId: "default",
        sessionId: "recall-quality",
        prompt: pair.query,
        forceRefresh: true,
      },
      undefined,
      (diagnostics) => {
        queryEmbeddedByModel = diagnostics.embeddingProviderIsReal;
      },
    );
    if (!queryEmbeddedByModel) {
      // Without a model query vector the pack ranks by word match; that is not a measurement of the model.
      throw new Error(`The embedding server did not embed the query for "${pair.id}"; check that it is still running.`);
    }
    const order = pack.citations.filter((citation) => citation.sourceType === "memory_item");
    const index = order.findIndex((citation) => citation.sourceRef === `${pair.id}:memory`);
    ranks[pair.id] = index >= 0 ? index + 1 : null;
  }
  const mrr = meanReciprocalRank(Object.values(ranks).map((rank) => rank ?? undefined));
  expect(Number.isFinite(mrr)).toBe(true);
  return { modelId: entry.id, mrr: Number(mrr.toFixed(4)), ranks };
}

async function embedCorpus(): Promise<MemoryItemRecord[]> {
  const texts = MEMORY_RECALL_QUALITY_PAIRS.flatMap((pair) => [
    { itemId: `${pair.id}:memory`, text: pair.memory },
    ...pair.distractors.map((text, index) => ({ itemId: `${pair.id}:distractor-${index + 1}`, text })),
  ]);
  const items: MemoryItemRecord[] = [];
  for (const { itemId, text } of texts) {
    const generated = await generateEmbedding(text, new Date(), undefined, { purpose: "memory_write" });
    if (generated.profile.provider !== "llamacpp") {
      // A pseudo fallback would measure a hash, not the model.
      throw new Error(
        `The embedding server did not answer for "${itemId}" (${generated.profile.fallbackReason ?? "no reason"}); check that it is running.`,
      );
    }
    items.push({
      itemId,
      namespace: "workspace/default",
      title: itemId,
      content: text,
      metadata: { embedding: generated.embedding },
      pinned: false,
      status: "active",
      lifecycleState: "active",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    } as MemoryItemRecord);
  }
  return items;
}

function recommend(all: readonly ModelResult[]): string {
  const nomic = all.find((result) => result.modelId.startsWith("nomic-"));
  const bge = all.find((result) => result.modelId.startsWith("bge-small-"));
  if (!nomic || !bge) return "Run both catalog models to compare them.";
  return bge.mrr - nomic.mrr > MRR_MARGIN
    ? `bge-small beats nomic by more than ${MRR_MARGIN} MRR; raise it with the owner before changing the default.`
    : "Keep nomic as the default.";
}

function parseServers(raw: string | undefined): ServerUnderTest[] {
  if (!raw?.trim()) return [];
  return raw.split(",").map((part) => {
    const separator = part.indexOf("=");
    const modelId = part.slice(0, separator).trim();
    const url = part.slice(separator + 1).trim();
    if (separator <= 0 || !url) throw new Error(`${SERVERS_ENV} entries must be <model id>=<url>.`);
    return { modelId, url };
  });
}

function createFailingDistiller() {
  // No chat model: the distiller fails and compose returns the ranked candidates in rank order.
  return {
    getRuntimeConfig: () => ({
      activeProviderId: "openai",
      activeModel: "unused",
      providers: [{ providerId: "openai", apiStyle: "openai-chat-completions" }],
    }),
    chatCompletions: async () => {
      throw new Error("recall-quality check runs without a distiller");
    },
  };
}

function createConfig(rootDir: string): Record<string, unknown> {
  return {
    rootDir,
    assistant: {
      workspaceDir: "workspace",
      memory: {
        enabled: true,
        qmd: {
          enabled: true,
          maxContextTokens: 4_000,
          minPromptChars: 12,
          cacheTtlSeconds: 0,
          maxTranscriptEvents: 0,
          maxMemoryFiles: 0,
          maxBytesPerFile: 8_000,
          allowedExtensions: [".md"],
          distiller: { fallbackCheapModel: "unused", timeoutMs: 1_000 },
        },
      },
    },
    toolPolicy: { sandbox: { writeJailRoots: [path.join(rootDir, "workspace")] } },
  };
}

function createStorage(items: readonly MemoryItemRecord[]) {
  const hits = items.map((item) => ({
    sourceType: "memory_item" as const,
    sourceRef: item.itemId,
    sourceHash: createHash("sha256").update(JSON.stringify(item)).digest("hex"),
    workspaceId: "default",
    title: item.title,
    namespace: item.namespace,
    snippet: item.content,
    metadata: item.metadata,
    pinned: item.pinned,
    updatedAt: item.updatedAt,
    lexicalScore: 0,
    trustLevel: "trusted_workspace" as const,
  }));
  const contexts: Array<Record<string, unknown>> = [];
  return {
    memoryRecall: {
      listEligibleMemoryItemSources: async () => hits,
      getEligibleSources: async ({ sources }: { sources: Array<{ sourceRef: string }> }) =>
        hits.filter((hit) => sources.some((source) => source.sourceRef === hit.sourceRef)),
    },
    sessions: { getBySessionId: async (sessionId: string) => ({ sessionId, kind: "dm" }) },
    chatSessionMeta: { get: async (sessionId: string) => ({ sessionId, workspaceId: "default" }) },
    memoryContexts: {
      upsert(input: Record<string, unknown>) {
        const context = { ...input, contextId: `ctx-${contexts.length + 1}`, createdAt: new Date().toISOString() };
        contexts.push(context);
        return context;
      },
      findFreshByCacheKey: () => undefined,
      get: (contextId: string) => contexts.find((context) => context.contextId === contextId),
      listRecent: () => [],
      listByRun: () => [],
    },
    memoryQmdRuns: { append: () => undefined, list: () => [] },
    transcripts: {
      async read() {
        const error = new Error("no transcript") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      },
    },
    chatDelegationSteps: { listByRun: () => [] },
    memoryMaintenance: { listActiveMemoryItems: () => items },
  };
}
