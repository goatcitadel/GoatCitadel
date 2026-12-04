import { describe, expect, it } from "vitest";
import { isChangePlanRequest } from "./change-plan.js";
import { isMemoryEmbeddingsRuntimeOperation } from "./memory-embeddings.js";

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

  it("is a registered runtime configuration Change Plan request", () => {
    expect(isChangePlanRequest({ kind: "runtime_configuration", change: operation(REMOTE) })).toBe(true);
    expect(isChangePlanRequest({ kind: "runtime_configuration", change: operation({ ...REMOTE, apiKey: "x" }) })).toBe(
      false,
    );
  });
});
