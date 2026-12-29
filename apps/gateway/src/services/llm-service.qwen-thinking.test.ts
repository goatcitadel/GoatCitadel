import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionReasoningEffort } from "@goatcitadel/contracts";
import { markOpenEndedReply } from "./chat-open-ended-reply.js";
import { QWEN_THINKING_OFF } from "./local-chat-prompt.js";
import { LlmService } from "./llm-service.js";

vi.mock("./llm-provider-fetch.js", () => ({
  fetchLlmProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));

const QWEN = "Qwen4-35B-A3B";

function createService(model = QWEN) {
  return new LlmService(
    {
      activeProviderId: "llamacpp",
      activeModel: model,
      providers: [
        {
          providerId: "llamacpp",
          label: "llama.cpp",
          baseUrl: "http://127.0.0.1:8080/v1",
          apiStyle: "openai-chat-completions",
          defaultModel: model,
          // As the installed app has it.
          capabilities: { reasoning: false } as never,
        },
      ],
    },
    process.env,
    { secretStore: { getSync: () => undefined, isAvailable: () => false } as never },
  );
}

async function sentPayload(effort: ChatCompletionReasoningEffort, model = QWEN) {
  const payloads: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const body = { choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  await createService(model).chatCompletions({
    providerId: "llamacpp",
    model,
    messages: [{ role: "user", content: "hello" }],
    reasoning: { effort },
  });
  return payloads[0]!;
}

afterEach(() => vi.unstubAllGlobals());

describe("thinking levels of a local Qwen4 model", () => {
  it("offers the levels its template knows, and only Off for other local models", () => {
    const levels = ["none", "low", "high", "xhigh"];
    expect(createService().getDispatchReasoningEfforts("llamacpp", QWEN)).toEqual(levels);
    expect(createService().getDispatchReasoningEfforts("llamacpp", `${QWEN}-UD-Q4_K_M`)).toEqual(levels);
    expect(createService("other").getDispatchReasoningEfforts("llamacpp", "other")).toEqual(["none"]);
  });

  it("lists them with the model while its server is off, which is what the picker reads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    const models = await createService().listModels("llamacpp");
    expect(models.find((model) => model.id === QWEN)?.reasoningEfforts).toEqual(["none", "low", "high", "xhigh"]);
  });

  it.each(["low", "high", "xhigh"] as const)("sends %s to the server", async (effort) => {
    expect((await sentPayload(effort)).chat_template_kwargs).toEqual({
      enable_thinking: true,
      reasoning_effort: effort,
    });
  });

  // A saved chat or scheduled job can carry a level another model offered. The template refuses unknown ones.
  it.each([
    ["medium", "low"],
    ["max", "xhigh"],
  ] as const)("sends the nearest lower level instead of %s", async (requested, sent) => {
    expect((await sentPayload(requested)).chat_template_kwargs).toMatchObject({ reasoning_effort: sent });
  });

  it("keeps Off as the cache warm-up sends it", async () => {
    expect(await sentPayload("none")).toMatchObject(QWEN_THINKING_OFF);
  });
});

describe("thinking that the caller did not ask to see", () => {
  async function streamed(openEnded: boolean) {
    const frames = [
      { choices: [{ index: 0, delta: { reasoning_content: "PRIVATE-THOUGHT" } }] },
      { choices: [{ index: 0, delta: { reasoning_content: "PRIVATE-THOUGHT" } }] },
      { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
    ];
    const body = [...frames.map((frame) => JSON.stringify(frame)), "[DONE]"]
      .map((data) => `data: ${data}\n\n`)
      .join("");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })),
    );
    const request = { providerId: "llamacpp", model: QWEN, messages: [{ role: "user" as const, content: "hello" }] };
    const chunks: unknown[] = [];
    for await (const chunk of createService().chatCompletionsStream(
      openEnded ? markOpenEndedReply(request) : request,
    )) {
      chunks.push(chunk);
    }
    return chunks;
  }

  it("shows the stall watchdog an open-ended reply is moving, without the thinking itself", async () => {
    const [open, sized] = [await streamed(true), await streamed(false)];
    expect(open.length).toBe(sized.length + 2);
    expect(JSON.stringify(open)).not.toContain("PRIVATE-THOUGHT");
    expect(JSON.stringify(open)).not.toContain("reasoning_content");
  });
});
