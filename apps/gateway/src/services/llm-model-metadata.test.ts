import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLlmModelMetadataManifest, lookupExactModelMetadata, lookupModelMetadata } from "./llm-model-metadata.js";

const TEMP_ROOTS: string[] = [];

afterEach(async () => {
  while (TEMP_ROOTS.length > 0) {
    const next = TEMP_ROOTS.pop();
    if (next) {
      await rm(next, { recursive: true, force: true });
    }
  }
});

describe("LLM model metadata loader", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "llm-meta-"));
    TEMP_ROOTS.push(tmp);
  });

  it("loads a manifest from disk", () => {
    const path = join(tmp, "manifest.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        entries: {
          "openai-codex/*": { contextWindow: 272000, outputTokenLimit: 32000 },
        },
      }),
    );
    const result = loadLlmModelMetadataManifest(path);
    expect(result.manifest.version).toBe(1);
    expect(Object.keys(result.manifest.entries)).toContain("openai-codex/*");
    expect(result.errors).toEqual([]);
  });

  it("returns empty manifest + warning when file missing", () => {
    const result = loadLlmModelMetadataManifest(join(tmp, "missing.json"));
    expect(result.manifest.entries).toEqual({});
    expect(result.errors.length).toBe(1);
  });

  it("returns empty manifest + warning when JSON malformed", () => {
    const path = join(tmp, "bad.json");
    writeFileSync(path, "{ not valid json");
    const result = loadLlmModelMetadataManifest(path);
    expect(result.manifest.entries).toEqual({});
    expect(result.errors.length).toBe(1);
    expect(result.errors[0]).toContain("invalid JSON");
  });

  it("returns empty manifest + warning when shape invalid", () => {
    const path = join(tmp, "wrong-shape.json");
    writeFileSync(path, JSON.stringify({ version: 1, entries: { x: { contextWindow: -5, outputTokenLimit: 32000 } } }));
    const result = loadLlmModelMetadataManifest(path);
    expect(result.manifest.entries).toEqual({});
    expect(result.errors.length).toBe(1);
    expect(result.errors[0]).toContain("does not match manifest shape");
  });

  it.each([0, 100, 75.5, "85", null])("ignores only an invalid localCompactionPercent of %j", (value) => {
    const path = join(tmp, "bad-compaction.json");
    const limits = { contextWindow: 65_536, outputTokenLimit: 16_384, tokenMultiplier: 1.2 };
    const hosted = { contextWindow: 128_000, outputTokenLimit: 32_000 };
    const entries = { "local/*": { ...limits, localCompactionPercent: value }, "hosted/chat": hosted };
    writeFileSync(path, JSON.stringify({ version: 1, entries }));
    const result = loadLlmModelMetadataManifest(path);
    expect(result.errors).toEqual([expect.stringContaining("localCompactionPercent for local/*")]);
    expect(result.manifest.entries).toEqual({ "local/*": limits, "hosted/chat": hosted });
  });

  it("accepts optional lifecycle status and retiresOn fields", () => {
    const path = join(tmp, "lifecycle.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        entries: {
          "anthropic/claude-opus-4-1-20250805": {
            contextWindow: 1000000,
            outputTokenLimit: 32000,
            status: "deprecated",
            retiresOn: "2026-08-05",
          },
          "anthropic/claude-fable-5": { contextWindow: 1000000, outputTokenLimit: 32000, status: "experimental" },
        },
      }),
    );
    const result = loadLlmModelMetadataManifest(path);
    expect(result.errors).toEqual([]);
    expect(result.manifest.entries["anthropic/claude-opus-4-1-20250805"].status).toBe("deprecated");
    expect(result.manifest.entries["anthropic/claude-opus-4-1-20250805"].retiresOn).toBe("2026-08-05");
  });

  it("rejects a manifest with an unknown lifecycle status", () => {
    const path = join(tmp, "bad-status.json");
    writeFileSync(
      path,
      JSON.stringify({ version: 1, entries: { x: { contextWindow: 1000, outputTokenLimit: 100, status: "sunset" } } }),
    );
    const result = loadLlmModelMetadataManifest(path);
    expect(result.manifest.entries).toEqual({});
    expect(result.errors[0]).toContain("does not match manifest shape");
  });

  it("accepts an explicit reasoning capability and provider effort map", () => {
    const path = join(tmp, "reasoning.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        entries: {
          "future/reasoner": {
            contextWindow: 1000,
            outputTokenLimit: 100,
            reasoning: {
              supportedEfforts: ["none", "high", "max", "ultra"],
              providerEffortMap: { max: "xhigh", ultra: "ultra" },
            },
          },
        },
      }),
    );
    const result = loadLlmModelMetadataManifest(path);
    expect(result.errors).toEqual([]);
    expect(result.manifest.entries["future/reasoner"].reasoning?.supportedEfforts).toContain("ultra");
  });

  it("rejects unknown or unmapped reasoning effort declarations", () => {
    const path = join(tmp, "bad-reasoning.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        entries: {
          "future/reasoner": {
            contextWindow: 1000,
            outputTokenLimit: 100,
            reasoning: { supportedEfforts: ["high"], providerEffortMap: { ultra: "maximum" } },
          },
        },
      }),
    );
    const result = loadLlmModelMetadataManifest(path);
    expect(result.manifest.entries).toEqual({});
    expect(result.errors[0]).toContain("does not match manifest shape");
  });
});

describe("lookupModelMetadata", () => {
  it("looks up exact provider+model match before wildcard", () => {
    const manifest = {
      version: 1,
      entries: {
        "openai-codex/*": { contextWindow: 272000, outputTokenLimit: 32000 },
        "openai-codex/gpt-5.5": { contextWindow: 272000, outputTokenLimit: 64000 },
      },
    };
    const entry = lookupModelMetadata(manifest, "openai-codex", "gpt-5.5");
    expect(entry).toEqual({ contextWindow: 272000, outputTokenLimit: 64000 });
  });

  it("falls back to provider wildcard when exact missing", () => {
    const manifest = {
      version: 1,
      entries: {
        "openai-codex/*": { contextWindow: 272000, outputTokenLimit: 32000 },
      },
    };
    const entry = lookupModelMetadata(manifest, "openai-codex", "gpt-5.5-codex-unknown");
    expect(entry).toEqual({ contextWindow: 272000, outputTokenLimit: 32000 });
    expect(lookupExactModelMetadata(manifest, "openai-codex", "gpt-5.5-codex-unknown")).toBeUndefined();
  });

  it("returns undefined when no pattern matches", () => {
    const manifest = { version: 1, entries: {} };
    const entry = lookupModelMetadata(manifest, "unknown", "model");
    expect(entry).toBeUndefined();
  });

  it("returns lifecycle status and retiresOn when present", () => {
    const manifest = {
      version: 1,
      entries: {
        "anthropic/claude-opus-4-1-20250805": {
          contextWindow: 1000000,
          outputTokenLimit: 32000,
          status: "deprecated" as const,
          retiresOn: "2026-08-05",
        },
      },
    };
    const entry = lookupModelMetadata(manifest, "anthropic", "claude-opus-4-1-20250805");
    expect(entry?.status).toBe("deprecated");
    expect(entry?.retiresOn).toBe("2026-08-05");
  });

  it("matches nested model ids like openrouter/deepseek/deepseek-v4-pro", () => {
    const manifest = {
      version: 1,
      entries: {
        "openrouter/deepseek/deepseek-v4-pro": { contextWindow: 128000, outputTokenLimit: 32000 },
      },
    };
    const entry = lookupModelMetadata(manifest, "openrouter", "deepseek/deepseek-v4-pro");
    expect(entry).toEqual({ contextWindow: 128000, outputTokenLimit: 32000 });
  });
});

describe("shipped Claude 5 metadata", () => {
  it("covers the current Claude models for every Claude provider route", () => {
    const { manifest, errors } = loadLlmModelMetadataManifest(
      join(import.meta.dirname, "..", "..", "..", "..", "config", "llm-model-metadata.json"),
    );
    expect(errors).toEqual([]);
    for (const providerId of ["anthropic", "claude-code", "claude-code-cli"]) {
      for (const modelId of ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
        expect(lookupExactModelMetadata(manifest, providerId, modelId), `${providerId}/${modelId}`).toMatchObject({
          contextWindow: 1000000,
          outputTokenLimit: 128000,
        });
      }
    }
  });
});
