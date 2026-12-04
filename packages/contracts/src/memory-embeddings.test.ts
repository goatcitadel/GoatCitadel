import { describe, expect, it } from "vitest";
import { isChangePlanRequest } from "./change-plan.js";
import { isLoopbackEmbeddingsUrl, isMemoryEmbeddingsRuntimeOperation } from "./memory-embeddings.js";

const REMOTE = {
  provider: "remote",
  url: "https://e.example/v1/embeddings",
  model: "text-embedding-3-small",
  dimensions: 1536,
  remoteOptIn: true,
  apiKeyEnv: "MY_EMBEDDINGS_KEY",
} as const;

function operation(config: unknown) {
  return { operation: "memory_embeddings_configuration", config };
}

describe("isMemoryEmbeddingsRuntimeOperation", () => {
  it("guard rejects remote without opt-in", () => {
    expect(
      isMemoryEmbeddingsRuntimeOperation(operation({ provider: "remote", url: "https://e.example/v1/embeddings" })),
    ).toBe(false);
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ ...REMOTE, remoteOptIn: false }))).toBe(false);
    expect(isMemoryEmbeddingsRuntimeOperation(operation(REMOTE))).toBe(true);
  });

  it("guard rejects unknown keys and an inline api key", () => {
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ ...REMOTE, apiKey: "x" }))).toBe(false);
    expect(isMemoryEmbeddingsRuntimeOperation({ ...operation(REMOTE), extra: true })).toBe(false);
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ ...REMOTE, apiKeyEnv: "not a name" }))).toBe(false);
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ ...REMOTE, url: "https://user:pw@e.example/v1" }))).toBe(
      false,
    );
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ ...REMOTE, url: "file:///etc/passwd" }))).toBe(false);
  });

  it("guard rejects a url with a query or fragment, which could carry a credential", () => {
    for (const url of [
      "https://e.example/v1/embeddings?api_key=secret",
      "https://e.example/v1/embeddings?",
      "https://e.example/v1/embeddings#key=secret",
    ]) {
      expect(isMemoryEmbeddingsRuntimeOperation(operation({ ...REMOTE, url }))).toBe(false);
    }
    expect(
      isMemoryEmbeddingsRuntimeOperation(
        operation({ provider: "local", url: "http://127.0.0.1:8090/embedding?token=x", dimensions: 8 }),
      ),
    ).toBe(false);
  });

  it("accepts local and off, and keeps the opt-in and key name for remote only", () => {
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ provider: "off" }))).toBe(true);
    expect(
      isMemoryEmbeddingsRuntimeOperation(operation({ provider: "local", model: "nomic-embed-text-v1.5-q8_0" })),
    ).toBe(true);
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ provider: "local", remoteOptIn: true }))).toBe(false);
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ provider: "off", apiKeyEnv: "KEY" }))).toBe(false);
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ provider: "cloud" }))).toBe(false);
    expect(isMemoryEmbeddingsRuntimeOperation(operation({ provider: "local", dimensions: 0 }))).toBe(false);
  });

  it("local embeddings refuse a non-loopback url", () => {
    for (const url of [
      "http://192.168.0.199:8080/embedding",
      "http://embeddings.example.com/embedding",
      "http://10.0.0.5/e",
    ]) {
      expect(isLoopbackEmbeddingsUrl(url)).toBe(false);
      expect(isMemoryEmbeddingsRuntimeOperation(operation({ provider: "local", url, dimensions: 8 }))).toBe(false);
    }
    expect(isLoopbackEmbeddingsUrl("http://localhost.example.com/e")).toBe(false);
    expect(isLoopbackEmbeddingsUrl("http://[::ffff:192.168.0.1]/e")).toBe(false);
  });

  it("local loopback url still works", () => {
    for (const url of [
      "http://127.0.0.1:8090/embedding",
      "http://127.5.6.7/embedding",
      "http://localhost:8090/embedding",
      "http://LOCALHOST/embedding",
      "http://[::1]:8090/embedding",
    ]) {
      expect(isLoopbackEmbeddingsUrl(url)).toBe(true);
      expect(isMemoryEmbeddingsRuntimeOperation(operation({ provider: "local", url, dimensions: 8 }))).toBe(true);
    }
  });

  it("is a registered runtime configuration Change Plan request", () => {
    expect(isChangePlanRequest({ kind: "runtime_configuration", change: operation(REMOTE) })).toBe(true);
    expect(isChangePlanRequest({ kind: "runtime_configuration", change: operation({ ...REMOTE, apiKey: "x" }) })).toBe(
      false,
    );
  });
});
