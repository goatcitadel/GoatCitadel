import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatReplyLimits,
  type ChatStreamChunkDraft,
  type ChatTurnTraceRecord,
  type ToolInvokeRequest,
  type ToolInvokeResult,
} from "@goatcitadel/contracts";
import { createDefaultToolRegistry } from "@goatcitadel/policy-engine";
import { goalStepMessageId } from "./chat-goal-run-messages.js";
import type { ChatTurnAgentRunnerDeps, ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import {
  createMockStorage,
  EffectAwareChatTurnAgentRunner,
  namedToolCallCompletion,
} from "./chat-turn-agent-runner-test-fixtures.js";

const REQUEST = "Fix the rounding in src/price.ts, run the tests and add a line to the changelog.";
const FIX = "Fix the rounding in src/price.ts";
const RUN_TESTS = "Run the tests";
const CHANGELOG = "Add a line to the changelog";
const TOOLS = ["fs.write", "fs.read", "shell.exec", "browser.errand"];
const USAGE = { prompt_tokens: 1000, completion_tokens: 50 };

type ToolStep = [
  toolName: string,
  args: Record<string, unknown>,
  result?: Record<string, unknown> | "approval",
  saidBefore?: string,
];
type Step = string | Error | ToolStep | { cutOff: string } | (() => Step);
const edit = (path: string): ToolStep => ["fs.write", { path, content: "x" }, { path, bytesWritten: 1 }];
const tests = (exitCode = 0, stdout = "12 passed"): ToolStep => [
  "shell.exec",
  { command: "pnpm test" },
  { command: "pnpm test", exitCode, stdout },
];
const compared = (things: Record<string, string[]>) =>
  JSON.stringify({ things: Object.entries(things).map(([thing, shownBy]) => ({ thing, shownBy })), unsupported: [] });
const ALL_BUT_TESTS = compared({ [FIX]: ["r1"], [RUN_TESTS]: [], [CHANGELOG]: ["r2"] });
/** What the server says by itself when that wasn't compared any more. */
const TESTS_FAILED = { text: RUN_TESTS, state: "unconfirmed", reason: "The tests failed the last time they ran." };
const ALL = compared({ [FIX]: ["r1"], [RUN_TESTS]: ["r3"], [CHANGELOG]: ["r2"] });

function text(content: string, finish_reason = "stop"): ChatCompletionResponse {
  return {
    model: "glm-5",
    usage: USAGE,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason }],
  } as ChatCompletionResponse;
}

function turnInput(overrides: Partial<ChatTurnAgentRunnerInput> = {}): ChatTurnAgentRunnerInput {
  const content = overrides.content ?? REQUEST;
  return {
    sessionId: "session-1",
    turnId: "turn-1",
    userMessageId: "message-1",
    policyRunId: "run-1",
    content,
    mode: "chat",
    providerId: "glm",
    model: "glm-5",
    webMode: "auto",
    memoryMode: "off",
    retrievalMode: "standard",
    thinkingLevel: "standard",
    toolAutonomy: "safe_auto",
    historyMessages: [{ role: "user", content }],
    ...overrides,
  };
}

interface Script {
  steps: Step[];
  comparisons?: (string | Error | (() => string | Error))[];
  /** What the model writes when it is asked to close or complete an answer, so without tools. */
  closing?: string | (() => Step);
  contextWindow?: number;
  on?: boolean;
  limits?: ChatReplyLimits;
  stream?: boolean;
  /** The daily spending limit is reached after so many calls. */
  spendingLimitAfter?: number;
  storage?: ReturnType<typeof createMockStorage>;
}

interface SavedTraces {
  chatTurnTraces: { get(turnId: string): ChatTurnTraceRecord; patch(turnId: string, patch: object): void };
  chatToolRuns: { listByTurn(turnId: string): { toolRunId: string }[]; patch(toolRunId: string, patch: object): void };
}

const isComparison = (request: ChatCompletionRequest) =>
  String(request.messages[0]?.content).startsWith("You compare finished work with what was asked.");

function harness(script: Script) {
  const requests: ChatCompletionRequest[] = [];
  const steps = [...script.steps];
  const comparisons = [...(script.comparisons ?? [])];
  let result: ToolStep[2];
  const answer = (request: ChatCompletionRequest): ChatCompletionResponse => {
    requests.push({ ...request, messages: [...request.messages] });
    const listed = isComparison(request) ? comparisons.shift() : request.tools?.length ? steps.shift() : script.closing;
    const next = typeof listed === "function" ? listed() : listed;
    if (next instanceof Error) throw next;
    if (next === undefined || typeof next === "function") throw new Error("The script has no answer for this call.");
    if (typeof next === "string") return text(next);
    if ("cutOff" in next) return text(next.cutOff, "length");
    result = next[2];
    const call = namedToolCallCompletion(next[0], next[1]);
    if (next[3]) call.choices![0]!.message!.content = next[3];
    return { ...call, usage: USAGE } as ChatCompletionResponse;
  };
  const invokeTool = vi.fn(async (request: ToolInvokeRequest): Promise<ToolInvokeResult> => {
    const base = { policyReason: "allowed", auditEventId: `audit-${request.toolName}` };
    return result === "approval"
      ? { ...base, outcome: "approval_required", approvalId: "approval-1" }
      : { ...base, outcome: "executed", ...(result ? { result } : {}) };
  });
  const storage = script.storage ?? createMockStorage();
  Object.assign(storage as object, {
    chatMessages: { get: async () => ({ role: "user", sourceAuthority: "operator" }) },
    chatSideChats: { getByChildSession: async () => undefined },
    chatSessionMeta: { get: async () => undefined },
  });
  const runner = new EffectAwareChatTurnAgentRunner({
    storage: storage as never,
    listToolCatalog: () =>
      createDefaultToolRegistry()
        .toCatalog()
        .filter((tool) => TOOLS.includes(tool.toolName)),
    createChatCompletion: async (request) => answer(request),
    ...(script.stream
      ? {
          createChatCompletionStream: async function* (request: ChatCompletionRequest) {
            const { tool_calls, ...said } = answer(request).choices![0]!.message!;
            yield { model: "glm-5", choices: [{ index: 0, delta: said }] };
            if (tool_calls) yield { model: "glm-5", choices: [{ index: 0, delta: { tool_calls } }] };
          } as never,
        }
      : {}),
    invokeTool,
    inspectToolAccess: async () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
    toolExposureFlagEnabled: async (flag) => flag === "browserErrandsEnabled",
    chatFinishedWorkCheckV1Enabled: async () => script.on ?? true,
    readReplyLimits: () => script.limits,
    getModelContextWindow: () => script.contextWindow,
    dailySpending: {
      readStopFor: async () =>
        requests.length >= (script.spendingLimitAfter ?? Infinity) ? "Today's limit is reached." : undefined,
      runClosingAnswer: (work) => work(),
    },
  } as ChatTurnAgentRunnerDeps);
  const readSaved = () => (storage as unknown as SavedTraces).chatTurnTraces.get("turn-1").routing.finishedWork;
  const run = async (input = turnInput()) => {
    const chunks: ChatStreamChunkDraft[] = [];
    const saved: ReturnType<typeof readSaved>[] = [];
    for await (const chunk of runner.runStream(input)) {
      chunks.push(chunk);
      if (chunk.type === "trace_update" && chunk.trace.routing.finishedWork?.earlier) saved.push(readSaved());
    }
    const traces = chunks.flatMap((chunk) =>
      chunk.type === "trace_update" ? [chunk.trace as ChatTurnTraceRecord] : [],
    );
    const done = chunks.findLast((chunk) => chunk.type === "message_done");
    const trace = traces.at(-1)!;
    return {
      chunks,
      trace,
      answer: done?.type === "message_done" ? done.content : undefined,
      finishedWork: trace.routing.finishedWork,
      phases: traces
        .flatMap((entry) => entry.routing.finishedWork?.phase ?? [])
        .filter((phase, at, all) => phase !== all[at - 1]),
      /** The text on the screen each time it starts again, and at the end. */
      shown: chunks.reduce<string[]>(
        (texts, chunk) =>
          chunk.type === "message_start"
            ? [...texts, ""]
            : chunk.type === "delta"
              ? [...texts.slice(0, -1), texts.at(-1)! + chunk.delta]
              : texts,
        [""],
      ),
      /** What was saved each time the stream says that the reply is compared, goes on or is over. */
      saved,
    };
  };
  return { run, requests, invokeTool, storage, readSaved, comparing: () => requests.filter(isComparison) };
}

const states = (trace: ChatTurnTraceRecord) =>
  trace.routing.finishedWork?.things.map(({ text: thing, state }) => [thing, state]);

/** What the comparison finds never makes a reply count as cut short or failed. */
function expectFinished(trace: ChatTurnTraceRecord) {
  expect(trace).toMatchObject({ status: "completed", completion: { status: "complete" } });
  expect(trace.failure).toBeUndefined();
  expect(trace.completion?.degraded).toBeUndefined();
}

describe("replies that are not compared", () => {
  it("makes no extra call for a short question", async () => {
    const { run, requests } = harness({ steps: ["Paris."] });
    const content = "What is the capital of France?";
    const { answer, finishedWork } = await run(turnInput({ content }));
    expect(answer).toBe("Paris.");
    expect(requests).toHaveLength(1);
    expect(finishedWork).toBeUndefined();
  });

  it.each<[string, Partial<ChatTurnAgentRunnerInput>]>([
    ["a goal's own step", { userMessageId: goalStepMessageId("turn-1") }],
    ["a scheduled reply", { permissionProfileId: SCHEDULED_TURN_PERMISSION_PROFILE_ID }],
    ["a quick web answer", { normalizationProfile: "quick_web" }],
    ["an evaluation", { normalizationProfile: "prompt_pack_harness" }],
    ["a reply that is not a saved run", { policyRunId: undefined }],
  ])("makes no extra call for %s", async (_name, overrides) => {
    const { run, comparing } = harness({ steps: [edit("src/price.ts"), "I fixed the rounding."] });
    const { finishedWork } = await run(turnInput(overrides));
    expect(comparing()).toHaveLength(0);
    expect(finishedWork).toBeUndefined();
  });

  it.each<[string, Partial<ChatTurnAgentRunnerInput>]>([
    ["manual tools", { toolAutonomy: "manual" }],
    ["Plan first", { planningMode: "advisory" }],
  ])("makes no extra call with %s", async (_name, overrides) => {
    const { run, comparing } = harness({
      steps: ["Here is how I would do it."],
      closing: "Here is how I would do it.",
    });
    await run(turnInput(overrides));
    expect(comparing()).toHaveLength(0);
  });

  it("makes no extra call while the setting is off", async () => {
    const { run, requests } = harness({ steps: [edit("src/price.ts"), "I fixed the rounding."], on: false });
    const { trace, finishedWork } = await run();
    expect(requests).toHaveLength(2);
    expect(trace.status).toBe("completed");
    expect(finishedWork).toBeUndefined();
  });
});

describe("a finished task", () => {
  const steps = [edit("src/price.ts"), edit("CHANGELOG.md"), tests(), "I fixed the rounding. All 12 tests pass."];

  it("costs one call without tools to the same model, and keeps the model's answer", async () => {
    const { run, requests, comparing } = harness({ steps, comparisons: [ALL] });
    const { trace, answer, phases } = await run();
    expect(requests).toHaveLength(5);
    expect(comparing()).toHaveLength(1);
    expect(comparing()[0]).toMatchObject({ providerId: "glm", model: "glm-5", memory: { enabled: false } });
    expect(comparing()[0]?.tools).toBeUndefined();
    expect(trace.status).toBe("completed");
    expect(answer).toBe("I fixed the rounding. All 12 tests pass.");
    expect(phases).toEqual(["checking", "finished"]);
    expect(states(trace)).toEqual([
      [FIX, "shown"],
      [RUN_TESTS, "shown"],
      [CHANGELOG, "shown"],
    ]);
    // The comparison is paid for like every other call of this reply.
    expect(trace.completion).toMatchObject({ providerCallCount: 5, usage: { inputTokens: 5000, outputTokens: 250 } });
  });

  it("shows an answer that did not stream before it is compared", async () => {
    const answer = `I fixed the rounding. ${"Every price is now rounded once, at the end. ".repeat(20)}`.trim();
    const { chunks, shown } = await harness({ steps: [...steps.slice(0, -1), answer], comparisons: [ALL] }).run();
    const deltas = chunks.flatMap((chunk) => (chunk.type === "delta" ? [chunk.delta] : []));
    expect(shown).toEqual([answer]);
    // Long pieces are held back until the end, because a secret could begin in one and end in the next.
    expect(Math.max(...deltas.map((delta) => delta.length))).toBeLessThanOrEqual(120);
    const checking = chunks.findIndex(
      (chunk) => chunk.type === "trace_update" && chunk.trace.routing.finishedWork?.phase === "checking",
    );
    expect(chunks.findLastIndex((chunk) => chunk.type === "delta")).toBeLessThan(checking);
    const streamed = await harness({ steps, comparisons: [ALL], stream: true }).run();
    expect(streamed.chunks.filter((chunk) => chunk.type === "delta")).toHaveLength(1);
    expect(streamed.shown).toEqual(["I fixed the rounding. All 12 tests pass."]);
  });

  it("ends as completed when only a confirmation is missing", async () => {
    const { run, comparing } = harness({
      steps: [edit("src/price.ts"), tests(), "I fixed the rounding.", "There is no changelog here."],
      comparisons: [compared({ [FIX]: ["r1"], [RUN_TESTS]: ["r2"], [CHANGELOG]: [] })],
    });
    const { trace, answer } = await run();
    // Nothing new came in the extra round, so it isn't compared a second time.
    expect(comparing()).toHaveLength(1);
    expect(trace.status).toBe("completed");
    expect(trace.failure).toBeUndefined();
    expect(answer).toBe("I fixed the rounding.\n\nThere is no changelog here.");
    expect(states(trace)?.[2]).toEqual([CHANGELOG, "unconfirmed"]);
  });

  it("stays completed when something is known to have failed, and says so only in its list", async () => {
    const { run } = harness({
      steps: [
        edit("src/price.ts"),
        edit("CHANGELOG.md"),
        tests(1, "1 failed"),
        "One test fails.",
        "I can't repair it.",
      ],
      comparisons: [ALL],
    });
    const { trace, answer, chunks } = await run();
    expect(answer).toBe("One test fails.\n\nI can't repair it.");
    expectFinished(trace);
    expect(chunks.at(-1)?.type).toBe("done");
    expect(trace.routing.finishedWork?.things[1]).toMatchObject({ text: RUN_TESTS, state: "not_done", open: true });
  });

  it("makes no further step when the reply ends with a question to the person", async () => {
    const question = "I fixed the rounding and wrote the changelog. Shall I run the tests now?";
    const { run, requests } = harness({
      steps: [edit("src/price.ts"), edit("CHANGELOG.md"), question],
      comparisons: [ALL_BUT_TESTS],
    });
    const { trace, answer } = await run();
    expect(requests).toHaveLength(4);
    expect(answer).toBe(question);
    expect(trace.status).toBe("completed");
    expect(trace.routing.finishedWork?.things[1]).toEqual({ text: RUN_TESTS, state: "waiting", toolRunIds: [] });
  });

  it("answers what the person sent while the work was compared", async () => {
    const sent: { role: "user"; content: string }[] = [];
    const { run, requests, comparing } = harness({
      steps: [...steps, edit("src/tax.ts"), "I also fixed the rounding in src/tax.ts."],
      comparisons: [
        () => {
          sent.push({ role: "user", content: "[Steer] Fix the rounding in src/tax.ts as well." });
          return ALL;
        },
        compared({ [FIX]: ["r1"], [RUN_TESTS]: ["r3"], "Fix the rounding in src/tax.ts": ["r4"] }),
      ],
    });
    const { trace, answer, saved } = await run(turnInput({ drainSteers: async () => sent.splice(0) }));
    const first = "I fixed the rounding. All 12 tests pass.";
    expect(requests[5]?.messages.slice(-2)).toEqual([
      { role: "assistant", content: first },
      { role: "user", content: "[Steer] Fix the rounding in src/tax.ts as well." },
    ]);
    expect(saved[1]).toMatchObject({ phase: "continuing", earlier: { answer: first, comparedResults: 3 } });
    expect(comparing()).toHaveLength(2);
    expect(answer).toBe(`${first}\n\nI also fixed the rounding in src/tax.ts.`);
    expect(trace.status).toBe("completed");
    expect(states(trace)?.at(-1)).toEqual(["Fix the rounding in src/tax.ts", "shown"]);
  });

  it("saves the answer before it is compared, so a stop or a restart meanwhile can't lose it", async () => {
    const saved: unknown[] = [];
    const { run, readSaved } = harness({
      steps,
      comparisons: [
        () => {
          saved.push(readSaved());
          return ALL;
        },
      ],
    });
    await run();
    expect(saved).toEqual([
      {
        phase: "checking",
        things: [],
        earlier: { answer: "I fixed the rounding. All 12 tests pass.", comparedResults: 3 },
      },
    ]);
  });

  it("shows and saves the answer to a price search with its checked costs while it is compared", async () => {
    const stop = new AbortController();
    const content = "Research prices and shipping for a used ThinkPad X1 Carbon in online stores";
    const offer = {
      subject: "ThinkPad X1 Carbon",
      source: "store-a.example",
      seller: "Store A",
      fact: "In stock",
      step: 1,
      observedAt: "2026-01-01T10:00:00Z",
      price: 249,
      currency: "$",
    };
    const errand: ToolStep = [
      "browser.errand",
      { goal: content, scope: "read_only" },
      { outcome: "done", answer: "Store A has one.", research: { version: 1, findings: [offer] } },
    ];
    const saved: ReturnType<typeof readSaved>[] = [];
    const { run, readSaved } = harness({
      steps: [errand, "Store A has one for $249. Shipping is $9."],
      comparisons: [
        () => {
          saved.push(readSaved());
          stop.abort();
          return Object.assign(new Error("Stopped."), { name: "AbortError" });
        },
      ],
    });
    const { trace, shown } = await run(turnInput({ content, signal: stop.signal }));
    expect(trace.status).toBe("cancelled");
    const marked = [
      "Store A has one for $249. Shipping is $9 (not confirmed).",
      "",
      "Listing costs",
      "- ThinkPad X1 Carbon · Store A (store-a.example): item $249.00, shipping unknown.",
    ].join("\n");
    expect(shown.at(-1)?.startsWith(marked)).toBe(true);
    expect(saved[0]?.earlier?.answer).toBe(shown.at(-1));
  });
});

describe("a finished answer that left something out", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const first = [edit("src/price.ts"), edit("CHANGELOG.md"), "I fixed the rounding and wrote the changelog."];

  it("goes on below the answer, and then keeps only the new one that covers it", async () => {
    const whole = "I fixed the rounding and wrote the changelog. All 12 tests pass.";
    const { run, requests, comparing } = harness({
      steps: [...first, tests(), whole],
      comparisons: [ALL_BUT_TESTS, ALL],
      stream: true,
    });
    const { trace, answer, phases, shown, saved } = await run();
    expect(comparing()).toHaveLength(2);
    const [, , , , further] = requests;
    expect(further?.messages.slice(-3).map((message) => message.role)).toEqual(["assistant", "system", "user"]);
    expect(String(further?.messages.at(-1)?.content)).toContain(RUN_TESTS);
    expect(phases).toEqual(["checking", "continuing", "checking", "finished"]);
    expect(shown).toEqual([`I fixed the rounding and wrote the changelog.\n\n${whole}`]);
    // Saved first, so a stop or a restart meanwhile can't lose it.
    expect(saved[1]).toMatchObject({
      phase: "continuing",
      earlier: { answer: "I fixed the rounding and wrote the changelog.", comparedResults: 2 },
    });
    expect(saved.at(-2)).toMatchObject({ phase: "checking", earlier: { answer: whole, comparedResults: 3 } });
    // The stream shows both answers until a message has the final text, which can take a while.
    expect(saved.at(-1)).toMatchObject({ phase: "finished", earlier: { answer: whole, comparedResults: 3 } });
    expect(answer).toBe(whole);
    expect(trace.status).toBe("completed");
    expect(states(trace)?.every(([, state]) => state === "shown")).toBe(true);
  });

  it.each([
    ["streams", true],
    ["comes at once", false],
  ])("shows the whole answer while it compares one that only says what was added and %s", async (_name, stream) => {
    const { run } = harness({
      steps: [...first, tests(), "All 12 tests pass."],
      comparisons: [ALL_BUT_TESTS, ALL],
      stream,
    });
    const { answer, shown } = await run();
    expect(answer).toBe("I fixed the rounding and wrote the changelog.\n\nAll 12 tests pass.");
    // Text that is on the screen already stays there.
    expect(shown).toEqual(stream ? [answer] : ["I fixed the rounding and wrote the changelog.\n\n", answer]);
  });

  it("shows nothing but the answer above the newer text, also when the model said something before", async () => {
    const [toolName, args, result] = edit("CHANGELOG.md");
    const { run } = harness({
      steps: [first[0]!, [toolName, args, result, "Now the changelog."], first[2]!, tests(), "All 12 tests pass."],
      comparisons: [ALL_BUT_TESTS, ALL],
      stream: true,
    });
    const { shown } = await run();
    expect(shown).toEqual([
      "Now the changelog.I fixed the rounding and wrote the changelog.",
      "I fixed the rounding and wrote the changelog.\n\nAll 12 tests pass.",
    ]);
  });

  it("opens another window when the answer came in the last step of one", async () => {
    const reads = Array.from(
      { length: 40 },
      (_, at): ToolStep => [
        "fs.read",
        { path: `src/file-${at}.ts` },
        { path: `src/file-${at}.ts`, content: `Text ${at}` },
      ],
    );
    for (const steps of [3, 4, 5, 6, 7, 8]) {
      const { run } = harness({
        steps: [...reads.slice(0, steps), edit("src/price.ts"), "I fixed the rounding.", tests(), "All 12 tests pass."],
        comparisons: [
          compared({ [FIX]: [`r${steps + 1}`], [RUN_TESTS]: [] }),
          compared({ [FIX]: [`r${steps + 1}`], [RUN_TESTS]: [`r${steps + 2}`] }),
        ],
      });
      const { trace, answer } = await run(
        turnInput({ content: "Fix the rounding in src/price.ts and run the tests." }),
      );
      expect(answer).toBe("I fixed the rounding.\n\nAll 12 tests pass.");
      expect(trace.status).toBe("completed");
      expect(states(trace)?.every(([, state]) => state === "shown")).toBe(true);
    }
  });

  it("makes no call once the time the person set is over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const slow = () => {
      vi.setSystemTime(Date.now() + 61_000);
      return "I fixed the rounding and wrote the changelog.";
    };
    const { run, requests } = harness({ steps: [...first.slice(0, 2), slow], limits: { maxMinutes: 1 } });
    const { trace, answer, finishedWork } = await run();
    expect(requests).toHaveLength(3);
    expect(answer).toBe("I fixed the rounding and wrote the changelog.");
    expect(trace.status).toBe("completed");
    expect(finishedWork?.comparison).toBe("unavailable");
  });

  it("leaves a message sent meanwhile alone when that time ends during the comparison", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const sent: { role: "user"; content: string }[] = [];
    const { run, requests } = harness({
      steps: first,
      comparisons: [
        () => {
          sent.push({ role: "user", content: "[Steer] Fix the rounding in src/tax.ts as well." });
          vi.setSystemTime(Date.now() + 61_000);
          return ALL_BUT_TESTS;
        },
      ],
      limits: { maxMinutes: 1 },
    });
    const { trace, answer } = await run(turnInput({ drainSteers: async () => sent.splice(0) }));
    expect(requests).toHaveLength(4);
    // The owner of the reply records it as a message that this reply didn't answer.
    expect(sent).toHaveLength(1);
    expect(answer).toBe("I fixed the rounding and wrote the changelog.");
    expectFinished(trace);
    expect(states(trace)?.[1]).toEqual([RUN_TESTS, "unconfirmed"]);
  });

  it("does not go on when the model can hardly read any more", async () => {
    const long = "coast hills river ".repeat(2_000);
    const { run, requests, comparing } = harness({
      steps: [["fs.read", { path: "src/price.ts" }, { path: "src/price.ts", content: long }], ...first],
      comparisons: [compared({ [FIX]: ["r2"], [RUN_TESTS]: [], [CHANGELOG]: ["r3"] })],
      contextWindow: 9_000,
    });
    const { trace, answer } = await run();
    expect(comparing()).toHaveLength(1);
    expect(requests).toHaveLength(5);
    expect(answer).toBe("I fixed the rounding and wrote the changelog.");
    expect(trace.status).toBe("completed");
    expect(states(trace)?.[1]).toEqual([RUN_TESTS, "unconfirmed"]);
  });

  it("keeps the earlier answer when that limit is reached on the way", async () => {
    const { run } = harness({
      steps: [...first, tests(1, "1 failed"), edit("src/price.ts")],
      comparisons: [ALL_BUT_TESTS],
      limits: { maxToolCalls: 3 },
      closing: "One of the tests fails.",
    });
    const { trace, answer } = await run();
    expectFinished(trace);
    expect(answer).toBe("I fixed the rounding and wrote the changelog.\n\nOne of the tests fails.");
    expect(trace.routing.finishedWork?.things[1]).toMatchObject(TESTS_FAILED);
  });

  it("keeps the earlier answer when the provider fails on the way", async () => {
    const { run } = harness({
      steps: [...first, tests(1, "1 failed"), new Error("503 Service Unavailable")],
      comparisons: [ALL_BUT_TESTS],
    });
    const { trace, answer, chunks } = await run();
    expect(answer).toBe("I fixed the rounding and wrote the changelog.");
    expectFinished(trace);
    expect(trace.routing.finishedWork?.things[1]).toMatchObject(TESTS_FAILED);
    expect(chunks.some((chunk) => chunk.type === "error")).toBe(false);
    expect(chunks.at(-1)?.type).toBe("done");
  });

  it.each([
    ["completes a new answer that was cut off", "All 12 tests pass.", "All 12 tests pass."],
    ["shows where it ends when that fails", "", "All 12 te…"],
  ])("%s, under the earlier one", async (_name, closing, added) => {
    const { run } = harness({
      steps: [...first, tests(), { cutOff: "All 12 te" }],
      comparisons: [ALL_BUT_TESTS],
      closing,
    });
    const { trace, answer } = await run();
    expect(answer).toBe(`I fixed the rounding and wrote the changelog.\n\n${added}`);
    expectFinished(trace);
  });

  it("keeps the whole earlier answer when a rewrite of it is cut off", async () => {
    const whole = "I fixed the rounding in src/price.ts and in src/tax.ts, and I wrote a line for the changelog.";
    const { run } = harness({
      steps: [...first.slice(0, 2), whole, tests(), { cutOff: "I fixed the rounding in src/price.ts and in src/ta" }],
      comparisons: [ALL_BUT_TESTS],
      closing: "",
    });
    expect((await run()).answer).toBe(whole);
  });

  it("keeps the earlier answer when the model writes nothing more", async () => {
    const { run } = harness({ steps: [...first, tests(), ""], comparisons: [ALL_BUT_TESTS] });
    const { trace, answer } = await run();
    expect(answer).toBe("I fixed the rounding and wrote the changelog.");
    expect(trace.status).toBe("completed");
  });

  it("waits for an approval and, when it is refused, says so under the earlier answer", async () => {
    const storage = createMockStorage();
    const waiting = await harness({
      storage,
      steps: [...first, ["shell.exec", { command: "pnpm test" }, "approval"]],
      comparisons: [ALL_BUT_TESTS],
    }).run();
    expect(waiting.trace.status).toBe("waiting_for_approval");
    expect(waiting.finishedWork).toMatchObject({
      phase: "continuing",
      earlier: { answer: "I fixed the rounding and wrote the changelog.", comparedResults: 2 },
    });
    const mock = storage as unknown as SavedTraces;
    const { toolRunId } = mock.chatToolRuns.listByTurn("turn-1").at(-1)!;
    mock.chatToolRuns.patch(toolRunId, { status: "blocked", result: { approvalOutcome: "denied" } });
    mock.chatTurnTraces.patch("turn-1", {
      routing: {
        ...mock.chatTurnTraces.get("turn-1").routing,
        turnControl: { toolClosure: { outcome: "denied", actorId: "operator", closedAt: "2026-12-26T00:00:00.000Z" } },
      },
    });
    const { run, requests } = harness({ storage, steps: [] });
    const { trace, answer } = await run();
    expect(requests).toHaveLength(0);
    expect(answer).toMatch(/^I fixed the rounding and wrote the changelog\.\n\nYou denied the action\./u);
    expect(trace.status).toBe("completed");
    expect(trace.routing.finishedWork).toMatchObject({ phase: "finished", earlier: { answer } });
    expect(trace.routing.finishedWork?.things[1]).toMatchObject({
      text: RUN_TESTS,
      state: "not_done",
      toolRunIds: [toolRunId],
      reason: "You didn't approve this.",
    });
  });

  it("goes on from there when the approval is given", async () => {
    const storage = createMockStorage();
    await harness({
      storage,
      steps: [...first, ["shell.exec", { command: "pnpm test" }, "approval"]],
      comparisons: [ALL_BUT_TESTS],
    }).run();
    const { chatToolRuns } = storage as unknown as SavedTraces;
    chatToolRuns.patch(chatToolRuns.listByTurn("turn-1").at(-1)!.toolRunId, {
      status: "executed",
      result: { command: "pnpm test", exitCode: 0, stdout: "12 passed" },
      finishedAt: "now",
    });
    const { run, requests, comparing } = harness({
      storage,
      steps: ["All 12 tests pass."],
      comparisons: [ALL],
      stream: true,
    });
    const { trace, answer, phases, shown } = await run();
    // The model gets what it had before the wait, in that order: its answer, what was missing, and the call.
    const told = requests[0]!.messages.slice(-5);
    expect(told.map((message) => message.role)).toEqual(["assistant", "system", "user", "assistant", "tool"]);
    expect(told[0]?.content).toBe("I fixed the rounding and wrote the changelog.");
    expect(String(told[2]?.content)).toContain(RUN_TESTS);
    expect(String(told[4]?.content)).toContain("12 passed");
    expect(comparing()).toHaveLength(1);
    expect(phases).toEqual(["continuing", "checking", "finished"]);
    expect(answer).toBe("I fixed the rounding and wrote the changelog.\n\nAll 12 tests pass.");
    // What streams after a wait stays hidden until the text starts again, so the whole answer is shown anew.
    expect(shown).toEqual(["All 12 tests pass.", answer]);
    expect(states(trace)?.every(([, state]) => state === "shown")).toBe(true);
  });
});

describe("when the comparison itself can't be made", () => {
  const steps = [edit("src/price.ts"), "I fixed the rounding."];

  it.each<[string, Script]>([
    ["the provider fails", { steps, comparisons: [new Error("503 Service Unavailable")] }],
    ["a small model answers rubbish", { steps, comparisons: ["Looks great! ```json {things: maybe```"] }],
  ])("keeps the answer and its own findings when %s", async (_name, script) => {
    const { trace, answer, finishedWork, chunks } = await harness(script).run();
    expect(answer).toBe("I fixed the rounding.");
    expect(trace.status).toBe("completed");
    expect(trace.failure).toBeUndefined();
    expect(finishedWork).toMatchObject({ phase: "finished", comparison: "unavailable" });
    expect(states(trace)).toEqual([["Passing tests", "unconfirmed"]]);
    expect(chunks.some((chunk) => chunk.type === "error")).toBe(false);
  });

  it("makes no call once the daily spending limit is reached", async () => {
    const { run, requests } = harness({ steps, spendingLimitAfter: 2 });
    const { trace, answer, finishedWork } = await run();
    expect(requests).toHaveLength(2);
    expect(answer).toBe("I fixed the rounding.");
    expect(trace.status).toBe("completed");
    expect(finishedWork?.comparison).toBe("unavailable");
  });

  it("ends as stopped when the person stops it meanwhile", async () => {
    const stop = new AbortController();
    const { run, comparing } = harness({
      steps,
      comparisons: [
        () => {
          stop.abort();
          return compared({ [FIX]: ["r1"] });
        },
      ],
    });
    const { trace } = await run(turnInput({ signal: stop.signal }));
    expect(comparing()).toHaveLength(1);
    expect(trace.status).toBe("cancelled");
    expect(trace.routing.finishedWork).toBeUndefined();
  });
});

describe("a reply that a restart cut off after its tools", () => {
  const claimed = { answersFromResults: { claimedAt: "2026-12-26T00:00:00.000Z" } };
  /** What is saved when these tools have run and the one try to answer from their results is claimed. */
  async function cutOffAfter(steps: Step[], content = REQUEST) {
    const storage = createMockStorage();
    await harness({ storage, steps: [...steps, new Error("The process ended.")], on: false }).run(
      turnInput({ content }),
    );
    const { chatTurnTraces } = storage as unknown as SavedTraces;
    const { routing } = chatTurnTraces.get("turn-1");
    chatTurnTraces.patch("turn-1", { status: "running", routing: { ...routing, turnControl: claimed } });
    return storage;
  }
  const work = [edit("src/price.ts"), edit("CHANGELOG.md"), tests()];

  it("writes its answer from the recorded results, without a tool", async () => {
    const closing = "I fixed the rounding. All 12 tests pass.";
    const storage = await cutOffAfter(work);
    const { run, requests, invokeTool, comparing } = harness({ storage, steps: [], closing, comparisons: [ALL] });
    const { trace, answer, shown, chunks, phases } = await run();
    expect(requests).toHaveLength(2);
    expect(comparing()).toHaveLength(1);
    expect(requests[0]?.tools).toBeUndefined();
    const read = requests[0]!.messages.map(({ content }) => String(content));
    expect(read.filter((content) => content.includes("12 passed"))).toHaveLength(1);
    expect(read.some((content) => content.includes("No tool can run"))).toBe(true);
    expect(invokeTool).not.toHaveBeenCalled();
    expect(answer).toBe(closing);
    expect(trace.status).toBe("completed");
    expect(phases).toEqual(["checking", "finished"]);
    expect(states(trace)?.every(([, state]) => state === "shown")).toBe(true);
    // What it had said before its tools goes away, and the answer is shown once.
    expect(shown).toEqual(["", closing]);
    expect(chunks.findIndex(({ type }) => type === "message_start")).toBeLessThan(
      chunks.findIndex(({ type }) => type === "delta"),
    );
  });

  it("does so after any number of tools", async () => {
    const reads = Array.from(
      { length: 40 },
      (_, at): ToolStep => [
        "fs.read",
        { path: `src/file-${at}.ts` },
        { path: `src/file-${at}.ts`, content: `Text ${at}` },
      ],
    );
    const storage = await cutOffAfter([...reads, edit("src/price.ts")]);
    const { run, requests, invokeTool } = harness({ storage, steps: [], closing: "I fixed the rounding.", on: false });
    const { trace, answer } = await run();
    expect(requests).toHaveLength(1);
    expect(invokeTool).not.toHaveBeenCalled();
    expect(answer).toBe("I fixed the rounding.");
    expect(trace.status).toBe("completed");
  });

  it("never runs a tool that the model asks for all the same", async () => {
    const storage = await cutOffAfter(work);
    const answers: Step[] = [["shell.exec", { command: "pnpm test" }], "I fixed the rounding."];
    const { run, invokeTool } = harness({ storage, steps: [], closing: () => answers.shift()!, on: false });
    const { trace, answer } = await run();
    expect(invokeTool).not.toHaveBeenCalled();
    expect(answers).toHaveLength(0);
    expect(answer).toContain("I fixed the rounding.");
    expect(trace.status).toBe("completed");
  });

  it("compares it once, but doesn't go on with what is missing", async () => {
    const storage = await cutOffAfter([edit("src/price.ts"), edit("CHANGELOG.md"), tests(1, "1 failed")]);
    const { run, requests } = harness({ storage, steps: [], closing: "One test fails.", comparisons: [ALL] });
    const { trace, answer } = await run();
    expect(requests).toHaveLength(2);
    expect(answer).toBe("One test fails.");
    expectFinished(trace);
    expect(trace.routing.finishedWork?.things[1]).toMatchObject({ text: RUN_TESTS, state: "not_done", open: true });
  });

  it("doesn't say that it can't open files, only because no tool is left", async () => {
    const content = "Check whether you can access my local project files, and read README.md.";
    const storage = await cutOffAfter(
      [["fs.read", { path: "README.md" }, { path: "README.md", content: "Shop" }]],
      content,
    );
    const { run } = harness({ storage, steps: [], closing: "Yes. The README only says Shop." });
    expect((await run(turnInput({ content }))).answer).toBe("Yes. The README only says Shop.");
  });
});
