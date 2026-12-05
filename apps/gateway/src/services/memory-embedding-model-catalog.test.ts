import { describe, expect, it } from "vitest";
import { MEMORY_EMBEDDING_MODEL_DOWNLOADS, SMALLER_MEMORY_EMBEDDING_MODEL_ID } from "@goatcitadel/contracts";
import {
  DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
  EXTERNAL_LOCAL_EMBEDDING_MODEL_ID,
  MEMORY_EMBEDDING_MODEL_CATALOG,
  resolveEffectiveLocalEmbeddingProfile,
  resolveManagedEmbeddingModelId,
} from "./memory-embedding-model-catalog.js";

const BGE = "bge-small-en-v1.5-q8_0";

describe("MEMORY_EMBEDDING_MODEL_DOWNLOADS", () => {
  it("Settings' download summaries match the pinned catalog exactly", () => {
    expect(SMALLER_MEMORY_EMBEDDING_MODEL_ID).toBe(BGE);
    expect(
      MEMORY_EMBEDDING_MODEL_DOWNLOADS.map(({ id, file, sizeBytes, sha256, dimensions }) => ({
        id,
        file,
        sizeBytes,
        sha256,
        dimensions,
      })),
    ).toEqual(
      [...MEMORY_EMBEDDING_MODEL_CATALOG.values()].map(({ id, file, sizeBytes, sha256, dimensions }) => ({
        id,
        file,
        sizeBytes,
        sha256,
        dimensions,
      })),
    );
  });
});

describe("resolveEffectiveLocalEmbeddingProfile", () => {
  it("the managed server and the profile follow assistant.llamaCpp.embedding.modelId when memory names no model", () => {
    const memory = { provider: "local" as const };
    const embedding = { modelId: BGE };
    expect(resolveManagedEmbeddingModelId(memory, embedding)).toBe(BGE);
    expect(resolveEffectiveLocalEmbeddingProfile(memory, embedding)).toMatchObject({
      managed: true,
      modelId: BGE,
      dimensions: 384,
    });
    expect(resolveEffectiveLocalEmbeddingProfile(memory, embedding).queryPrefix).toBeUndefined();
  });

  it("an explicit memory model wins for the managed server, with the catalog dimensions and prefixes", () => {
    const memory = { provider: "local" as const, model: DEFAULT_MEMORY_EMBEDDING_MODEL_ID, dimensions: 384 };
    expect(resolveManagedEmbeddingModelId(memory, { modelId: BGE })).toBe(DEFAULT_MEMORY_EMBEDDING_MODEL_ID);
    expect(resolveEffectiveLocalEmbeddingProfile(memory, { modelId: BGE })).toMatchObject({
      modelId: DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
      dimensions: 768,
      queryPrefix: "search_query: ",
      documentPrefix: "search_document: ",
    });
  });

  it("defaults to nomic with no llama.cpp embedding setting", () => {
    expect(resolveEffectiveLocalEmbeddingProfile({ provider: "local" }, undefined)).toMatchObject({
      modelId: DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
      dimensions: 768,
    });
  });

  it("an operator-run server keeps the saved model and dimensions, and the managed server ignores its model", () => {
    const memory = { provider: "local" as const, url: "http://127.0.0.1:8090/embedding", dimensions: 8 };
    expect(resolveEffectiveLocalEmbeddingProfile(memory, { modelId: BGE })).toEqual({
      managed: false,
      modelId: EXTERNAL_LOCAL_EMBEDDING_MODEL_ID,
      dimensions: 8,
    });
    expect(resolveManagedEmbeddingModelId(memory, { modelId: BGE })).toBe(BGE);
  });
});
