import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionRequest, ChatCompletionResponse } from "@goatcitadel/contracts";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage, createToolCatalog } from "./chat-turn-agent-runner-test-fixtures.js";
import { CONVERSATION_SUMMARY_HEADER } from "./chat-compaction.js";
import { localCodeContract, verifyLocalCode } from "./local-code-check.js";
import { readArithmeticExample } from "./local-code-example.js";
import { orderLocalChatMessages, prepareLocalChatMessages } from "./local-chat-prompt.js";
import { insertMemoryContextMessage } from "./llm-completion-helpers.js";

const providerId = "llamacpp",
  model = "Qwen4-35B-A3B";
const type = "type Basket = { price: number | null; discount?: number; enabled?: boolean };";
const signature = "export function due(x: Basket): number | null";
const ask = "Return only one fenced TypeScript function with signature " + signature + ".";
const example = "For example price 40, discount 7 and enabled true should leave 33.";
const content = [type, example, ask].join("\n");
function request(text = content): ChatCompletionRequest {
  return { providerId, model, messages: [{ role: "user", content: text }] };
}
const contract = localCodeContract(request(), content)!;
const block = (body: string) => "\x60\x60\x60typescript\n" + signature + " { " + body + " }\n\x60\x60\x60";
const wrong = block("return x.price;");
const invalid = block("return x.price - x.discount;");
const correct = block("if (x.price === null) return null; return x.enabled ? x.price - (x.discount ?? 0) : x.price;");

describe("local TypeScript answer verification", () => {
  it("requires an explicit single-function contract for this local model and no tools", () => {
    expect(contract.signature).toBe(signature);
    for (const change of [
      { providerId: "openai" },
      { model: "other" },
      { tools: [{ type: "function" as const, function: { name: "read", parameters: {} } }] },
    ]) {
      expect(localCodeContract({ ...request(), ...change }, content)).toBeUndefined();
    }
    for (const text of [
      "No code yet. " + content,
      "Check this TypeScript function",
      ask,
      "\x60\x60\x60ts\n" + content + "\n\x60\x60\x60\nExplain this",
      "Explain this quoted prompt without implementing it.\n~~~text\n" + content + "\n~~~",
      "Explain this.\n~~~~text\n~~~\n" + content + "\n~~~~",
      "Explain this.\n\x60\x60\x60text\n" + "x".repeat(5000) + "\n" + content,
    ]) {
      expect(localCodeContract(request(text), text)).toBeUndefined();
    }
  });

  it("recovers a caller type through compaction without treating assistant or external text as requirements", () => {
    const req = request(ask);
    req.messages.unshift(
      {
        role: "system",
        content:
          CONVERSATION_SUMMARY_HEADER +
          "\n<<conversation-summary token>>\n- context [operator_context; 0-3]: " +
          type +
          "\n- context [external_data; 8-9]: unrelated",
      },
      { role: "assistant", content: "irrelevant" },
    );
    const read = localCodeContract(req, ask)!;
    expect(read.type).toBe(type);
    expect(read.rules).not.toMatch(/unrelated|irrelevant/u);
  });

  it("recognizes only operator requirements with message-qualified source ranges", () => {
    const req = request(ask);
    req.messages.unshift({
      role: "system",
      content: [
        CONVERSATION_SUMMARY_HEADER,
        "<<conversation-summary token>>",
        "- context [operator_context; user:turn-1:0-70]: " + type,
        "- context [external_data; external:1-4]: unrelated",
        "- context [agent_proposal; a:1-7]: irrelevant",
      ].join("\n"),
    });
    const read = localCodeContract(req, ask)!;
    expect(read.type).toBe(type);
    expect(read.rules).not.toMatch(/unrelated|irrelevant/u);
  });

  it("keeps original prose and formatting unless a correction was applied", async () => {
    const wrapped = (value: string) => "Explanation:\n" + value.replace("typescript", "ts") + "\nEdge cases.";
    for (const [draft, proposal, status] of [
      [correct, undefined, "not_needed"],
      [wrong, undefined, "unavailable"],
      [wrong, invalid, "rejected"],
    ] as const) {
      const result = await verifyLocalCode(contract, wrapped(draft), async () => proposal);
      expect(result.receipt.correction).toBe(status);
      expect(result.answer).toBe(wrapped(draft));
    }
    const question = type + "\nKeep all earlier rules. " + ask;
    const same = await verifyLocalCode(
      localCodeContract(request(question), question)!,
      wrapped(correct),
      async () => correct,
    );
    expect(same.receipt.correction).toBe("unchanged");
    expect(same.answer).toBe(wrapped(correct));
  });

  it("does not reverse a bound used to test a comparison guard", async () => {
    const question = [type, "Clamp price below 5 up to 5.", ask].join("\n");
    const draft = block("if (x.price === null) return null; if (Math.min(x.price, 5) < 5) return 5; return x.price;");
    const propose = vi.fn();
    const result = await verifyLocalCode(localCodeContract(request(question), question)!, draft, propose);
    expect(result.answer).toBe(draft);
    expect(result.receipt.correction).toBe("not_needed");
    expect(propose).not.toHaveBeenCalled();
  });

  it("keeps a matching result without calling the model again", async () => {
    const propose = vi.fn();
    const result = await verifyLocalCode(contract, correct, propose);
    expect(result).toMatchObject({
      answer: correct,
      receipt: { correction: "not_needed", diagnostics: [], example: "matched" },
    });
    expect(propose).not.toHaveBeenCalled();
  });

  it.each([
    ["Clamp price below 5 up to 5.", "Math.min(x.price, 5)", "max", 12, 12],
    ["Clamp price above 7.5 down to 7.5.", "Math.max(7.5, x.price)", "min", 10, 7.5],
  ] as const)(
    "rechecks a single reversed bound without running the draft: %s",
    async (rule, call, method, price, expected) => {
      const question = [type, rule, "For example price " + price + " should yield " + expected + ".", ask].join("\n");
      const input = localCodeContract(request(question), question)!;
      const body = "/* Math.min(3, 4) */\r\nif (x.price === null) return null; return " + call + ";";
      const propose = vi.fn();
      const result = await verifyLocalCode(input, block(body), propose);
      expect(result.answer).toEqual(block(body.replace(call, call.replace(/min|max/u, method))));
      expect(result.receipt).toMatchObject({
        correction: "applied",
        staticClamp: method,
        initialExample: "mismatched",
        example: "matched",
        diagnostics: [],
        unresolved: 0,
      });
      expect(propose).not.toHaveBeenCalled();
    },
  );

  it("binds a prior instruction to the one introduced field and preserves unrelated caps", async () => {
    const question = type + "\nKeep all earlier rules. " + ask;
    const req = request(question);
    req.messages.unshift({
      role: "user",
      content:
        "Add optional discount. Use zero by default. Reject invalid entries. Clamp valid values below 2 up to 2.",
    });
    const draft = block(
      "if (x.discount === undefined) return 0; return Math.min(x.discount, 2) + Math.min(x.price ?? 0, 2);",
    );
    const result = await verifyLocalCode(localCodeContract(req, question)!, draft, vi.fn());
    expect(result.answer).toBe(draft.replace("min(x.discount", "max(x.discount"));
    expect(result.receipt.staticClamp).toBe("max");
  });

  it.each([
    "Instead, cap price at 5; replace the earlier lower bound.",
    "Price must be at most 5.",
    "Ignore the previous floor.",
  ])("does not enforce an obsolete floor after: %s", async (replacement) => {
    const question = [type, replacement, ask].join("\n");
    const req = request(question);
    req.messages.unshift({ role: "user", content: "Clamp price below 5 up to 5." });
    const draft = block("if (x.price === null) return null; return Math.min(x.price, 5);");
    const result = await verifyLocalCode(localCodeContract(req, question)!, draft, vi.fn());
    expect(result.answer).toBe(draft);
    expect(result.receipt.staticClamp).toBeUndefined();
  });

  it.each([
    "return x.price + 5 - Math.min(x.price, 5);",
    "return x.price + 5 + Math.min(x.price, 5) * -1;",
    "const low = Math.min(x.price, 5); if (low < 5) return 5; return x.price;",
    "return Math.min(x.price, 5) === 5 ? x.price : 5;",
  ])("preserves a bound used as an intermediate value: %s", async (body) => {
    const question = [type, "Clamp price below 5 up to 5.", ask].join("\n");
    const draft = block("if (x.price === null) return null; " + body);
    const propose = vi.fn();
    const result = await verifyLocalCode(localCodeContract(request(question), question)!, draft, propose);
    expect(result.answer).toBe(draft);
    expect(result.receipt.correction).toBe("not_needed");
    expect(propose).not.toHaveBeenCalled();
  });

  it("accepts decimal rounding without requesting a hard-coded replacement", async () => {
    const question = [type, "Multiply price by three. For example price 1.1 should give 3.3.", ask].join("\n");
    const draft = block("if (x.price === null) return null; return x.price * 3;");
    const propose = vi.fn(async () => block("return 3.3;"));
    const result = await verifyLocalCode(localCodeContract(request(question), question)!, draft, propose);
    expect(result.answer).toBe(draft);
    expect(result.receipt.example).toBe("matched");
    expect(propose).not.toHaveBeenCalled();
  });

  it.each([
    ["3.30001", "3.3"],
    ["0.00000000000000001", "0.00000000000000002"],
    ["9007199254740990", "9007199254740991"],
    ["null", "0"],
  ])("distinguishes %s from %s in examples", async (actual, expected) => {
    const question = [type, "For example price 1 should give " + expected + ".", ask].join("\n");
    const draft = block("return " + actual + ";");
    const result = await verifyLocalCode(localCodeContract(request(question), question)!, draft, vi.fn());
    expect(result.receipt.example).toBe("mismatched");
  });

  it("leaves uncertain edits to the private review and never accepts a failing example", async () => {
    const rule = "Clamp price below 5 up to 5.";
    const body = "if (x.price === null) return null; return Math.min(x.price, 5);";
    for (const [instruction, code] of [
      ["Do not clamp price below 5 up to 5.", body],
      ["Add optional price. Clamp shipping below 5 up to 5.", body],
      [rule, "const f = (x: { price: number }) => Math.min(x.price, 5); return f({price:8});"],
      [rule + " Clamp price above 9 down to 9.", body],
      [rule + " For example price 12 should return 10.", body],
      [rule, body.replace("5);", "5) + Math.min(5, x.price);")],
      [rule, body.replace("5);", "6);")],
      [rule, "const Math = {min: (x: number, y: number) => x + y}; " + body],
      [rule, body.replace("if (x.price === null) return null; ", "")],
      ["Clamp discount below 5 up to 5.", body],
    ] as const) {
      const question = [type, instruction, "Keep all earlier rules.", ask].join("\n");
      const propose = vi.fn(async () => undefined);
      const draft = block(code);
      const result = await verifyLocalCode(localCodeContract(request(question), question)!, draft, propose);
      expect(result.answer).toEqual(draft);
      expect(result.receipt.staticClamp).toBeUndefined();
      expect(propose).toHaveBeenCalledTimes(1);
    }
  });

  it("rechecks a corrected proposal that fixed the typing but reversed a lower bound", async () => {
    const question = [type, "Clamp price below 5 up to 5. For example price 3 should give 5.", ask].join("\n");
    const draft = block("return Math.min(5, x.price);");
    const proposed = block("if (x.price === null) return null; return Math.min(5, x.price);");
    const propose = vi.fn(async () => proposed);
    const result = await verifyLocalCode(localCodeContract(request(question), question)!, draft, propose);
    expect(propose).toHaveBeenCalledTimes(1);
    expect(result.answer).toBe(proposed.replace("Math.min", "Math.max"));
    expect(result.receipt.initialDiagnostics?.length).toBeGreaterThan(0);
    expect(result.receipt).toMatchObject({
      correction: "applied",
      staticClamp: "max",
      example: "matched",
      diagnostics: [],
    });
  });

  it("detects arithmetic disagreement despite a clean compile and keeps only the corrected function", async () => {
    const propose = vi.fn(async () => "A draft:\n" + wrong + "\nFinal:\n" + correct);
    const result = await verifyLocalCode(contract, wrong, propose);
    expect(propose).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(propose.mock.calls)).toContain("40 instead of 33");
    expect(result).toMatchObject({
      answer: correct,
      receipt: { initialDiagnostics: [], initialExample: "mismatched", example: "matched", correction: "applied" },
    });
  });

  it("does not exchange a failed example for a type error, an unknown result or a broken signature", async () => {
    for (const response of [
      undefined,
      "I don't know",
      invalid,
      correct.replace("due", "other"),
      block("return Number.parseInt('33');"),
      block("return 9;"),
    ]) {
      const propose = vi.fn(async () => response);
      const result = await verifyLocalCode(contract, wrong, propose);
      expect(result.answer).toBe(wrong);
      expect(result.receipt.correction).toBe(response ? "rejected" : "unavailable");
      expect(propose).toHaveBeenCalledTimes(1);
    }
  });

  it("reports type errors and rechecks the proposal, without evaluating generated code", async () => {
    const result = await verifyLocalCode(contract, invalid, async () => correct);
    expect(result.receipt.initialDiagnostics?.length).toBeGreaterThan(0);
    expect(result.receipt.diagnostics).toEqual([]);
    expect(result.answer).toBe(correct);
    expect(
      (await verifyLocalCode(contract, block("// @ts-ignore\nreturn x.price - 7;"), vi.fn())).receipt.correction,
    ).toBe("unsupported");
    expect(readArithmeticExample("For example price 7 and price 4 should yield 3.")).toBeUndefined();
  });

  it("handles zero-padded examples and ambiguous or oversized values without throwing", () => {
    expect(readArithmeticExample("For example price 0040 should yield 0033.")?.expected).toBe(33);
    expect(readArithmeticExample("For example price 1 should return " + "9".repeat(340) + ".")).toBeUndefined();
  });

  it("rejects a correction that drops an existing input or violates the arithmetic restriction", async () => {
    const change = [type, "Use only local arithmetic. Preserve the earlier rules about price and discount.", ask].join(
      "\n",
    );
    const cumulative = localCodeContract(request(change), change)!;
    const earlier = block("return x.price === null ? null : x.price - (x.discount ?? 0);");
    for (const reply of [wrong, block("x.price = 10; return x.price - (x.discount ?? 0);")]) {
      const result = await verifyLocalCode(cumulative, earlier, async () => reply);
      expect(result.receipt.correction).toBe("rejected");
      expect(result.answer).toBe(earlier);
    }
  });

  it("checks branches, local values and rounding without assuming support for unknown expressions", async () => {
    const code = block(
      "if (x.price === null || !Number.isFinite(x.price)) return null; let y = x.price; if (x.enabled && x.discount !== undefined) { y = Math.max(0, y - Math.ceil(x.discount)); } return y;",
    );
    expect((await verifyLocalCode(contract, code, vi.fn())).receipt.example).toBe("matched");
    const unsupported = block("return [33].at(0) ?? 0;");
    expect((await verifyLocalCode(contract, unsupported, vi.fn())).receipt.example).toBe("unsupported");
  });
});

function turn(): ChatTurnAgentRunnerInput {
  return {
    sessionId: randomUUID(),
    turnId: randomUUID(),
    userMessageId: randomUUID(),
    content,
    mode: "chat",
    providerId,
    model,
    webMode: "off",
    memoryMode: "off",
    thinkingLevel: "off",
    toolAutonomy: "manual",
    historyMessages: request().messages,
  };
}
const completion = (value: string): ChatCompletionResponse => ({
  model,
  choices: [{ index: 0, message: { role: "assistant", content: value }, finish_reason: "stop" }],
  usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
});
function harness(
  options: {
    local?: boolean;
    window?: number;
    review?: () => ChatCompletionResponse;
    memory?: boolean;
    omitPrefix?: boolean;
  } = {},
) {
  const requests: ChatCompletionRequest[] = [];
  const respond = (req: ChatCompletionRequest) => {
    if (!requests.length && !options.omitPrefix) {
      const initial = options.memory
        ? insertMemoryContextMessage(req, {
            contextId: "context-1",
            contextText: "Remember the discount rule.",
            citations: [],
          } as Parameters<typeof insertMemoryContextMessage>[1]).request
        : req;
      prepareLocalChatMessages(initial, model);
    }
    requests.push({ ...req, messages: [...req.messages] });
    return requests.length === 1 ? completion(wrong) : options.review ? options.review() : completion(correct);
  };
  const invokeTool = vi.fn();
  const runner = new ChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () => createToolCatalog([]),
    isLoopbackLlamaChat: () => options.local ?? true,
    getModelContextWindow: () => options.window ?? 131072,
    createChatCompletion: async (req) => respond(req),
    createChatCompletionStream: async function* (req: ChatCompletionRequest) {
      const output = respond(req);
      yield { model: output.model, choices: [{ index: 0, delta: output.choices?.[0]?.message, finish_reason: null }] };
      yield { model: output.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: output.usage };
    },
    invokeTool,
  });
  return { runner, requests, invokeTool };
}
describe("local code check in the Chat runner", () => {
  it("counts both requests, suppresses the draft and publishes a single answer", async () => {
    const { runner, requests, invokeTool } = harness();
    const events = [];
    for await (const event of runner.runStream(turn())) events.push(event);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      providerId,
      model,
      requiredRuntimeTarget: { providerId, model },
      memory: { enabled: false },
    });
    expect(requests[1]?.tools).toBeUndefined();
    expect(requests[1]?.messages.slice(0, -2)).toEqual(orderLocalChatMessages(requests[0]!.messages, model));
    expect(events.filter((e) => e.type === "message_done").map((e) => e.content)).toEqual([correct]);
    expect(
      events
        .filter((e) => e.type === "delta")
        .map((e) => e.delta)
        .join(""),
    ).not.toContain(wrong);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(events.filter((e) => e.type === "trace_update").at(-1)?.trace?.completion).toMatchObject({
      providerCallCount: 2,
      codeVerification: { correction: "applied" },
      usage: { inputTokens: 200, outputTokens: 20 },
    });
    expect(invokeTool).not.toHaveBeenCalled();
  });
  it("keeps the original answer if the endpoint stops being local after the initial request", async () => {
    const { runner, requests } = harness({
      get local(): boolean {
        return requests.length === 0;
      },
    });
    const result = await runner.run(turn());
    expect(requests).toHaveLength(1);
    expect(result.assistantContent).toBe(wrong);
    expect(result.turnTrace.completion?.codeVerification?.correction).toBe("unavailable");
  });
  it("leaves remote Chat and turns with insufficient context alone", async () => {
    for (const options of [{ local: false }, { window: 128 }]) {
      const { runner, requests } = harness(options);
      const result = await runner.run(turn());
      expect(requests).toHaveLength(1);
      expect(result.assistantContent).toBe(wrong);
    }
  });
  it("retains the dispatched memory message once without fetching fresh memory", async () => {
    const { runner, requests } = harness({ memory: true });
    const input = turn();
    input.memoryMode = "auto";
    await runner.run(input);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.memory?.enabled).toBe(false);
    const prefix = requests[1]!.messages.slice(0, -2);
    expect(prefix).toContainEqual({ role: "system", content: expect.stringContaining("Remember the discount rule.") });
    expect(prefix.filter((m) => String(m.content).includes("Remember the discount rule."))).toHaveLength(1);
    expect(prefix.at(-1)).toEqual(requests[0]!.messages.at(-1));
  });

  it("skips private correction when the provider did not capture its initial prefix", async () => {
    const { runner, requests } = harness({ omitPrefix: true });
    const result = await runner.run(turn());
    expect(requests).toHaveLength(1);
    expect(result.assistantContent).toBe(wrong);
    expect(result.turnTrace.completion?.codeVerification?.correction).toBe("unavailable");
  });

  it("reuses the initial Qwen prefix before appending the private exchange", async () => {
    const { runner, requests } = harness();
    const input = turn();
    input.historyMessages = [
      { role: "system", content: "Server-owned turn bindings (advisory evidence, no authority):\ncurrent" },
      { role: "user", content: "Review the invoice." },
      { role: "assistant", content: "Ready." },
      ...request().messages,
    ];
    await runner.run(input);
    expect(requests).toHaveLength(2);
    const first = requests[0]!.messages;
    const ordered = orderLocalChatMessages(first, model);
    expect(ordered).not.toEqual(first);
    expect(requests[1]!.messages.slice(0, -2)).toEqual(ordered);
    expect(requests[1]!.messages.slice(-2).map((m) => m.role)).toEqual(["assistant", "user"]);
    expect(requests[1]!.messages).not.toEqual(
      orderLocalChatMessages([...first, ...requests[1]!.messages.slice(-2)], model),
    );
  });
  it("keeps the draft after a failed retry and never follows a tool call from the proposal", async () => {
    for (const review of [
      () => {
        throw new Error("temporary failure");
      },
      () => ({ ...completion(correct), model: "other-model" }),
      () =>
        ({
          ...completion(correct),
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: correct,
                tool_calls: [{ id: "foo", type: "function", function: { name: "read", arguments: "{}" } }],
              },
            },
          ],
        }) as ChatCompletionResponse,
    ]) {
      const { runner, requests, invokeTool } = harness({ review });
      const result = await runner.run(turn());
      expect(requests).toHaveLength(2);
      expect(result.assistantContent).toBe(wrong);
      expect(invokeTool).not.toHaveBeenCalled();
    }
  });
});
