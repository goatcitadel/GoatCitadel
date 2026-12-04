import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEmbeddingsConfig } from "@goatcitadel/contracts";
import { getEmbeddingRuntimeSource, setEmbeddingRuntimeSource } from "@goatcitadel/policy-engine";
import { applyMemoryEmbeddingsRuntime, resolveMemoryEmbeddingsRuntime } from "./memory-embeddings-runtime.js";

function withEmbeddings(embeddings: MemoryEmbeddingsConfig | undefined) {
  return { assistant: { memory: { embeddings } } };
}

afterEach(() => {
  setEmbeddingRuntimeSource(undefined);
});

describe("resolveMemoryEmbeddingsRuntime", () => {
  it("remote embeddings refuse without opt-in", () => {
    const { source, status } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({
        provider: "remote",
        url: "https://api.example.com/v1/embeddings",
        model: "m",
        dimensions: 8,
      }),
      env: {},
    });
    expect(source).toBeUndefined();
    expect(status).toMatchObject({
      configuredProvider: "remote",
      effectiveProvider: "pseudo",
      matchMode: "word_match_only",
      reason: "remote_not_opted_in",
    });
  });

  it("status reports word-match-only on pseudo", () => {
    for (const provider of ["off", "local"] as const) {
      // local with no model downloaded and no managed server yet
      expect(resolveMemoryEmbeddingsRuntime({ config: withEmbeddings({ provider }), env: {} }).status.matchMode).toBe(
        "word_match_only",
      );
    }
    expect(
      resolveMemoryEmbeddingsRuntime({ config: withEmbeddings({ provider: "off" }), env: {} }).status,
    ).toMatchObject({ configuredProvider: "off", effectiveProvider: "pseudo", reason: "off", source: "default" });
    expect(
      resolveMemoryEmbeddingsRuntime({ config: withEmbeddings({ provider: "local" }), env: {} }).status,
    ).toMatchObject({
      configuredProvider: "local",
      effectiveProvider: "pseudo",
      reason: "model_missing",
      source: "settings",
    });
  });

  it("treats a missing embeddings setting as off", () => {
    expect(resolveMemoryEmbeddingsRuntime({ config: withEmbeddings(undefined), env: {} }).status).toMatchObject({
      configuredProvider: "off",
      matchMode: "word_match_only",
      reason: "off",
    });
  });

  it("maps local with an external url onto llama.cpp meaning search", () => {
    const { source, status } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({
        provider: "local",
        url: "http://127.0.0.1:8090/embedding",
        model: "my-embedder",
        dimensions: 384,
      }),
      env: {},
    });
    expect(source).toEqual({
      provider: "llamacpp",
      url: "http://127.0.0.1:8090/embedding",
      modelId: "my-embedder",
      dimensions: 384,
    });
    expect(status).toMatchObject({
      effectiveProvider: "llamacpp",
      matchMode: "meaning",
      source: "settings",
      modelId: "my-embedder",
      dimensions: 384,
    });
    expect(status.reason).toBeUndefined();
  });

  it("applies nomic prefixes for the nomic catalog model on an external server", () => {
    const { source } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({
        provider: "local",
        url: "http://127.0.0.1:8090/embedding",
        model: "nomic-embed-text-v1.5-q8_0",
        dimensions: 768,
      }),
      env: {},
    });
    expect(source).toMatchObject({ queryPrefix: "search_query: ", documentPrefix: "search_document: " });
  });

  it("uses a running managed local server when one is given", () => {
    const { source, status } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({ provider: "local", model: "nomic-embed-text-v1.5-q8_0", dimensions: 768 }),
      env: {},
      localServer: { baseUrl: "http://127.0.0.1:18081", state: { state: "running" } },
    });
    expect(source).toMatchObject({ provider: "llamacpp", url: "http://127.0.0.1:18081/embedding", dimensions: 768 });
    expect(status).toMatchObject({ matchMode: "meaning", server: { state: "running" } });
  });

  it("reports a failed managed local server as word match only", () => {
    const { source, status } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({ provider: "local", model: "nomic-embed-text-v1.5-q8_0", dimensions: 768 }),
      env: {},
      localServer: { baseUrl: "http://127.0.0.1:18081", state: { state: "failed" } },
    });
    expect(source).toBeUndefined();
    expect(status).toMatchObject({ matchMode: "word_match_only", reason: "server_unavailable" });
  });

  it("opted-in remote reads the key from the named env var and never stores the name's value in status", () => {
    const { source, status } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({
        provider: "remote",
        url: "https://api.example.com/v1/embeddings",
        model: "text-embedding-3-small",
        dimensions: 8,
        remoteOptIn: true,
        apiKeyEnv: "MY_EMBEDDINGS_KEY",
      }),
      env: { MY_EMBEDDINGS_KEY: "secret-token" },
    });
    expect(source).toMatchObject({ provider: "remote", apiKey: "secret-token", modelId: "text-embedding-3-small" });
    expect(status).toMatchObject({ effectiveProvider: "remote", matchMode: "meaning" });
    expect(JSON.stringify(status)).not.toContain("secret-token");
  });

  it("remote without url or dimensions falls back to word match", () => {
    const { source, status } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({ provider: "remote", remoteOptIn: true }),
      env: {},
    });
    expect(source).toBeUndefined();
    expect(status).toMatchObject({ matchMode: "word_match_only", reason: "provider_error" });
  });

  it("environment variables win over the setting", () => {
    const { source, status } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({ provider: "off" }),
      env: {
        GOATCITADEL_EMBEDDINGS_PROVIDER: "llamacpp",
        GOATCITADEL_EMBEDDINGS_URL: "http://127.0.0.1:8080/embedding",
        GOATCITADEL_EMBEDDINGS_DIMENSIONS: "8",
        GOATCITADEL_EMBEDDINGS_MODEL: "nomic-embed-text",
      },
    });
    expect(source).toBeUndefined();
    expect(status).toMatchObject({
      source: "environment",
      effectiveProvider: "llamacpp",
      matchMode: "meaning",
      modelId: "nomic-embed-text",
      dimensions: 8,
    });
  });

  it("an environment pseudo provider reports word match only", () => {
    const { status } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({ provider: "local", url: "http://127.0.0.1:8090/embedding", dimensions: 8 }),
      env: { GOATCITADEL_EMBEDDINGS_PROVIDER: "pseudo" },
    });
    expect(status).toMatchObject({ source: "environment", effectiveProvider: "pseudo", matchMode: "word_match_only" });
  });
});

describe("applyMemoryEmbeddingsRuntime", () => {
  it("installs the resolved source and clears it when embeddings are off", () => {
    applyMemoryEmbeddingsRuntime({
      config: withEmbeddings({ provider: "local", url: "http://127.0.0.1:8090/embedding", dimensions: 8 }),
      env: {},
    });
    expect(getEmbeddingRuntimeSource()).toMatchObject({ provider: "llamacpp", dimensions: 8 });
    const status = applyMemoryEmbeddingsRuntime({ config: withEmbeddings({ provider: "off" }), env: {} });
    expect(getEmbeddingRuntimeSource()).toBeUndefined();
    expect(status.matchMode).toBe("word_match_only");
  });
});
