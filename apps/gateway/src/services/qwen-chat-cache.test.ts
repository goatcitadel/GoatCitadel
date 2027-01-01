import type { LlamaCppRuntimeStatus } from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";
import type { LlmProviderJsonRequestInput } from "./llm-provider-adapter.js";
import { LlmService } from "./llm-service.js";
import { managedQwenPayload } from "./qwen-chat-cache.js";

vi.mock("./llm-provider-fetch.js", () => ({
  fetchLlmProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));

const model = "Qwen4-35B-A3B";
const baseUrl = "http://127.0.0.1:8080/v1";
const at = new Date().toISOString();
const ready: LlamaCppRuntimeStatus = {
  enabled: true,
  healthy: true,
  pid: 123,
  processState: "running",
  desiredState: "running",
  launchProfile: "qwen4-shared-cache",
  cacheWarmup: "completed",
  activeModelId: model,
  updatedAt: at,
  baseUrl,
  leaseDiagnostics: {
    ownership: "owned",
    state: "active",
    activeLeaseCount: 1,
    purposes: [],
    persistentDemand: { api: true, manual: false, autostart: false },
    evidence: { lastProbe: { healthy: true, at } },
  },
};
const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object" } } });
const clock = tool("time.now");
const search = tool("session.search");
const initial = [
  { role: "system", content: "Stable guidance" },
  { role: "user", content: "Check time" },
];
function request(): LlmProviderJsonRequestInput {
  return {
    model,
    target: { url: baseUrl + "/chat/completions", headers: {} },
    resolved: {
      provider: {
        providerId: "llamacpp",
        baseUrl,
        label: "Local",
        defaultModel: model,
        apiStyle: "openai-chat-completions",
      },
    },
    attribution: { callKind: "chat_initial", sessionId: "s1", turnId: "t1" },
    transportAttemptIndex: 0,
    timeoutMs: 60000,
    payload: {
      model,
      cache_prompt: true,
      messages: initial,
      tools: [clock, search],
      tool_choice: "auto",
      stream: true,
    },
  };
}
const managed = { status: () => ready };

describe("managed Qwen cache", () => {
  it("routes both streaming and JSON completion payloads after the provider resolves", async () => {
    const service = new LlmService(
      { activeProviderId: "llamacpp", activeModel: model, providers: [request().resolved.provider] },
      {},
      { managedChat: { ...managed, reserve: vi.fn() } },
    );
    const bodies: Record<string, unknown>[] = [];
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      bodies.push(payload);
      if (payload.stream)
        return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] });
    });
    try {
      const prompt = {
        providerId: "llamacpp",
        model,
        messages: [{ role: "user" as const, content: "Check the time" }],
      };
      const chunks = [];
      for await (const chunk of service.chatCompletionsStream(
        { ...prompt, tools: [clock, search] },
        { callKind: "chat_initial" },
      )) {
        chunks.push(chunk);
      }
      expect(chunks.length).toBeGreaterThan(0);
      await service.chatCompletions(prompt, { callKind: "utility", utilityKind: "commitment_classification" });
      expect(bodies).toMatchObject([
        { stream: true, cache_prompt: true, id_slot: 0, tools: [search, clock], messages: prompt.messages },
        { stream: false, cache_prompt: true, id_slot: 1, messages: prompt.messages },
      ]);
    } finally {
      send.mockRestore();
    }
  });

  it("keeps the tool header stable across rank changes, without changing history or the admitted tool set", () => {
    const first = request();
    const result = managedQwenPayload(first, managed);
    expect(result).toEqual({ ...first.payload, id_slot: 0, tools: [search, clock] });
    expect(first.payload.tools).toEqual([clock, search]);
    const next = request();
    next.attribution.callKind = "chat_tool_loop";
    next.payload.tools = [search, clock];
    next.payload.messages = [
      ...initial,
      { role: "assistant", content: "12:30" },
      { role: "user", content: "And in UTC?" },
    ];
    const follow = managedQwenPayload(next, managed);
    expect(follow.tools).toEqual(result.tools);
    expect(follow.messages).toBe(next.payload.messages);
    expect(follow.id_slot).toBe(0);

    const other = request();
    other.attribution.sessionId = "s2";
    other.payload.messages = [{ role: "user", content: "Hello" }];
    other.payload.tools = [clock];
    expect(managedQwenPayload(other, managed)).toEqual({ ...other.payload, id_slot: 0 });
  });

  it("keeps a background classification out of the foreground slot", () => {
    const input = request();
    input.attribution = { callKind: "utility", utilityKind: "commitment_classification" };
    input.payload.stream = false;
    expect(managedQwenPayload(input, managed)).toEqual({ ...input.payload, id_slot: 1 });
  });

  it("leaves ambiguous and non-function tool ordering alone", () => {
    for (const tools of [
      [clock, search, clock],
      [clock, search, { type: "custom" }],
    ]) {
      const input = request();
      input.payload.tools = tools;
      expect(managedQwenPayload(input, managed).tools).toBe(tools);
    }
  });

  it("requires the same fresh probe for preflight and slot hints", () => {
    const now = Date.parse(at);
    const time = vi.spyOn(Date, "now").mockReturnValue(now);
    const input = request();
    const lease = ready.leaseDiagnostics!;
    const reserve = vi.fn();
    let probeAt = at;
    const status = () => ({
      ...ready,
      leaseDiagnostics: { ...lease, evidence: { ...lease.evidence, lastProbe: { healthy: true, at: probeAt } } },
    });
    try {
      const service = new LlmService(
        { activeProviderId: "llamacpp", activeModel: model, providers: [input.resolved.provider] },
        {},
        { managedChat: { status, reserve } },
      );
      for (const age of [60_000, 60_001, -1, Number.NaN]) {
        probeAt = Number.isNaN(age) ? "invalid" : new Date(now - age).toISOString();
        expect(service.hasReadyManagedChatModel("llamacpp", baseUrl, model)).toBe(false);
        expect(managedQwenPayload(input, { status })).toBe(input.payload);
      }
      expect(reserve).not.toHaveBeenCalled();
      probeAt = new Date(now - 59_999).toISOString();
      expect(service.hasReadyManagedChatModel("llamacpp", baseUrl, model)).toBe(true);
      expect(managedQwenPayload(input, { status })).toMatchObject({ id_slot: 0, tools: [search, clock] });
      expect(reserve).toHaveBeenCalledOnce();
    } finally {
      time.mockRestore();
    }
  });

  it("does not pin unowned, cold or mismatched runtimes", () => {
    const input = request();
    for (const override of [
      { leaseDiagnostics: undefined },
      { cacheWarmup: undefined },
      { healthy: false },
      { launchProfile: undefined },
      { activeModelId: "other" },
      { baseUrl: baseUrl + "2" },
    ]) {
      expect(managedQwenPayload(input, { status: () => ({ ...ready, ...override }) })).toBe(input.payload);
    }
    expect(managedQwenPayload(input)).toBe(input.payload);
  });

  it("never sends slot hints through alternate routes", () => {
    const status = vi.fn(() => ready);
    const input = request();
    input.target.proxyOrigin = "https://proxy.invalid";
    expect(managedQwenPayload(input, { status })).toBe(input.payload);
    delete input.target.proxyOrigin;
    input.target.url += "/other";
    expect(managedQwenPayload(input, { status })).toBe(input.payload);
    expect(status).not.toHaveBeenCalled();
  });
});
