import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEmbeddingsConfig } from "@goatcitadel/contracts";
import {
  getEmbeddingRemoteWorkspaceGuard,
  getEmbeddingRuntimeSource,
  setEmbeddingRemoteWorkspaceGuard,
  setEmbeddingRuntimeSource,
} from "@goatcitadel/policy-engine";
import {
  applyMemoryEmbeddingsRuntime,
  applyMemoryEmbeddingsSetting,
  assertMemoryEmbeddingsSettingAllowed,
  describeMemoryEmbeddingsChange,
  reapplyMemoryEmbeddingsRuntime,
  resolveMemoryEmbeddingsRuntime,
  resolveWorkspaceEmbeddingMode,
  setMemoryEmbeddingsProfileChangeListener,
} from "./memory-embeddings-runtime.js";

function withEmbeddings(embeddings: MemoryEmbeddingsConfig | undefined, networkAllowlist?: string[]) {
  return {
    assistant: { memory: { embeddings } },
    ...(networkAllowlist ? { toolPolicy: { sandbox: { networkAllowlist } } } : {}),
  };
}

afterEach(() => {
  setMemoryEmbeddingsProfileChangeListener(undefined);
  setEmbeddingRuntimeSource(undefined);
  setEmbeddingRemoteWorkspaceGuard(undefined);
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

  it("local profile follows the launched embedding model", () => {
    const localServer = { baseUrl: "http://127.0.0.1:18081", state: { state: "running" as const } };
    const bgeProfile = {
      provider: "llamacpp",
      url: "http://127.0.0.1:18081/embedding",
      modelId: "bge-small-en-v1.5-q8_0",
      dimensions: 384,
    };
    // No memory model: the managed server launches assistant.llamaCpp.embedding.modelId, so the profile is bge.
    const viaLlamaCpp = resolveMemoryEmbeddingsRuntime({
      config: {
        assistant: {
          memory: { embeddings: { provider: "local" } },
          llamaCpp: { embedding: { modelId: "bge-small-en-v1.5-q8_0" } },
        },
      },
      env: {},
      localServer,
    });
    expect(viaLlamaCpp.source).toEqual(bgeProfile);
    expect(viaLlamaCpp.status).toMatchObject({ modelId: "bge-small-en-v1.5-q8_0", dimensions: 384 });

    // An explicit memory model wins for the managed server, with its own dimensions and prefixes.
    const explicit = resolveMemoryEmbeddingsRuntime({
      config: {
        assistant: {
          memory: { embeddings: { provider: "local", model: "nomic-embed-text-v1.5-q8_0" } },
          llamaCpp: { embedding: { modelId: "bge-small-en-v1.5-q8_0" } },
        },
      },
      env: {},
      localServer,
    });
    expect(explicit.source).toEqual({
      provider: "llamacpp",
      url: "http://127.0.0.1:18081/embedding",
      modelId: "nomic-embed-text-v1.5-q8_0",
      dimensions: 768,
      queryPrefix: "search_query: ",
      documentPrefix: "search_document: ",
    });

    // A stale saved dimension never overrides the catalog dimension of the model the server launched.
    const staleDimensions = resolveMemoryEmbeddingsRuntime({
      config: {
        assistant: {
          memory: { embeddings: { provider: "local", model: "bge-small-en-v1.5-q8_0", dimensions: 768 } },
        },
      },
      env: {},
      localServer,
    });
    expect(staleDimensions.source).toEqual(bgeProfile);
  });

  it("reports the model the managed server runs, even before it can search", () => {
    // The managed server launches assistant.llamaCpp.embedding.modelId when memory names no model.
    const missing = resolveMemoryEmbeddingsRuntime({
      config: {
        assistant: {
          memory: { embeddings: { provider: "local" } },
          llamaCpp: { embedding: { modelId: "bge-small-en-v1.5-q8_0" } },
        },
      },
      env: {},
      localServer: { baseUrl: "http://127.0.0.1:18081", state: { state: "model_missing" } },
    });
    expect(missing.status).toMatchObject({
      matchMode: "word_match_only",
      server: { state: "model_missing", modelId: "bge-small-en-v1.5-q8_0", dimensions: 384 },
    });

    const running = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({ provider: "local", model: "nomic-embed-text-v1.5-q8_0" }),
      env: {},
      localServer: { baseUrl: "http://127.0.0.1:18081", state: { state: "running" } },
    });
    expect(running.status.server).toEqual({
      state: "running",
      modelId: "nomic-embed-text-v1.5-q8_0",
      dimensions: 768,
    });

    // An operator-run server (a URL) is not the managed one, so no managed model is reported.
    const external = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings({ provider: "local", url: "http://127.0.0.1:8090/embedding", model: "m", dimensions: 8 }),
      env: {},
      localServer: { baseUrl: "http://127.0.0.1:18081", state: { state: "running" } },
    });
    expect(external.status.server).toEqual({ state: "running" });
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
      config: withEmbeddings(
        {
          provider: "remote",
          url: "https://api.example.com/v1/embeddings",
          model: "text-embedding-3-small",
          dimensions: 8,
          remoteOptIn: true,
          apiKeyEnv: "MY_EMBEDDINGS_KEY",
        },
        ["api.example.com"],
      ),
      env: { MY_EMBEDDINGS_KEY: "secret-token" },
    });
    expect(source).toMatchObject({
      provider: "remote",
      apiKey: "secret-token",
      modelId: "text-embedding-3-small",
      egressAllowlist: ["api.example.com"],
    });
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

  it("parses environment dimensions exactly as the policy engine does", () => {
    const env = (dimensions: string) => ({
      GOATCITADEL_EMBEDDINGS_PROVIDER: "remote",
      GOATCITADEL_EMBEDDINGS_URL: "https://api.example.com/v1/embeddings",
      GOATCITADEL_EMBEDDINGS_DIMENSIONS: dimensions,
    });
    // "0.5" parses to 0, which dispatch treats as unconfigured.
    expect(resolveMemoryEmbeddingsRuntime({ config: withEmbeddings(undefined), env: env("0.5") }).status).toMatchObject(
      {
        matchMode: "word_match_only",
        reason: "provider_error",
      },
    );
    // "1e3" parses to 1 in dispatch, so status reports 1 too.
    expect(resolveMemoryEmbeddingsRuntime({ config: withEmbeddings(undefined), env: env("1e3") }).status).toMatchObject(
      {
        matchMode: "meaning",
        dimensions: 1,
      },
    );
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

const REMOTE: MemoryEmbeddingsConfig = {
  provider: "remote",
  url: "https://api.example.com/v1/embeddings",
  model: "text-embedding-3-small",
  dimensions: 8,
  remoteOptIn: true,
  apiKeyEnv: "MY_EMBEDDINGS_KEY",
};

function wardStorage(wardsByCitadel: Record<string, { effect: string; actionPattern: string }[]>) {
  const citadelByWorkspace: Record<string, string> = { private: "citadel-private", public: "citadel-public" };
  return {
    workspaces: { find: (workspaceId: string) => ({ citadelId: citadelByWorkspace[workspaceId] }) },
    citadels: {
      listWards: async (citadelId: string) =>
        (wardsByCitadel[citadelId] ?? []).map((ward) => ({ name: "ward", ...ward })) as never,
    },
  };
}

describe("remote memory embeddings governance", () => {
  it("remote outside the outbound allowlist falls back to word match", () => {
    const { source, status } = resolveMemoryEmbeddingsRuntime({
      config: withEmbeddings(REMOTE, ["other.example.com"]),
      env: {},
    });
    expect(source).toBeUndefined();
    expect(status).toMatchObject({ matchMode: "word_match_only", reason: "remote_not_allowlisted" });
  });

  it("refuses a remote setting without the opt-in or the allowlist entry", () => {
    expect(() => assertMemoryEmbeddingsSettingAllowed({ ...REMOTE, remoteOptIn: false }, ["api.example.com"])).toThrow(
      "Remote memory embeddings need the remote opt-in.",
    );
    expect(() => assertMemoryEmbeddingsSettingAllowed(REMOTE, [])).toThrow(
      "Add api.example.com to the outbound allowlist before using remote memory embeddings.",
    );
    expect(() => assertMemoryEmbeddingsSettingAllowed(REMOTE, ["api.example.com"])).not.toThrow();
    expect(() => assertMemoryEmbeddingsSettingAllowed({ provider: "local" }, [])).not.toThrow();
  });

  it("route_local ward keeps workspace embeddings local", async () => {
    const storage = wardStorage({ "citadel-private": [{ effect: "route_local", actionPattern: "model.chat.*" }] });
    const input = { config: withEmbeddings(REMOTE, ["api.example.com"]), env: {} };
    await expect(resolveWorkspaceEmbeddingMode("private", input, () => storage)).resolves.toEqual({
      matchMode: "word_match_only",
      reason: "route_local_ward",
    });
    await expect(resolveWorkspaceEmbeddingMode("public", input, () => storage)).resolves.toEqual({
      matchMode: "meaning",
    });

    applyMemoryEmbeddingsRuntime(input, () => storage);
    const guard = getEmbeddingRemoteWorkspaceGuard();
    await expect(guard?.("private")).resolves.toBe(false);
    await expect(guard?.("public")).resolves.toBe(true);
  });

  it("a model-wide, embeddings or deny ward also keeps the workspace local", async () => {
    for (const ward of [
      { effect: "route_local", actionPattern: "model.embedding.*" },
      { effect: "route_local", actionPattern: "*" },
      { effect: "deny", actionPattern: "model.*" },
    ]) {
      const storage = wardStorage({ "citadel-private": [ward] });
      await expect(
        resolveWorkspaceEmbeddingMode(
          "private",
          { config: withEmbeddings(REMOTE, ["api.example.com"]), env: {} },
          () => storage,
        ),
      ).resolves.toMatchObject({ matchMode: "word_match_only", reason: "route_local_ward" });
    }
  });

  it("a ward lookup failure keeps the workspace on word match", async () => {
    const storage = {
      workspaces: { find: () => ({ citadelId: "citadel-private" }) },
      citadels: {
        listWards: async () => {
          throw new Error("ward storage unavailable");
        },
      },
    };
    await expect(
      resolveWorkspaceEmbeddingMode(
        "private",
        { config: withEmbeddings(REMOTE, ["api.example.com"]), env: {} },
        () => storage,
      ),
    ).resolves.toEqual({ matchMode: "word_match_only", reason: "route_local_ward" });
  });

  it("a local source needs no ward check", async () => {
    const storage = wardStorage({ "citadel-private": [{ effect: "route_local", actionPattern: "model.chat.*" }] });
    const input = {
      config: withEmbeddings({ provider: "local", url: "http://127.0.0.1:8090/embedding", dimensions: 8 }),
      env: {},
    };
    await expect(resolveWorkspaceEmbeddingMode("private", input, () => storage)).resolves.toEqual({
      matchMode: "meaning",
    });
    applyMemoryEmbeddingsRuntime(input, () => storage);
    expect(getEmbeddingRuntimeSource()).toMatchObject({ provider: "llamacpp" });
  });

  it("reapplying keeps the boot environment and ward storage", async () => {
    const storage = wardStorage({ "citadel-private": [{ effect: "route_local", actionPattern: "model.chat.*" }] });
    applyMemoryEmbeddingsRuntime({ config: withEmbeddings({ provider: "off" }), env: {} }, () => storage);
    expect(getEmbeddingRuntimeSource()).toBeUndefined();
    const status = reapplyMemoryEmbeddingsRuntime(withEmbeddings(REMOTE, ["api.example.com"]));
    expect(status).toMatchObject({ effectiveProvider: "remote", matchMode: "meaning" });
    await expect(getEmbeddingRemoteWorkspaceGuard()?.("private")).resolves.toBe(false);
  });

  it("env-var remote embeddings still keep a route_local workspace local", async () => {
    const storage = wardStorage({ "citadel-private": [{ effect: "route_local", actionPattern: "model.chat.*" }] });
    const input = {
      config: withEmbeddings({ provider: "off" }),
      env: {
        GOATCITADEL_EMBEDDINGS_PROVIDER: "remote",
        GOATCITADEL_EMBEDDINGS_URL: "https://env.example.com/v1/embeddings",
        GOATCITADEL_EMBEDDINGS_DIMENSIONS: "8",
      },
    };
    applyMemoryEmbeddingsRuntime(input, () => storage);
    await expect(getEmbeddingRemoteWorkspaceGuard()?.("private")).resolves.toBe(false);
    await expect(getEmbeddingRemoteWorkspaceGuard()?.("public")).resolves.toBe(true);
    await expect(resolveWorkspaceEmbeddingMode("private", input, () => storage)).resolves.toEqual({
      matchMode: "word_match_only",
      reason: "route_local_ward",
    });
    await expect(resolveWorkspaceEmbeddingMode("public", input, () => storage)).resolves.toEqual({
      matchMode: "meaning",
    });
  });

  it("local embeddings refuse a non-loopback url", () => {
    const lan = { provider: "local" as const, url: "http://192.168.0.199:8080/embedding", dimensions: 8 };
    const copy =
      "A local embeddings server must run on this computer. Use a remote embeddings service for another machine.";
    expect(() => assertMemoryEmbeddingsSettingAllowed(lan, ["192.168.0.199"])).toThrow(copy);
    expect(() => applyMemoryEmbeddingsSetting(lan, ["192.168.0.199"])).toThrow(copy);
    // A hand-edited config never installs it either.
    const { source, status } = resolveMemoryEmbeddingsRuntime({ config: withEmbeddings(lan), env: {} });
    expect(source).toBeUndefined();
    expect(status).toMatchObject({ matchMode: "word_match_only", reason: "local_url_not_loopback" });
    expect(() => applyMemoryEmbeddingsRuntime({ config: withEmbeddings(lan), env: {} })).not.toThrow();
    expect(getEmbeddingRuntimeSource()).toBeUndefined();
  });

  it("local loopback url still works", () => {
    for (const url of ["http://localhost:8090/embedding", "http://[::1]:8090/embedding", "http://127.0.0.1:8090/e"]) {
      const local = { provider: "local" as const, url, dimensions: 8 };
      expect(() => assertMemoryEmbeddingsSettingAllowed(local, [])).not.toThrow();
      expect(applyMemoryEmbeddingsSetting(local, [])).toEqual(local);
      expect(resolveMemoryEmbeddingsRuntime({ config: withEmbeddings(local), env: {} }).source).toMatchObject({
        provider: "llamacpp",
        url,
      });
    }
  });

  it("never puts the remote key value in status or the settings shape", () => {
    const env = { MY_EMBEDDINGS_KEY: "sk-never-stored-0123456789" };
    const config = withEmbeddings(REMOTE, ["api.example.com"]);
    const status = applyMemoryEmbeddingsRuntime({ config, env });
    expect(getEmbeddingRuntimeSource()?.apiKey).toBe("sk-never-stored-0123456789");
    expect(JSON.stringify({ status, config })).not.toContain("sk-never-stored-0123456789");
  });
});

describe("memory embeddings profile changes", () => {
  it("notify the re-index only when the effective profile changes", () => {
    applyMemoryEmbeddingsRuntime({ config: withEmbeddings({ provider: "off" }), env: {} });
    const changes: string[] = [];
    setMemoryEmbeddingsProfileChangeListener((profileId) => changes.push(profileId));
    const local = withEmbeddings({
      provider: "local",
      url: "http://127.0.0.1:18081/embedding",
      model: "m",
      dimensions: 8,
    });
    applyMemoryEmbeddingsRuntime({ config: local, env: {} });
    applyMemoryEmbeddingsRuntime({ config: local, env: {} });
    applyMemoryEmbeddingsRuntime({ config: withEmbeddings({ provider: "off" }), env: {} });
    expect(changes).toEqual([
      "llamacpp:m:8:goatcitadel-embedding-v1",
      "pseudo:pseudo-hash-v1:64:goatcitadel-embedding-v1",
    ]);
  });
});

describe("memory embeddings plan copy", () => {
  const ENV_REMOTE = {
    GOATCITADEL_EMBEDDINGS_PROVIDER: "remote",
    GOATCITADEL_EMBEDDINGS_URL: "https://api.example.com/v1/embeddings",
  };

  it("reports the saved setting and the effective mode separately", () => {
    const local = describeMemoryEmbeddingsChange({ provider: "local" }, {});
    expect(local.completedSummary).toMatch(/^Saved local memory embeddings\./u);
    expect(local.completedSummary).toMatch(/word match until the local model runs/u);
    expect(describeMemoryEmbeddingsChange(REMOTE, {}).completedSummary).toBe(
      "Saved remote memory embeddings with api.example.com.",
    );
    expect(describeMemoryEmbeddingsChange({ provider: "off" }, {}).completedSummary).toBe(
      "Saved memory embeddings off. Memory search uses word match.",
    );
  });

  it("names the download size for the default local model only", () => {
    const impact = (config: Parameters<typeof describeMemoryEmbeddingsChange>[0]) =>
      describeMemoryEmbeddingsChange(config, {}).impact;
    expect(impact({ provider: "local", model: "nomic-embed-text-v1.5-q8_0" })).toMatch(/146 MB/u);
    for (const other of [
      { provider: "local", model: "bge-small-en-v1.5-q8_0" },
      { provider: "local", url: "http://127.0.0.1:9000/embedding" },
      { provider: "off" },
      REMOTE,
    ] as const)
      expect(impact(other)).not.toMatch(/\d MB/u);
  });

  it("names an environment override instead of claiming the saved setting took effect", () => {
    const off = describeMemoryEmbeddingsChange({ provider: "off" }, ENV_REMOTE);
    expect(off.completedSummary).toMatch(/^Saved memory embeddings off\./u);
    expect(off.completedSummary).toMatch(/GOATCITADEL_EMBEDDINGS_\* environment variables override this setting/u);
    expect(off.completedSummary).not.toMatch(/Memory search uses word match/u);
  });
});
