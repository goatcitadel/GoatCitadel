import Fastify from "fastify";
import type { ModelUsageAccountingService } from "@goatcitadel/gateway-core";
import { llmRoutes } from "../routes/llm.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderConfig } from "@goatcitadel/contracts";
import { createNoopSecretStore } from "../test/llm-fixtures.js";
import { LlmService } from "./llm-service.js";
import { createBudgetedImageGenerator } from "./media-generation/chat-image-tool.js";

vi.mock("./llm-provider-fetch.js", () => ({
  fetchLlmProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNioAAAAASUVORK5CYII=";
const inline = "data:image/png;base64," + png;
const endpoints = {
  google: "https://generativelanguage.googleapis.com/v1beta/openai",
  fal: "https://fal.run",
  openrouter: "https://openrouter.ai/api/v1",
} as const;

function fixture(providerId: string, baseUrl: string, key?: string, inlineKey?: string) {
  const keychain = createNoopSecretStore();
  let savedKey = key;
  const set = vi.fn((id: string, value: string) => {
    if (id === providerId) savedKey = value;
  });
  const usage = {
    eventId: "fixture-image-usage",
    observe: vi.fn(),
    observeNormalized: vi.fn(),
    succeed: vi.fn(async () => ({ eventId: "fixture-image-usage" })),
    fail: vi.fn(),
  };
  const prepareDispatch = vi.fn(async () => ({
    eventId: usage.eventId,
    accept: async () => usage,
    abandon: vi.fn(),
    markDispatchUnknown: vi.fn(),
  }));
  const get = vi.fn(async () => savedKey);
  const legacyGet = vi.fn(() => savedKey);
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const provider: LlmProviderConfig = {
    providerId,
    baseUrl,
    label: providerId,
    apiStyle: "openai-chat-completions",
    defaultModel: "fixture",
    apiKey: inlineKey,
  };
  const service = new LlmService(
    { activeProviderId: providerId, providers: [provider] },
    {},
    {
      secretStore: { ...keychain, getProviderApiKeyAsync: get, getProviderApiKey: legacyGet, setProviderApiKey: set },
      modelUsageAccounting: { prepareDispatch } as unknown as ModelUsageAccountingService,
    },
  );
  return { service, get, legacyGet, fetch, set, usage, prepareDispatch };
}

afterEach(() => vi.unstubAllGlobals());

describe("video provider transport through LlmService", () => {
  it("uses tracked submission, keeps the key on the official origin, and polls by the durable job ID", async () => {
    const f = fixture("openrouter", endpoints.openrouter, "fixture-video-key");
    f.fetch
      .mockResolvedValueOnce(Response.json({ id: "video-1" }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ id: "video-1", status: "pending" }));
    const submitted = await f.service.submitVideoGeneration(
      { providerId: "openrouter", prompt: "Small goat" },
      {
        sessionId: "session-1",
        durableRunId: "job-1",
      },
    );
    expect(submitted).toMatchObject({ handle: { providerId: "openrouter", operationId: "video-1" } });
    expect(submitted.usageEventIds).toHaveLength(1);
    expect(f.prepareDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        attribution: expect.objectContaining({ callKind: "video_generation", durableRunId: "job-1" }),
      }),
    );
    await expect(f.service.pollVideoGeneration(submitted.handle)).resolves.toEqual({ status: "pending" });
    expect(f.fetch).toHaveBeenNthCalledWith(
      2,
      "https://openrouter.ai/api/v1/videos/video-1",
      expect.objectContaining({
        method: "GET",
        redirect: "manual",
        headers: expect.objectContaining({ Authorization: "Bearer fixture-video-key" }),
      }),
    );
  });

  it("drops credentials on an allowlisted video storage redirect", async () => {
    const f = fixture("openrouter", endpoints.openrouter, "fixture-video-key");
    f.service.updateNetworkAllowlist(["openrouter.ai", "media.example.com"], { enforce: true });
    f.fetch
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://media.example.com/video.mp4" },
        }),
      )
      .mockResolvedValueOnce(new Response("fixture"));
    const response = await f.service.openVideoGenerationResult("openrouter", {
      url: "https://openrouter.ai/api/v1/videos/video-1/content",
      providerAuth: true,
    });
    expect(response.ok).toBe(true);
    expect(f.fetch).toHaveBeenNthCalledWith(
      2,
      "https://media.example.com/video.mp4",
      expect.objectContaining({
        redirect: "manual",
      }),
    );
    expect(f.fetch.mock.calls[1]?.[1]?.headers).toBeUndefined();
  });

  it("refuses an unlisted video storage host before fetching it", async () => {
    const f = fixture("fal", endpoints.fal, "fixture-video-key");
    f.service.updateNetworkAllowlist(["queue.fal.run"], { enforce: true });
    await expect(
      f.service.openVideoGenerationResult("fal", {
        url: "https://not-allowed.example.com/video.mp4",
        providerAuth: false,
      }),
    ).rejects.toThrow(/allowlist/i);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("refuses a mismatched configured origin before reading the keychain", async () => {
    const f = fixture("openrouter", "https://provider.invalid/api/v1", "fixture-key");
    await expect(f.service.submitVideoGeneration({ providerId: "openrouter", prompt: "Goat" }, {})).rejects.toThrow(
      /official configured/,
    );
    expect(f.get).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });
});

describe("image provider registry through LlmService", () => {
  it("preserves the Google-compatible image endpoint, default and evidence", async () => {
    const f = fixture("google", endpoints.google, "fixture-key");
    f.fetch.mockResolvedValue(Response.json({ data: [{ b64_json: png }] }));
    const result = await f.service.generateImage({ prompt: "draw a goat" });
    expect(f.fetch.mock.calls[0]?.[0]).toBe(endpoints.google + "/images/generations");
    expect(result).toMatchObject({
      providerId: "google",
      model: "gemini-3.1-flash-image-preview",
      evidence: { status: "provider_backed", results: [{ sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) }] },
    });
  });

  it.each(["xai", "x-ai", "GroK", "vydra-grok"])("excludes provider %s before reading credentials", async (id) => {
    const f = fixture(id.toLowerCase(), "https://api.example.com", "fixture-key");
    await expect(f.service.generateImage({ providerId: id, prompt: "draw" })).rejects.toThrow(/excluded/i);
    expect(f.get).not.toHaveBeenCalled();
    expect(f.legacyGet).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each(["x-ai/grok-imagine-image", "grok-imagine", "vydra-grok/image"])(
    "excludes model %s on an allowed adapter",
    async (model) => {
      const f = fixture("google", endpoints.google, "fixture-key");
      await expect(f.service.generateImage({ model, prompt: "draw" })).rejects.toThrow(/excluded/i);
      expect(f.legacyGet).not.toHaveBeenCalled();
      expect(f.fetch).not.toHaveBeenCalled();
    },
  );

  it("excludes xAI origins before authentication even under a legacy provider ID", async () => {
    const f = fixture("google", "https://api.x.ai/v1", "fixture-key");
    await expect(f.service.generateImage({ prompt: "draw" })).rejects.toThrow(/excluded/i);
    expect(f.legacyGet).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each(["fal", "openrouter"] as const)(
    "requires explicit paid image selection and a keychain key for %s",
    async (provider) => {
      const f = fixture(provider, endpoints[provider]);
      await expect(f.service.generateImage({ prompt: "draw" })).rejects.toThrow(/explicit/i);
      await expect(f.service.generateImage({ providerId: provider, prompt: "draw" })).rejects.toThrow(/explicit/i);
      expect(f.get).not.toHaveBeenCalled();
      await expect(f.service.generateImage({ paidImageProvider: provider, prompt: "draw" })).rejects.toThrow(
        /keychain/i,
      );
      expect(f.get).toHaveBeenCalledWith(provider, { offThreadOnly: false });
      expect(f.fetch).not.toHaveBeenCalled();
    },
  );

  it("dispatches an explicit fal request and normalizes inline results", async () => {
    const f = fixture("fal", endpoints.fal, "fixture-key");
    f.fetch.mockResolvedValue(Response.json({ images: [{ url: inline }] }));
    const result = await f.service.generateImage({
      paidImageProvider: "fal",
      prompt: " draw ",
      n: 2,
      size: "1024x1024",
      outputFormat: "png",
    });
    const [url, init] = f.fetch.mock.calls[0]!;
    expect(url).toBe("https://fal.run/fal-ai/flux/dev");
    expect(new Headers(init?.headers).get("authorization")).toBe("Key fixture-key");
    expect(JSON.parse(String(init?.body))).toEqual({
      prompt: "draw",
      num_images: 2,
      sync_mode: true,
      enable_safety_checker: true,
      image_size: { width: 1024, height: 1024 },
      output_format: "png",
    });
    expect(result).toMatchObject({
      providerId: "fal",
      data: [{ b64Json: png }],
      evidence: { status: "provider_backed" },
    });
  });

  it("dispatches an explicit OpenRouter request and normalizes inline results", async () => {
    const f = fixture("openrouter", endpoints.openrouter, "fixture-key");
    const model = "google/gemini-3.1-flash-image-preview";
    f.fetch.mockResolvedValue(
      Response.json({
        model,
        usage: { cost: 0.025 },
        choices: [{ message: { images: [{ image_url: { url: inline } }] } }],
      }),
    );
    const result = await f.service.generateImage({ paidImageProvider: "openrouter", prompt: "draw", size: "16:9" });
    const [url, init] = f.fetch.mock.calls[0]!;
    expect(url).toBe(endpoints.openrouter + "/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-key");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model,
      modalities: ["image", "text"],
      stream: false,
      messages: [{ role: "user", content: "draw" }],
      image_config: { aspect_ratio: "16:9" },
    });
    expect(result).toMatchObject({ model, data: [{ b64Json: png }] });
    expect(f.usage.observe).toHaveBeenCalledWith(expect.objectContaining({ cost_usd: 0.025 }));
  });

  it("binds paid credentials to the official origin", async () => {
    const f = fixture("fal", "https://proxy.example.com", "fixture-key");
    await expect(f.service.generateImage({ paidImageProvider: "fal", prompt: "draw" })).rejects.toThrow(/official/i);
    expect(f.get).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each(["https://files.example.com/image.png", "data:image/jpeg;base64," + png, "data:image/png;base64,??"])(
    "rejects unsafe fal result %s without a second fetch",
    async (url) => {
      const f = fixture("fal", endpoints.fal, "fixture-key");
      f.fetch.mockResolvedValue(Response.json({ images: [{ url }] }));
      await expect(f.service.generateImage({ paidImageProvider: "fal", prompt: "draw" })).rejects.toThrow(/image/i);
      expect(f.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("uses the existing route, credential owner and tracked usage for explicit fal requests", async () => {
    const f = fixture("fal", endpoints.fal);
    f.service.setProviderApiKey("fal", "fixture-key");
    f.fetch.mockResolvedValue(Response.json({ images: [{ url: inline }] }));
    const app = Fastify();
    app.decorate("services", { llm: { generateImage: f.service.generateImage.bind(f.service) } } as never);
    await app.register(llmRoutes);
    try {
      const result = await app.inject({
        method: "POST",
        url: "/api/v1/llm/images",
        payload: { paidImageProvider: "fal", prompt: "draw" },
      });
      expect(result.statusCode).toBe(200);
      expect(result.body).not.toContain("fixture-key");
      expect(result.json()).toMatchObject({ modelUsageEventIds: ["fixture-image-usage"] });
      expect(f.set).toHaveBeenCalledWith("fal", "fixture-key");
      expect(f.prepareDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          attribution: expect.objectContaining({ callKind: "image_generation" }),
          effectiveProviderId: "fal",
          credential: expect.objectContaining({ credentialSource: "keychain" }),
        }),
      );
      expect(f.usage.succeed).toHaveBeenCalledOnce();
      const blocked = await app.inject({
        method: "POST",
        url: "/api/v1/llm/images",
        payload: { paidImageProvider: "xai", prompt: "draw" },
      });
      expect(blocked.statusCode).toBe(400);
      expect(f.fetch).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it.each([
    { label: "before any usage intent when the day is already spent", spend: [5], usageIntents: 0 },
    { label: "at dispatch when spend reaches the cap after the first check", spend: [0, 5], usageIntents: 1 },
  ])("refuses direct route images with a 429 $label", async ({ spend, usageIntents }) => {
    const f = fixture("fal", endpoints.fal, "fixture-key");
    const app = Fastify();
    let reads = 0;
    const generateImage = createBudgetedImageGenerator({
      costLedger: { summary: async () => [{ costUsd: spend[Math.min(reads++, spend.length - 1)]! }] },
      readDailyUsdHardCap: () => 5,
      runWithDispatchGuard: (guard, operation) => f.service.runWithDispatchGuard(guard, operation),
      generate: (input, attribution) => f.service.generateImage(input, attribution),
    });
    app.decorate("services", { llm: { generateImage } } as never);
    await app.register(llmRoutes);
    try {
      const result = await app.inject({
        method: "POST",
        url: "/api/v1/llm/images",
        headers: { "Idempotency-Key": "budget-retry-key" },
        payload: { paidImageProvider: "fal", prompt: "draw" },
      });
      expect(result.statusCode).toBe(429);
      expect(result.json()).toMatchObject({
        error: "The daily installation model budget does not allow image generation.",
        code: "BUDGET_EXCEEDED",
      });
      expect(f.prepareDispatch).toHaveBeenCalledTimes(usageIntents);
      expect(f.fetch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("rejects a configured inline key when no keychain key exists", async () => {
    const f = fixture("fal", endpoints.fal, undefined, "inline-fixture");
    await expect(f.service.generateImage({ paidImageProvider: "fal", prompt: "draw" })).rejects.toThrow(/keychain/i);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { providerId: "openrouter" },
    { model: "fal-ai/custom" },
    { n: 5 },
    { responseFormat: "url" },
    { referenceImages: [{ bytesBase64: png }] },
  ] satisfies Array<Partial<import("@goatcitadel/contracts").ImageGenerationRequest>>)(
    "refuses invalid paid options before dispatch",
    async (overrides) => {
      const f = fixture("fal", endpoints.fal, "fixture-key");
      await expect(
        f.service.generateImage({ prompt: "draw", ...overrides, paidImageProvider: "fal" }),
      ).rejects.toThrow();
      expect(f.get).not.toHaveBeenCalled();
      expect(f.fetch).not.toHaveBeenCalled();
    },
  );

  it("fails paid usage for oversize and malformed bodies without disclosing response text", async () => {
    const f = fixture("fal", endpoints.fal, "fixture-key");
    f.fetch.mockResolvedValueOnce(new Response("fixture-key", { headers: { "content-length": "67108865" } }));
    f.fetch.mockResolvedValueOnce(new Response("fixture-key", { status: 200 }));
    for (let i = 0; i < 2; i++) {
      const pending = f.service.generateImage({ paidImageProvider: "fal", prompt: "draw" });
      await expect(pending).rejects.toThrow(/unreadable/i);
      await expect(pending).rejects.not.toThrow("fixture-key");
    }
    expect(f.usage.fail).toHaveBeenCalledTimes(2);
    expect(f.usage.succeed).not.toHaveBeenCalled();
  });

  it("rejects a mismatched OpenRouter model and count above one", async () => {
    const f = fixture("openrouter", endpoints.openrouter, "fixture-key");
    await expect(f.service.generateImage({ paidImageProvider: "openrouter", prompt: "draw", n: 2 })).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled();
    f.fetch.mockResolvedValueOnce(
      Response.json({ model: "x-ai/grok-imagine-image", usage: { cost: 0.04 }, choices: [] }),
    );
    await expect(f.service.generateImage({ paidImageProvider: "openrouter", prompt: "draw" })).rejects.toThrow(
      /different model/i,
    );
    expect(f.usage.observe).toHaveBeenCalledWith(expect.objectContaining({ cost_usd: 0.04 }));
    expect(f.usage.fail).toHaveBeenCalledOnce();
  });

  it("keeps redirect and provider error responses secret-free", async () => {
    const f = fixture("fal", endpoints.fal, "fixture-key");
    for (const status of [302, 429]) {
      f.fetch.mockResolvedValueOnce(
        new Response("fixture-key", { status, headers: { location: "https://proxy.example.com" } }),
      );
      const result = f.service.generateImage({ paidImageProvider: "fal", prompt: "draw" });
      await expect(result).rejects.toThrow(String(status));
      await expect(result).rejects.not.toThrow("fixture-key");
    }
    expect(f.fetch).toHaveBeenCalledTimes(2);
  });
});
