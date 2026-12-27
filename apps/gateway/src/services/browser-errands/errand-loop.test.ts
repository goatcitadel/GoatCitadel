import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionRequest, ChatCompletionResponse } from "@goatcitadel/contracts";
import {
  ErrandOverlayError,
  type ComputerAction,
  type ErrandActionDecision,
  type ErrandTargetInfo,
} from "@goatcitadel/policy-engine";
import { ERRAND_MAX_ACTIVE_MS } from "./errand-constants.js";
import type { DesktopErrandLoopDeps } from "./errand-desktop-action.js";
import {
  ERRAND_FINAL_CAPTURE_TIMEOUT_MS,
  ERRAND_TARGET_CHANGED_AFTER_APPROVAL,
  runErrandLoop,
  type ErrandLoopDeps,
} from "./errand-loop.js";

const PNG = Buffer.from("png-bytes");
const PEOPLE_PNG = Buffer.from("people-png");
const RISKY_REFUSAL =
  "Send the risky action (one click, drag, key press or navigate) in its own computer call so it can be shown to the user before it runs.";

function target(partial: Partial<ErrandTargetInfo> = {}): ErrandTargetInfo {
  return {
    x: 10,
    y: 10,
    tagName: "BUTTON",
    role: "button",
    text: "Next",
    isPasswordLike: false,
    isOneTimeCode: false,
    isOpaque: false,
    rect: { x: 0, y: 0, width: 10, height: 10 },
    ...partial,
  };
}

function toolReply(name: string, args: unknown, id = "call_1"): ChatCompletionResponse {
  return {
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id,
              type: "function",
              function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  };
}

function textReply(text: string): ChatCompletionResponse {
  return { choices: [{ index: 0, message: { role: "assistant", content: text } }] };
}

const click = (about = "Click it", extra: Record<string, unknown> = {}) =>
  toolReply("computer", { actions: [{ type: "click", x: 5, y: 6, button: "left" }], about_to: about, ...extra });

const lastToolResult = (request: ChatCompletionRequest | undefined) =>
  JSON.stringify(request?.messages.filter((message) => message.role === "tool").at(-1)?.content);

type BeforeAction = (action: ComputerAction, index: number) => Promise<ErrandActionDecision>;

function makeDeps(replies: ChatCompletionResponse[], overrides: Partial<ErrandLoopDeps> = {}) {
  const requests: ChatCompletionRequest[] = [];
  let index = 0;
  const ran: ComputerAction[] = [];
  const browser = {
    captureForModel: vi.fn(async () => PNG),
    captureForPeople: vi.fn(async () => PEOPLE_PNG),
    currentUrl: vi.fn(() => "https://shop.example/cart"),
    describeTarget: vi.fn(async (_x: number, _y: number): Promise<ErrandTargetInfo | null> => target()),
    describeFocused: vi.fn(
      async (): Promise<ErrandTargetInfo | null> => target({ tagName: "INPUT", role: "textbox", text: "" }),
    ),
    runActions: vi.fn(async (actions: ComputerAction[], before: BeforeAction) => {
      let count = 0;
      for (const [i, action] of actions.entries()) {
        const decision = await before(action, i);
        if (decision === "halt" || (typeof decision === "object" && decision.canDispatch?.() === false)) {
          return { ran: count, halted: true };
        }
        ran.push(action);
        count += 1;
      }
      return { ran: count, halted: false };
    }),
    overlay: {} as never,
  };
  const deps: ErrandLoopDeps = {
    callModel: vi.fn(async (request: ChatCompletionRequest) => {
      requests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ChatCompletionRequest);
      const next = replies[Math.min(index, replies.length - 1)]!;
      index += 1;
      return next;
    }),
    browser,
    requestApproval: vi.fn(async () => "approved" as const),
    waitForHandBack: vi.fn(async () => "resumed" as const),
    onProgress: vi.fn(),
    now: () => 0,
    signal: new AbortController().signal,
    ...overrides,
  };
  return { deps, browser, requests, ran };
}

describe("desktop errand surface", () => {
  const currentFrameId = "fixture-current-frame";
  const desktopClick = (frameId?: string) => click("Send the message", { frameId });

  function desktopDeps(replies: ChatCompletionResponse[]) {
    const { deps: browserDeps, requests, ran } = makeDeps(replies);
    const { browser, ...shared } = browserDeps;
    const deps: DesktopErrandLoopDeps = {
      ...shared,
      surface: {
        ...browser,
        geometry: { width: 640, height: 360, monitorId: "fixture", dpi: 144 },
        captureEvidence: vi.fn(async () => ({
          frame: {
            frameId: ran.length ? "fixture-after" : currentFrameId,
            monitorId: "fixture",
            dpi: 144,
            leaseEpoch: 0,
          },
          png: PEOPLE_PNG,
        })),
        captureObservation: vi.fn<() => Promise<{ id: string; png?: Buffer }>>(async () => ({
          id: currentFrameId,
          png: PNG,
        })),
      },
      inspectAction: vi.fn(async () => ({ kind: "go" as const })),
      requestApproval: vi.fn(async () => "approved" as const),
      afterDesktopDispatch: vi.fn(async () => undefined),
    };
    return { deps, requests, ran };
  }

  const send = {
    kind: "ask",
    category: "send",
    title: "Send message",
    reason: "Sends a message",
    binding: "target-a",
    app: "outlook",
  } as const;

  it("keeps the fixed desktop limit without any extra model requests", async () => {
    const { deps, requests } = desktopDeps([toolReply("computer", { actions: [{ type: "wait" }] })]);
    const outcome = await runErrandLoop(deps, { goal: "wait" });
    expect(outcome).toMatchObject({ status: "step_limit", steps: 60, modelRequests: 60 });
    expect(requests).toHaveLength(60);
  });

  it("bounds coordinates and action count to the desktop surface and dispatches only after approval", async () => {
    const { deps, requests, ran } = desktopDeps([
      toolReply("computer", {
        actions: [{ type: "click", x: 640, y: 0, button: "left" }],
        about_to: "Outside the frame",
        frameId: currentFrameId,
      }),
      toolReply("computer", {
        actions: [{ type: "wait" }, { type: "wait" }],
        about_to: "Two actions",
        frameId: currentFrameId,
      }),
      desktopClick(currentFrameId),
      textReply("Done"),
    ]);
    vi.mocked(deps.inspectAction).mockResolvedValue(send);
    vi.mocked(deps.requestApproval).mockImplementation(async () => {
      expect(ran).toEqual([]);
      return "approved";
    });
    const outcome = await runErrandLoop(deps, { goal: "send" });
    expect(outcome.status).toBe("done");
    expect(requests[0]?.messages[0]?.content).toContain("640x360");
    expect(lastToolResult(requests[1])).toContain("outside the 640x360 screen");
    expect(lastToolResult(requests[2])).toContain("Send exactly one desktop action per call.");
    expect(requests[0]?.tools?.[0]).toMatchObject({
      function: { parameters: { properties: { actions: { minItems: 1, maxItems: 1 } } } },
    });
    expect(ran).toEqual([{ type: "click", x: 5, y: 6, button: "left" }]);
    expect(deps.inspectAction).toHaveBeenCalledTimes(2);
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    expect(deps.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ binding: "target-a", peopleScreenshotPng: PEOPLE_PNG }),
    );
    expect(deps.afterDesktopDispatch).toHaveBeenCalledExactlyOnceWith(
      "sent",
      expect.objectContaining({
        frame: expect.objectContaining({ frameId: "fixture-after" }),
        png: PEOPLE_PNG,
      }),
    );
    expect(outcome.visitedUrls).toEqual([]);
  });

  it.each(["denied", "changed", "refuse", "handover"] as const)("withholds desktop input when %s", async (reason) => {
    const { deps, ran } = desktopDeps([desktopClick(currentFrameId), textReply("No action taken")]);
    if (reason === "refuse" || reason === "handover") {
      vi.mocked(deps.inspectAction).mockResolvedValue({ kind: reason, reason: "Sensitive surface" });
    } else {
      vi.mocked(deps.inspectAction)
        .mockResolvedValueOnce(send)
        .mockResolvedValue({ ...send, binding: "target-b" });
      if (reason === "denied") vi.mocked(deps.requestApproval).mockResolvedValue("denied");
    }
    const outcome = await runErrandLoop(deps, { goal: "inspect" });
    expect(outcome.status).toBe(reason === "handover" ? "done" : "declined");
    expect(ran).toEqual([]);
    expect(deps.requestApproval).toHaveBeenCalledTimes(reason === "denied" || reason === "changed" ? 1 : 0);
    expect(deps.waitForHandBack).toHaveBeenCalledTimes(reason === "handover" ? 1 : 0);
    if (reason === "changed") expect(deps.afterDesktopDispatch).toHaveBeenCalledExactlyOnceWith("refused");
  });

  it("refuses missing and stale frame echoes before inspecting an input", async () => {
    const { deps, requests, ran } = desktopDeps([desktopClick(), desktopClick("old-frame"), textReply("Done")]);
    await runErrandLoop(deps, { goal: "inspect the app" });
    expect(ran).toEqual([]);
    expect(deps.inspectAction).not.toHaveBeenCalled();
    expect(JSON.stringify(requests[0]?.messages)).toContain(currentFrameId);
    expect(JSON.stringify(requests[2]?.messages)).toContain("latest frameId");
  });

  it("refuses a navigate action on the desktop surface without inspecting or running it", async () => {
    const { deps, requests, ran } = desktopDeps([
      toolReply("computer", {
        actions: [{ type: "navigate", url: "https://example.com/" }],
        about_to: "Open a site",
        frameId: currentFrameId,
      }),
      textReply("Done"),
    ]);
    await runErrandLoop(deps, { goal: "open a site" });
    expect(ran).toEqual([]);
    expect(deps.inspectAction).not.toHaveBeenCalled();
    expect(JSON.stringify(requests[1]?.messages)).toContain("cannot open web addresses");
  });

  it("returns the retained frame ID without an extra image when the native frame is identical", async () => {
    const { deps, requests } = desktopDeps([
      toolReply("computer", { actions: [{ type: "screenshot" }], about_to: "Look again" }),
      textReply("Still here"),
    ]);
    vi.mocked(deps.surface.captureObservation)
      .mockResolvedValueOnce({ id: currentFrameId, png: PNG })
      .mockResolvedValueOnce({ id: currentFrameId });
    await runErrandLoop(deps, { goal: "look at the app" });
    const messages = requests[1]?.messages ?? [];
    expect(JSON.stringify(messages.find((message) => message.role === "tool")?.content)).toContain(currentFrameId);
    expect(JSON.stringify(messages).match(/input_image/g)).toHaveLength(1);
  });
});

describe("runErrandLoop", () => {
  it("finishes with the model's text answer", async () => {
    const { deps, requests } = makeDeps([click(), textReply("You have 63% left.")]);
    const outcome = await runErrandLoop(deps, { goal: "check my battery" });
    expect(outcome.status).toBe("done");
    expect(outcome.answer).toBe("You have 63% left.");
    expect(outcome.modelRequests).toBe(2);
    expect(outcome.steps).toBe(1);
    const second = requests[1]!;
    const toolMessage = second.messages.find((message) => message.role === "tool")!;
    const parts = toolMessage.content as Array<Record<string, unknown>>;
    expect(parts.map((part) => part.type)).toEqual(["input_text", "input_image"]);
    expect(String(parts[1]!.image_url)).toMatch(/^data:image\/png;base64,/);
    expect(parts[1]!.detail).toBe("original");
    expect(toolMessage.tool_call_id).toBe("call_1");
    const assistantIndex = second.messages.findIndex((m) => m.role === "assistant");
    expect(second.messages[assistantIndex + 1]!.role).toBe("tool");
    expect(requests[0]).toMatchObject({ providerId: "openai-codex", model: "gpt-6.1-sol", stream: false });
  });

  it("asks before Place your order and continues when approved", async () => {
    const { deps, browser, ran } = makeDeps([click("Place the order"), textReply("ok")]);
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    const outcome = await runErrandLoop(deps, { goal: "buy" });
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    const input = vi.mocked(deps.requestApproval).mock.calls[0]![0];
    expect(input.category).toBe("spend");
    expect(input.title).toBe('Click "Place your order"');
    expect(input.body).toContain("Place the order");
    expect(input.body).toContain("shop.example");
    expect(input.peopleScreenshotPng).toBe(PEOPLE_PNG);
    expect(ran).toHaveLength(1);
    expect(outcome.status).toBe("done");
  });

  it("stops as declined when the operator says Not now", async () => {
    const { deps, browser, ran } = makeDeps([click()], { requestApproval: vi.fn(async () => "denied" as const) });
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    const outcome = await runErrandLoop(deps, { goal: "buy" });
    expect(outcome.status).toBe("declined");
    expect(ran).toHaveLength(0);
  });

  it("reports the gate's give-up reason when the denial was not the operator's", async () => {
    const { deps, browser, ran } = makeDeps([click()], {
      requestApproval: vi.fn(async () => "denied" as const),
      lastDenialReason: () => "The page kept changing, so GoatCitadel didn't act.",
    });
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    const outcome = await runErrandLoop(deps, { goal: "buy" });
    expect(outcome.status).toBe("declined");
    expect(outcome.summary).toBe("The page kept changing, so GoatCitadel didn't act.");
    expect(ran).toHaveLength(0);
  });

  it("maps expired and stopped approvals to their statuses", async () => {
    for (const answer of ["expired", "stopped"] as const) {
      const { deps, browser } = makeDeps([click()], { requestApproval: vi.fn(async () => answer) });
      browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
      expect((await runErrandLoop(deps, { goal: "buy" })).status).toBe(answer);
    }
  });

  it("resumes after a password handover that lasts longer than the active time limit", async () => {
    let clock = 0;
    const { deps, browser, ran, requests } = makeDeps([click(), textReply("done")], {
      now: () => clock,
      waitForHandBack: vi.fn(async () => {
        clock += 25 * 60_000;
        return "resumed" as const;
      }),
    });
    browser.describeTarget.mockResolvedValue(target({ tagName: "INPUT", role: "textbox", isPasswordLike: true }));
    const outcome = await runErrandLoop(deps, { goal: "sign in" });
    expect(deps.waitForHandBack).toHaveBeenCalledWith("sign_in");
    expect(deps.requestApproval).not.toHaveBeenCalled();
    expect(ran).toHaveLength(0);
    expect(outcome.status).toBe("done");
    const toolMessage = requests[1]!.messages.find((m) => m.role === "tool")!;
    expect(JSON.stringify(toolMessage.content)).toContain("operator");
  });

  it("stops when the hand back wait is stopped", async () => {
    const { deps, browser } = makeDeps([click()], { waitForHandBack: vi.fn(async () => "stopped" as const) });
    browser.describeTarget.mockResolvedValue(target({ isPasswordLike: true }));
    expect((await runErrandLoop(deps, { goal: "x" })).status).toBe("stopped");
  });

  it("re-reads the focused field before typing and hands over when a click focused a password field", async () => {
    const batch = toolReply("computer", {
      actions: [
        { type: "click", x: 1, y: 1, button: "left" },
        { type: "type", text: "hunter2" },
      ],
      about_to: "Fill the form",
    });
    const { deps, browser, ran } = makeDeps([batch, textReply("done")]);
    browser.describeTarget.mockResolvedValue(target({ tagName: "LABEL", role: "", text: "Password" }));
    browser.describeFocused.mockResolvedValue(target({ tagName: "INPUT", role: "textbox", isPasswordLike: true }));
    await runErrandLoop(deps, { goal: "x" });
    expect(browser.describeFocused).toHaveBeenCalledTimes(1);
    expect(deps.waitForHandBack).toHaveBeenCalledWith("sign_in");
    expect(ran.map((a) => a.type)).toEqual(["click"]);
  });

  it("hands over instead of acting when the approved target became a password field during the decision", async () => {
    const { deps, browser, ran } = makeDeps([click("Place the order"), textReply("done")]);
    browser.describeTarget
      .mockResolvedValueOnce(target({ text: "Place your order" }))
      .mockResolvedValue(target({ tagName: "INPUT", role: "textbox", text: "Place your order", isPasswordLike: true }));
    await runErrandLoop(deps, { goal: "buy" });
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    expect(deps.waitForHandBack).toHaveBeenCalledWith("sign_in");
    expect(ran).toHaveLength(0);
  });

  it("does not act when the approved target now needs a different kind of approval", async () => {
    const { deps, browser, ran } = makeDeps([click("Place the order")]);
    browser.describeTarget
      .mockResolvedValueOnce(target({ text: "Place your order" }))
      .mockResolvedValue(target({ text: "Delete account" }));
    const outcome = await runErrandLoop(deps, { goal: "buy" });
    expect(outcome.status).toBe("declined");
    expect(outcome.summary).toBe(ERRAND_TARGET_CHANGED_AFTER_APPROVAL);
    expect(ran).toHaveLength(0);
  });

  it("marks a key press asked while nothing has focus, so its approval binds 'nothing focused'", async () => {
    const { deps, browser } = makeDeps([
      toolReply("computer", { actions: [{ type: "keypress", keys: ["Control", "L"] }], about_to: "Focus" }),
      textReply("Done"),
    ]);
    browser.describeFocused.mockResolvedValue(null);
    browser.currentUrl.mockReturnValue("about:blank");
    await runErrandLoop(deps, { goal: "open a site" });
    expect(deps.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ targetsFocus: true, nothingFocused: true }),
    );
  });

  it("asks before a navigate the model marked as risky, binding its address", async () => {
    const { deps, ran } = makeDeps([
      toolReply("computer", {
        actions: [{ type: "navigate", url: "https://example.com/share?text=hi" }],
        about_to: "Share the post",
        risk: "send",
      }),
      textReply("Done"),
    ]);
    await runErrandLoop(deps, { goal: "share it" });
    expect(deps.requestApproval).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        category: "send",
        // The stored title drops the query, which can carry a token; the action still opens the full address.
        title: "Open https://example.com/share",
        navigateTo: "https://example.com/share?text=hi",
      }),
    );
    expect(ran).toEqual([{ type: "navigate", url: "https://example.com/share?text=hi" }]);
  });

  it("runs a navigate action without asking", async () => {
    const { deps, ran } = makeDeps([
      toolReply("computer", { actions: [{ type: "navigate", url: "https://example.com/" }], about_to: "Open it" }),
      textReply("Done"),
    ]);
    const outcome = await runErrandLoop(deps, { goal: "open example.com" });
    expect(outcome.status).toBe("done");
    expect(ran).toEqual([{ type: "navigate", url: "https://example.com/" }]);
    expect(deps.requestApproval).not.toHaveBeenCalled();
  });

  it.each(["null", "[]", "false", "1", '"text"'])("recovers when tool arguments are JSON %s", async (args) => {
    const { deps, browser, requests } = makeDeps([toolReply("computer", args), textReply("done")]);
    await expect(runErrandLoop(deps, { goal: "x" })).resolves.toMatchObject({ status: "done" });
    expect(browser.runActions).not.toHaveBeenCalled();
    expect(JSON.stringify(requests[1]?.messages.find((message) => message.role === "tool")?.content)).toContain(
      "The tool arguments must be a JSON object.",
    );
  });

  it("reports a malformed arguments error to the model and continues", async () => {
    const { deps, requests } = makeDeps([toolReply("computer", "{not json"), textReply("fine")]);
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(outcome.status).toBe("done");
    expect(outcome.steps).toBe(1);
    const toolMessage = requests[1]!.messages.find((m) => m.role === "tool")!;
    const parts = toolMessage.content as Array<Record<string, unknown>>;
    expect(String(parts[0]!.text).toLowerCase()).toContain("json");
    expect(parts[1]!.type).toBe("input_image");
  });

  it("reports action validation errors to the model", async () => {
    const bad = toolReply("computer", { actions: [{ type: "click", x: 9999, y: 1 }], about_to: "x" });
    const { deps, requests, browser } = makeDeps([bad, textReply("fine")]);
    await runErrandLoop(deps, { goal: "x" });
    expect(browser.runActions).not.toHaveBeenCalled();
    const toolMessage = requests[1]!.messages.find((m) => m.role === "tool")!;
    expect(String((toolMessage.content as Array<Record<string, unknown>>)[0]!.text)).toContain("action 1");
  });

  it("refuses typed text with a new line and tells the model to press Enter instead", async () => {
    const bad = toolReply("computer", { actions: [{ type: "type", text: "Hi\n" }], about_to: "reply" });
    const { deps, requests, browser } = makeDeps([bad, textReply("fine")]);
    await runErrandLoop(deps, { goal: "x" });
    expect(browser.runActions).not.toHaveBeenCalled();
    const toolMessage = requests[1]!.messages.find((m) => m.role === "tool")!;
    const text = String((toolMessage.content as Array<Record<string, unknown>>)[0]!.text);
    expect(text).toContain("Nothing was run.");
    expect(text).toContain("keypress");
  });

  it("treats a tool call without an id as malformed: nothing runs and the step is spent", async () => {
    const noId: ChatCompletionResponse = {
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              { type: "function", function: { name: "computer", arguments: JSON.stringify({ actions: [] }) } },
            ],
          },
        },
      ],
    } as unknown as ChatCompletionResponse;
    const { deps, requests, browser } = makeDeps([noId, textReply("fine")]);
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(browser.runActions).not.toHaveBeenCalled();
    expect(outcome.status).toBe("done");
    expect(outcome.answer).toBe("fine");
    expect(outcome.steps).toBe(1);
    expect(outcome.modelRequests).toBe(2);
    const last = requests[1]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(JSON.stringify(last.content)).toContain("A tool call had no id.");
    expect(requests[1]!.messages.some((m) => m.role === "assistant")).toBe(false);
  });

  it("never executes a tool returned during the last text-only request", async () => {
    const { deps, ran, requests } = makeDeps([click()]);
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(outcome.status).toBe("step_limit");
    expect(outcome.steps).toBe(60);
    expect(ran).toHaveLength(60);
    expect(requests).toHaveLength(61);
    expect(requests.at(-1)?.tools).toBeUndefined();
  });

  it("uses the last observation to report partial findings even when no more actions are allowed", async () => {
    const { deps, requests } = makeDeps([
      ...Array.from({ length: 60 }, () => toolReply("computer", { actions: [{ type: "wait" }] })),
      textReply("Best so far $99"),
    ]);
    const outcome = await runErrandLoop(deps, { goal: "compare" });
    expect(outcome).toMatchObject({ status: "step_limit", steps: 60, modelRequests: 61 });
    expect(outcome.summary).toContain("Best so far $99");
    expect(requests[55]?.messages.at(-1)?.content).toContain("five more steps");
    expect(requests.at(-1)?.messages.at(-1)?.content).toContain("Browsing has ended");
  });

  it("extends for a newly opened listing without web_search and ends normally after step 60", async () => {
    const { deps, browser, ran, requests } = makeDeps([
      ...Array.from({ length: 61 }, () => click()),
      textReply("Found the lowest price"),
    ]);
    browser.captureForModel.mockImplementation(async () => Buffer.from(String(ran.length)));
    browser.currentUrl.mockImplementation(() =>
      ran.length < 60 ? "https://shop.example/" : "https://shop.example/box",
    );
    const outcome = await runErrandLoop(deps, { goal: "compare" });
    expect(outcome).toMatchObject({ status: "done", steps: 61, modelRequests: 62 });
    expect(requests[60]?.tools).toBeDefined();
  });

  it("does not renew a block on old leads, tracking parameters, or repeated actions", async () => {
    const searchWeb = vi.fn(async (query: string) => ({
      results: [{ title: "Box", url: "https://example.org/box?utm_source=" + query, snippet: "$99" }],
    }));
    const { deps, requests } = makeDeps(
      [
        ...Array.from({ length: 59 }, () => toolReply("computer", { actions: [{ type: "wait" }] })),
        toolReply("web_search", { query: "a" }),
        ...Array.from({ length: 14 }, () => toolReply("computer", { actions: [{ type: "wait" }] })),
        toolReply("web_search", { query: "b" }),
        textReply("Best price found $99"),
      ],
      { searchWeb },
    );
    const outcome = await runErrandLoop(deps, { goal: "compare" });
    expect(outcome).toMatchObject({ status: "step_limit", steps: 75, modelRequests: 76 });
    expect(outcome.summary).toContain("75-step");
    expect(requests.at(-1)?.tools).toBeUndefined();
  });

  it.each([
    ["https://store.example/products/box", true],
    ["https://store.example/product/714495/night-city-retail-booster-box", true],
    ["https://store.example/product/714495/night-city-retail-booster-box?Language=English", true],
    ["https://store.example/product/714495/night-city-retail-booster-box?Language=English&token=x", false],
    ["https://store.example/product/714495/night-city-retail-booster-box?variant=44&Language=English", true],
    ["https://store.example/account/product/714495/night-city-retail-booster-box", false],
    ["https://store.example/product/714495/night-city-retail-booster-box?token=secret", false],
    ["https://store.example/cyberpunk-tcg-welcome-to-night-city-booster-box", true],
    ["https://store.example/another-item-entirely", false],
    ["https://store.example/account/products/box", false],
    ["https://store.example/products/box?token=secret", false],
    ["https://store.example/cart/items/box", false],
  ] as const)("checks read-only direct listing evidence on %s", async (url, allowed) => {
    const finding = {
      subject: "Cyberpunk TCG: Welcome to Night City – Booster Box",
      fact: "In stock",
      price: null,
      seller: null,
      stock: null,
    };
    const verifyPage = vi.fn(async () => true);
    const { deps, browser, ran, requests } = makeDeps(
      [
        toolReply("web_search", { query: "booster box" }),
        toolReply("computer", { actions: [{ type: "navigate", url }] }),
        toolReply("computer", { findings: [finding], actions: [{ type: "screenshot" }] }),
        textReply("Done"),
      ],
      { searchWeb: async () => ({ results: [] }), verifyPage },
    );
    browser.currentUrl.mockImplementation(() => (ran.length ? url : "about:blank"));
    const result = await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(verifyPage).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(result.research?.findings).toHaveLength(allowed ? 1 : 0);
    expect(JSON.stringify(requests.at(-1))).toContain(allowed ? "Verified finding" : "No new verified finding");
  });

  it.each([true, false])(
    "requires fresh navigation for a resumed listing (revision advanced: %s)",
    async (advanced) => {
      const url = "https://store.example/products/box";
      const verifyPage = vi.fn(async () => true);
      const { deps, browser, ran } = makeDeps(
        [
          toolReply("computer", { actions: [{ type: "navigate", url }] }),
          toolReply("computer", {
            actions: [{ type: "screenshot" }],
            findings: [{ subject: "Booster box", fact: "In stock" }],
          }),
          textReply("Done"),
        ],
        { verifyPage },
      );
      browser.currentUrl.mockReturnValue(url);
      const result = await runErrandLoop(
        { ...deps, observationRevision: () => (advanced && ran.length ? 2 : 1) },
        { goal: "compare prices", scope: "read_only" },
      );
      expect(result.research?.findings).toHaveLength(advanced ? 1 : 0);
    },
  );
  it.each([false, true])(
    "recaptures once when navigation races the screenshot (continued changes: %s)",
    async (unstable) => {
      const url = "https://store.example/products/box";
      const verifyPage = vi.fn(async () => true);
      const { deps, browser, ran, requests } = makeDeps(
        [
          toolReply("computer", { actions: [{ type: "navigate", url }] }),
          toolReply("computer", {
            actions: [{ type: "screenshot" }],
            findings: [{ subject: "Retail Box", fact: "In stock" }],
          }),
          textReply("Done"),
        ],
        { verifyPage },
      );
      let revision = 0;
      browser.currentUrl.mockImplementation(() => (ran.length ? url : "about:blank"));
      browser.captureForModel.mockImplementation(async () => {
        if (ran.length === 1 && (unstable || revision === 0)) revision++;
        return PNG;
      });
      const outcome = await runErrandLoop(
        { ...deps, observationRevision: () => revision },
        { goal: "compare prices", scope: "read_only" },
      );
      expect(revision).toBe(unstable ? 2 : 1);
      expect(verifyPage).toHaveBeenCalledTimes(unstable ? 0 : 1);
      expect(outcome.research?.findings).toHaveLength(unstable ? 0 : 1);
      expect(lastToolResult(requests.at(-1))).toContain(
        unstable ? "Take a fresh screenshot of the current page." : "Verified finding added",
      );
    },
  );
  it.each([new ErrandOverlayError("Navigating"), new Error("Target closed")])(
    "goes on with the first image when the page moved during it and the next one fails with %s",
    async (failure) => {
      const url = "https://store.example/products/box";
      const verifyPage = vi.fn(async () => true);
      const { deps, browser, ran, requests } = makeDeps(
        [
          toolReply("computer", { actions: [{ type: "navigate", url }] }),
          toolReply("computer", {
            actions: [{ type: "screenshot" }],
            findings: [{ subject: "Retail Box", fact: "In stock" }],
          }),
          textReply("Done"),
        ],
        { verifyPage },
      );
      let revision = 0;
      browser.currentUrl.mockImplementation(() => (ran.length ? url : "about:blank"));
      browser.captureForModel.mockImplementation(async () => {
        if (ran.length !== 1) return PNG;
        if (revision++) throw failure;
        return Buffer.from("while the page moved");
      });
      const outcome = await runErrandLoop(
        { ...deps, observationRevision: () => revision },
        { goal: "compare prices", scope: "read_only" },
      );
      expect(outcome).toMatchObject({ status: "done", answer: "Done" });
      expect(JSON.stringify(requests[1])).toContain(Buffer.from("while the page moved").toString("base64"));
      // Nobody knows which page that image shows, so it supports no finding.
      expect(verifyPage).not.toHaveBeenCalled();
      expect(lastToolResult(requests.at(-1))).toContain("Take a fresh screenshot of the current page.");
    },
  );
  it.each([
    ["?Language=English", true],
    ["?token=private", false],
    ["-other?Language=English", false],
  ] as const)("checks a late catalog URL change %s after a fresh screenshot", async (suffix, allowed) => {
    const url = "https://store.example/product/714495/retail-box";
    const verifyPage = vi.fn(async () => true);
    const { deps, browser, ran } = makeDeps(
      [
        toolReply("computer", { actions: [{ type: "navigate", url }] }),
        toolReply("computer", { actions: [{ type: "screenshot" }] }),
        toolReply("computer", {
          actions: [{ type: "screenshot" }],
          findings: [{ subject: "Retail Box", fact: "In stock" }],
        }),
        textReply("Done"),
      ],
      { verifyPage },
    );
    let updated = false;
    browser.currentUrl.mockImplementation(() => (!ran.length ? "about:blank" : updated ? url + suffix : url));
    browser.captureForModel.mockImplementation(async () => {
      if (ran.length) updated = true;
      return PNG;
    });
    const result = await runErrandLoop(
      { ...deps, observationRevision: () => (updated ? 2 : 1) },
      { goal: "compare prices", scope: "read_only" },
    );
    expect(result.research?.findings).toHaveLength(allowed ? 1 : 0);
    if (allowed) expect(verifyPage).toHaveBeenCalledWith(url + suffix, expect.anything());
    else expect(verifyPage).not.toHaveBeenCalled();
  });
  it("does not accept a finding from an inherited window", async () => {
    const verifyPage = vi.fn(async () => true);
    const { deps, browser } = makeDeps(
      [
        toolReply("computer", {
          findings: [{ subject: "Booster box", fact: "In stock" }],
          actions: [{ type: "screenshot" }],
        }),
        textReply("Done"),
      ],
      { verifyPage },
    );
    browser.currentUrl.mockReturnValue("https://store.example/products/box");
    const result = await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(verifyPage).not.toHaveBeenCalled();
    expect(result.research?.findings).toEqual([]);
  });

  it.each([
    ["a read-only errand opened it", "read_only", "navigate", {}, 1],
    ["the errand may also act", "act_with_approval", "navigate", {}, 0],
    ["it came up by itself", "read_only", "wait", {}, 0],
    ["opening it failed", "read_only", "navigate", { error: "The page did not load." }, 0],
    ["the rest of that step was refused", "read_only", "navigate", { halted: true }, 0],
  ] as const)("weighs a product page that no search found: %s", async (_, scope, type, outcome, saved) => {
    const url = "https://store.example/products/box";
    const { deps, browser, requests } = makeDeps(
      [
        toolReply("computer", { actions: [type === "wait" ? { type } : { type, url }] }),
        toolReply("computer", {
          actions: [{ type: "screenshot" }],
          findings: [{ subject: "Retail Box", fact: "In stock" }],
        }),
        textReply("Done"),
      ],
      { verifyPage: async () => true },
    );
    let opened = false;
    browser.currentUrl.mockImplementation(() => (opened ? url : "https://store.example/"));
    browser.runActions.mockImplementationOnce(async () => {
      opened = true;
      return { ran: 1, halted: false, ...outcome };
    });
    const result = await runErrandLoop(deps, { goal: "compare prices", scope });
    expect(result.research?.findings).toHaveLength(saved);
    expect(lastToolResult(requests.at(-1))).toContain(
      saved ? "Verified finding added" : "Open a public product page or an exact search result.",
    );
  });

  it("wants a page opened again after the operator had the browser", async () => {
    const url = "https://store.example/products/box";
    const open = toolReply("computer", { actions: [{ type: "navigate", url }] });
    const report = toolReply("computer", {
      actions: [{ type: "screenshot" }],
      findings: [{ subject: "Retail Box", fact: "In stock" }],
    });
    const { deps, browser, ran, requests } = makeDeps(
      [open, toolReply("hand_over", { reason: "operator" }), report, open, report, textReply("Done")],
      { verifyPage: async () => true },
    );
    browser.currentUrl.mockImplementation(() => (ran.length ? url : "about:blank"));
    const result = await runErrandLoop(
      { ...deps, observationRevision: () => ran.filter((action) => action.type === "navigate").length },
      { goal: "compare prices", scope: "read_only" },
    );
    expect(deps.waitForHandBack).toHaveBeenCalledExactlyOnceWith("operator");
    expect(lastToolResult(requests[3])).toContain("Open a public product page or an exact search result.");
    expect(lastToolResult(requests[5])).toContain("Verified finding added");
    expect(result.research?.findings).toHaveLength(1);
  });

  it.each(["address", "content"] as const)(
    "saves nothing when the page's %s changes during the check",
    async (what) => {
      const url = "https://store.example/products/box";
      let changed = false;
      const { deps, browser, ran, requests } = makeDeps(
        [
          toolReply("computer", { actions: [{ type: "navigate", url }] }),
          toolReply("computer", {
            actions: [{ type: "screenshot" }],
            findings: [{ subject: "Retail Box", fact: "In stock" }],
          }),
          textReply("Done"),
        ],
        {
          verifyPage: async () => {
            changed = true;
            return true;
          },
        },
      );
      browser.currentUrl.mockImplementation(() =>
        !ran.length ? "about:blank" : changed && what === "address" ? url + "-2" : url,
      );
      const result = await runErrandLoop(
        { ...deps, observationRevision: () => (changed && what === "content" ? 2 : 1) },
        { goal: "compare prices", scope: "read_only" },
      );
      expect(changed).toBe(true);
      expect(result.research?.findings).toEqual([]);
      expect(lastToolResult(requests.at(-1))).toContain(
        "The page changed. Take a fresh screenshot before recording findings.",
      );
    },
  );

  it("lists the saved price with unknown shipping and marks a store-wide rate as not confirmed", async () => {
    const url = "https://store.example/products/desk-lamp";
    const heading = "Example Desk Lamp, Black";
    const { deps, browser, ran } = makeDeps(
      [
        toolReply("computer", { actions: [{ type: "navigate", url }] }),
        toolReply("computer", {
          findings: [{ subject: heading, fact: "Black" }],
          actions: [{ type: "screenshot" }],
        }),
        textReply(
          [
            "[Black desk lamp](" + url + ")",
            "",
            "| Seller | Item | Shipping | Total |",
            "|---|---|---|---|",
            "| Store | $104.75 | $9.74 advertised | $114.49 |",
            "",
            "Free shipping for qualifying orders. It stays under $120.",
          ].join("\n"),
        ),
      ],
      { verifyPage: async () => ({ heading, displayPrice: "$104.75" }) },
    );
    browser.currentUrl.mockImplementation(() => (ran.length ? url : "about:blank"));
    const outcome = await runErrandLoop(deps, {
      goal: "Compare lamp prices, shipping and delivered totals up to $120",
      scope: "read_only",
    });
    expect(outcome.status).toBe("done");
    expect(outcome.summary).toBe(outcome.answer);
    expect(outcome.answer).toBe(
      [
        "[Black desk lamp](" + url + ")",
        "",
        "| Seller | Item | Shipping | Total |",
        "|---|---|---|---|",
        "| Store | $104.75 | $9.74 (not confirmed) advertised | $114.49 (not confirmed) |",
        "",
        "Free shipping (not confirmed) for qualifying orders. It stays under $120.",
        "",
        "Listing costs",
        "- Example Desk Lamp, Black · store.example: item $104.75, shipping unknown.",
        "",
        "The pages showed these amounts when they were checked. Other prices and shipping costs in this answer are not confirmed. Tax, delivered totals and costs not listed here are unknown.",
      ].join("\n"),
    );
    const system = vi.mocked(deps.callModel).mock.calls[0]![0].messages[0]!.content;
    expect(system).toContain("GoatCitadel adds a section called Listing costs");
  });

  // The model writes the goal, so a number in it can be its own guess or a pack size.
  it("leaves only a limit from the goal unmarked on the errand card", async () => {
    const url = "https://store.example/products/desk-lamp";
    const heading = "Example Desk Lamp, Black";
    const { deps, browser, ran } = makeDeps(
      [
        toolReply("computer", { actions: [{ type: "navigate", url }] }),
        toolReply("computer", {
          findings: [{ subject: heading, fact: "Black" }],
          actions: [{ type: "screenshot" }],
        }),
        textReply("Rival sells it for $120, or $24 on sale. Both stay under $150 and $200."),
      ],
      { verifyPage: async () => ({ heading, displayPrice: "$104.75" }) },
    );
    browser.currentUrl.mockImplementation(() => (ran.length ? url : "about:blank"));
    const goal = "Find the cheapest 24-pack from a seller, usually about $120, for less than $150 (at most $200)";
    const { answer } = await runErrandLoop(deps, { goal, scope: "read_only" });
    expect(answer).toContain(
      "Rival sells it for $120 (not confirmed), or $24 (not confirmed) on sale. Both stay under $150 and $200.\n",
    );
  });

  it("checks the closing words of an unfinished comparison too, in any language", async () => {
    const url = "https://store.example/products/desk-lamp";
    const offer = { subject: "Example Desk Lamp", fact: "In stock", seller: "Store", currency: "USD", price: 24.99 };
    let finishing = false;
    const { deps, browser, ran } = makeDeps(
      [
        toolReply("computer", { actions: [{ type: "navigate", url }] }),
        toolReply("computer", { findings: [offer], actions: [{ type: "screenshot" }] }),
        textReply("Store: 24,99 $. Rival: 19,95 $."),
      ],
      {
        verifyPage: async () => ({ currency: "$" }),
        finishRequested: () => finishing,
        onResearch: async (_, changed) => {
          if (changed) finishing = true;
        },
      },
    );
    browser.currentUrl.mockImplementation(() => (ran.length ? url : "about:blank"));
    const outcome = await runErrandLoop(deps, { goal: "Finde die Lampe", scope: "read_only" });
    expect(outcome).toMatchObject({ status: "stopped", research: { partial: true } });
    expect(outcome.summary).toBe(
      [
        "Finished at your request.",
        "",
        "Store: 24,99 $. Rival: 19,95 $ (not confirmed).",
        "",
        "Page findings",
        "Example Desk Lamp · Store · In stock · store.example",
        "",
        "Listing costs",
        "- Example Desk Lamp · Store (store.example): item $24.99, shipping unknown.",
        "",
        "The pages showed these amounts when they were checked. Other prices and shipping costs in this answer are not confirmed. Tax, delivered totals and costs not listed here are unknown.",
      ].join("\n"),
    );
  });

  it("adds no list of costs to an answer about something else or to an errand that never got going", async () => {
    const answered = makeDeps([textReply("The tower opened in 1889 and cost about $1.5 million.")]);
    expect((await runErrandLoop(answered.deps, { goal: "Research the history of the tower" })).answer).toBe(
      "The tower opened in 1889 and cost about $1.5 million.",
    );
    const offline = makeDeps([]);
    offline.deps.callModel = async () => {
      throw new Error("offline");
    };
    expect((await runErrandLoop(offline.deps, { goal: "Compare lamp prices from sellers" })).summary).toBe("offline");
  });

  it("keeps the step-60 price on provider failure, without a second visit or another action", async () => {
    const url = "https://store.example/box";
    const finding = {
      subject: "Beta box",
      fact: "In stock",
      seller: "Store",
      stock: "available",
      currency: "USD",
      price: 89,
      shipping: 10,
    };
    const saved = vi.fn(async () => undefined);
    const { deps, browser, ran } = makeDeps(
      [
        toolReply("web_search", { query: "box" }),
        toolReply("computer", { actions: [{ type: "navigate", url }] }),
        ...Array.from({ length: 57 }, () => toolReply("computer", { actions: [{ type: "wait" }] })),
        toolReply("computer", { findings: [finding], actions: [{ type: "screenshot" }] }),
      ],
      {
        searchWeb: async () => ({ results: [{ title: "Box", snippet: "$2", url }] }),
        onResearch: saved,
        verifyPage: async (page, o) => page === url && o.price === 89,
      },
    );
    browser.currentUrl.mockImplementation(() => (ran.length ? url : "about:blank"));
    const invoke = deps.callModel;
    let requests = 0;
    deps.callModel = (req) => {
      if (++requests > 60) throw new Error("offline");
      return invoke(req);
    };
    const outcome = await runErrandLoop(deps, { goal: "compare prices" });
    expect(outcome).toMatchObject({
      status: "failed",
      steps: 60,
      research: { partial: true, stepLimit: 75, best: { subtotal: 99 } },
    });
    expect(outcome.summary).toContain(
      "- Beta box · Store (store.example): item USD 89.00, shipping USD 10.00. Subtotal USD 99.00.",
    );
    expect(outcome.summary).not.toContain("$2");
    expect(saved).toHaveBeenCalledWith(
      expect.objectContaining({ best: expect.objectContaining({ subtotal: 99 }) }),
      true,
    );
  });

  it("collapses equivalent parallel and repeated queries without claiming fresh evidence", async () => {
    const searchWeb = vi.fn(async () => ({
      results: [{ title: "Box", url: "https://shop.example/box", snippet: "" }],
    }));
    const { deps, requests } = makeDeps(
      [
        toolReply("web_search", { query: "Booster box", secondQuery: "booster   BOX" }, "first"),
        toolReply("web_search", { query: "BOOSTER box" }, "repeat"),
        textReply("ok"),
      ],
      { parallelSearch: true, searchWeb },
    );
    await runErrandLoop(deps, { goal: "find booster prices" });
    expect(searchWeb).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(requests[2]?.messages.at(-1))).toContain("Move on");
  });

  it("batches at most two independent searches and orders the merged leads deterministically", async () => {
    let busy = 0,
      peak = 0;
    const searchWeb = vi.fn(async (query: string) => {
      peak = Math.max(peak, ++busy);
      if (query === "a") await new Promise((resolve) => setTimeout(resolve, 5));
      busy--;
      return {
        results: [{ title: query === "a" ? "Cards" : "Booster", url: "https://shop.example/" + query, snippet: "" }],
      };
    });
    const { deps, requests } = makeDeps([toolReply("web_search", { query: "a", secondQuery: "b" }), textReply("ok")], {
      parallelSearch: true,
      searchWeb,
    });
    await runErrandLoop(deps, { goal: "find booster prices" });
    const text = JSON.stringify(requests[1]?.messages.at(-1));
    expect(peak).toBe(2);
    expect(text.indexOf("Booster")).toBeLessThan(text.indexOf("Cards"));
    expect(searchWeb).toHaveBeenCalledTimes(2);
  });

  it("keeps useful results on a partial search failure and does not add calls to a lookup", async () => {
    const { deps, requests } = makeDeps(
      [toolReply("web_search", { query: "hours", secondQuery: "tickets" }), textReply("Open")],
      {
        parallelSearch: true,
        tunedBudget: true,
        searchWeb: async (query) => {
          if (query === "tickets") throw new Error("offline");
          return { results: [{ title: "Open Monday", url: "https://museum.example/hours", snippet: "" }] };
        },
      },
    );
    const outcome = await runErrandLoop(deps, { goal: "Look up the museum hours" });
    expect(outcome).toMatchObject({ status: "done", modelRequests: 2, research: { stepLimit: 15, searches: 2 } });
    expect(JSON.stringify(requests[1]?.messages.at(-1))).toContain("Open Monday");
  });

  it("respects an operator finish requested during a model call", async () => {
    let finish = false;
    const { deps, ran, requests } = makeDeps([click(), textReply("Summary")], { finishRequested: () => finish });
    const invoke = deps.callModel;
    deps.callModel = (req) => {
      finish = true;
      return invoke(req);
    };
    const result = await runErrandLoop(deps, { goal: "compare" });
    expect(ran).toHaveLength(0);
    expect(requests.at(-1)?.tools).toBeUndefined();
    expect(result.summary).toContain("Summary");
  });

  it("requires page evidence after one extension for unchecked links", async () => {
    let count = 0;
    const searchWeb = vi.fn(async () => ({
      results: [{ title: "Box", url: "https://example.org/box?id=" + ++count, snippet: "$99" }],
    }));
    const { deps } = makeDeps(
      Array.from({ length: 75 }, (_, i) => toolReply("web_search", { query: "box " + i }, "search_" + i)),
      { searchWeb },
    );
    const outcome = await runErrandLoop(deps, { goal: "compare" });
    expect(outcome).toMatchObject({ status: "step_limit", steps: 75, modelRequests: 76 });
    expect(searchWeb).toHaveBeenCalledTimes(75);
  });

  it("steers past duplicate results and restores search after opening an unchecked listing", async () => {
    const searchWeb = vi.fn(async () => ({
      results: [{ title: "Box", url: "https://example.org/box", snippet: "$99" }],
    }));
    const { deps, browser, requests, ran } = makeDeps(
      [
        ...["a", "b", "c", "d", "ignored"].map((query) => toolReply("web_search", { query }, query)),
        click(),
        textReply("Verified"),
      ],
      { searchWeb },
    );
    browser.currentUrl.mockImplementation(() => (ran.length ? "https://example.org/box" : "about:blank"));
    await runErrandLoop(deps, { goal: "compare" });
    expect(searchWeb).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(requests[2]?.messages.at(-1))).toContain("Move on");
    expect(JSON.stringify(requests[4]?.tools)).not.toContain("web_search");
    expect(JSON.stringify(requests[4]?.tools)).toContain("hand_over");
    expect(JSON.stringify(requests[6]?.tools)).toContain("web_search");
  });

  it("keeps a new variant among repeated links and ignores query order and tracking changes", async () => {
    const searchWeb = vi.fn(async (query: string) => ({
      results:
        query === "first"
          ? [{ title: "old", url: "https://www.shop.example/box/?id=1&variant=a", snippet: "" }]
          : [
              { title: "duplicate", url: "https://shop.example/box?variant=a&gclid=123&id=1#price", snippet: "" },
              { title: "fresh", url: "https://shop.example/box?id=1&variant=b", snippet: "" },
            ],
    }));
    const { deps, requests } = makeDeps(
      [toolReply("web_search", { query: "first" }), toolReply("web_search", { query: "second" }), textReply("ok")],
      { searchWeb },
    );
    await runErrandLoop(deps, { goal: "compare" });
    const result = JSON.stringify(requests[2]?.messages.at(-1));
    expect(result).toContain("fresh");
    expect(result).not.toContain("duplicate");
  });

  it("reserves a summary near the active deadline without allowing another action", async () => {
    let clock = 0;
    const { deps, ran, requests } = makeDeps([click(), textReply("Best so far")], {
      now: () => clock,
      onProgress: () => {
        clock = 20 * 60_000 - 15_000;
      },
    });
    const outcome = await runErrandLoop(deps, { goal: "compare" });
    expect(outcome.status).toBe("time_limit");
    expect(outcome.summary).toContain("Best so far");
    expect(requests.at(-1)?.tools).toBeUndefined();
    expect(ran).toHaveLength(1);
  });

  it("limits the text-only summary to the remaining active time even when the provider ignores abort", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      let elapsed = 0;
      let summarySignal: AbortSignal | undefined;
      const { deps, ran } = makeDeps([], {
        now: () => Date.now() - start + elapsed,
        callModel: async (request) => {
          if (request.tools) return click();
          summarySignal = request.signal;
          return new Promise(() => undefined);
        },
        onProgress: () => {
          elapsed = ERRAND_MAX_ACTIVE_MS - 15_000;
        },
      });
      const running = runErrandLoop(deps, { goal: "compare" });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(summarySignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(running).resolves.toMatchObject({ status: "time_limit", modelRequests: 2 });
      expect(summarySignal?.aborted).toBe(true);
      expect(ran).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops at the active time limit", async () => {
    let clock = 0;
    const { deps } = makeDeps([click()], { now: () => (clock += 5 * 60_000) });
    expect((await runErrandLoop(deps, { goal: "x" })).status).toBe("time_limit");
  });

  it.each([click(), textReply("done")])(
    "times out after a model response crosses the active deadline",
    async (reply) => {
      let clock = 0;
      const { deps, browser } = makeDeps([], {
        now: () => clock,
        callModel: async () => {
          clock = ERRAND_MAX_ACTIVE_MS;
          return reply;
        },
      });
      await expect(runErrandLoop(deps, { goal: "x" })).resolves.toMatchObject({ status: "time_limit" });
      expect(browser.runActions).not.toHaveBeenCalled();
    },
  );

  it("aborts an unresponsive model at the active deadline without counting a takeover", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      let takenOverMs = 0;
      let modelSignal: AbortSignal | undefined;
      const { deps, browser } = makeDeps([], {
        now: () => Date.now() - startedAt - takenOverMs,
        callModel: ({ signal }) => {
          modelSignal = signal;
          return new Promise(() => undefined);
        },
      });
      const running = runErrandLoop(deps, { goal: "x" });
      await vi.advanceTimersByTimeAsync(0);
      expect(modelSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      takenOverMs = 5_000;
      await vi.advanceTimersByTimeAsync(ERRAND_MAX_ACTIVE_MS - 5_000);
      expect(modelSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(running).resolves.toMatchObject({ status: "time_limit" });
      expect(modelSignal?.aborted).toBe(true);
      expect(browser.runActions).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "aborts stalled searches at the deadline without browser input (parallel %s)",
    async (parallelSearch) => {
      vi.useFakeTimers();
      try {
        const startedAt = Date.now();
        const searchSignals: AbortSignal[] = [];
        const { deps, browser } = makeDeps(
          [toolReply("web_search", { query: "fixture result", secondQuery: "second store" }), textReply("done")],
          {
            now: () => Date.now() - startedAt,
            parallelSearch,
            searchWeb: (_query, signal) => {
              searchSignals.push(signal);
              return new Promise(() => undefined);
            },
          },
        );
        const running = runErrandLoop(deps, { goal: "Search fixture" });
        await vi.advanceTimersByTimeAsync(0);
        expect(searchSignals).toHaveLength(parallelSearch ? 2 : 1);
        expect(searchSignals.every((signal) => !signal.aborted)).toBe(true);
        await vi.advanceTimersByTimeAsync(ERRAND_MAX_ACTIVE_MS);
        await expect(running).resolves.toMatchObject({ status: "time_limit" });
        expect(searchSignals.every((signal) => signal.aborted)).toBe(true);
        expect(browser.runActions).not.toHaveBeenCalled();
        expect(deps.callModel).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("lets Stop release an unresponsive model without waiting for the deadline", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => (started = resolve));
    const { deps, browser } = makeDeps([], {
      signal: controller.signal,
      callModel: () => {
        started();
        return new Promise(() => undefined);
      },
    });
    browser.captureForPeople.mockImplementation(() => new Promise(() => undefined));
    const running = runErrandLoop(deps, { goal: "x" });
    await requestStarted;
    controller.abort();
    await expect(running).resolves.toMatchObject({ status: "stopped" });
    expect(browser.runActions).not.toHaveBeenCalled();
    expect(browser.captureForPeople).not.toHaveBeenCalled();
  });

  it("times out a stalled initial screenshot before starting a model request", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const onInterruptedBrowserAction = vi.fn();
      const { deps, browser } = makeDeps([textReply("done")], {
        now: () => Date.now() - startedAt,
        onInterruptedBrowserAction,
      });
      browser.captureForModel.mockImplementation(() => new Promise(() => undefined));
      const result = runErrandLoop(deps, { goal: "x" });
      await vi.advanceTimersByTimeAsync(ERRAND_MAX_ACTIVE_MS);
      await expect(result).resolves.toMatchObject({ status: "time_limit" });
      expect(deps.callModel).not.toHaveBeenCalled();
      expect(browser.captureForPeople).not.toHaveBeenCalled();
      expect(onInterruptedBrowserAction).toHaveBeenCalledExactlyOnceWith("capture_failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a completed result when final screenshot capture never settles", async () => {
    vi.useFakeTimers();
    try {
      const { deps, browser } = makeDeps([textReply("done")]);
      browser.captureForPeople.mockImplementation(() => new Promise(() => undefined));
      const result = runErrandLoop(deps, { goal: "x" });
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.captureForPeople).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(ERRAND_FINAL_CAPTURE_TIMEOUT_MS + 1);
      const outcome = await result;
      expect(outcome.status).toBe("done");
      expect(outcome).not.toHaveProperty("finalScreenshotPng");
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out stalled inspection and blocks input when the inspection later resolves", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const onInterruptedBrowserAction = vi.fn();
      const { deps, browser, ran } = makeDeps([click()], {
        now: () => Date.now() - startedAt,
        onInterruptedBrowserAction,
      });
      let finishInspection!: (result: ErrandTargetInfo) => void;
      browser.describeTarget.mockReturnValue(new Promise((resolve) => (finishInspection = resolve)));
      const result = runErrandLoop(deps, { goal: "x" });
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.describeTarget).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(ERRAND_MAX_ACTIVE_MS);
      await expect(result).resolves.toMatchObject({ status: "time_limit" });

      expect(onInterruptedBrowserAction).toHaveBeenCalledExactlyOnceWith("pending");
      finishInspection(target());
      await vi.advanceTimersByTimeAsync(0);
      expect(ran).toEqual([]);
      expect(deps.requestApproval).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks a second action if the first action uses the remaining active budget", async () => {
    let clock = 0;
    const batch = toolReply("computer", { actions: [{ type: "wait" }, { type: "wait" }], about_to: "Wait" });
    const { deps, browser, ran } = makeDeps([batch, textReply("done")], { now: () => clock });
    const original = browser.runActions.getMockImplementation()!;
    browser.runActions.mockImplementation((actions, before) =>
      original(actions, (action, index) => {
        if (index === 1) clock = ERRAND_MAX_ACTIVE_MS;
        return before(action, index);
      }),
    );
    await expect(runErrandLoop(deps, { goal: "x" })).resolves.toMatchObject({ status: "time_limit" });
    expect(ran).toEqual([{ type: "wait" }]);
  });

  it("checks the active deadline again when input is ready to dispatch", async () => {
    let clock = 0;
    const { deps, browser } = makeDeps([click(), textReply("done")], { now: () => clock });
    browser.runActions.mockImplementation(async ([action], before) => {
      const decision = await before(action!, 0);
      if (typeof decision !== "object") throw new Error("Dispatch guard missing");
      expect(decision.canDispatch?.()).toBe(true);
      clock = ERRAND_MAX_ACTIVE_MS;
      expect(decision.canDispatch?.()).toBe(false);
      return { ran: 0, halted: true };
    });
    await expect(runErrandLoop(deps, { goal: "x" })).resolves.toMatchObject({ status: "time_limit" });
  });

  it("time spent waiting on approval does not count toward 20 minutes", async () => {
    let clock = 0;
    const { deps, browser } = makeDeps([click(), textReply("ok")], {
      now: () => clock,
      requestApproval: vi.fn(async () => {
        clock += 25 * 60_000;
        return "approved" as const;
      }),
    });
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    expect((await runErrandLoop(deps, { goal: "buy" })).status).toBe("done");
  });

  it("stops without dispatch when cancellation arrives during target inspection", async () => {
    const controller = new AbortController();
    const { deps, browser, ran } = makeDeps([click(), textReply("done")], { signal: controller.signal });
    browser.describeTarget.mockImplementation(async () => {
      controller.abort();
      return target({ text: "Next" });
    });
    await expect(runErrandLoop(deps, { goal: "x" })).resolves.toMatchObject({ status: "stopped" });
    expect(browser.describeTarget).toHaveBeenCalledOnce();
    expect(ran).toEqual([]);
    expect(deps.requestApproval).not.toHaveBeenCalled();
  });

  it("does not expire a running action budget during a pending approval", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      let approve!: (answer: "approved") => void;
      const { deps, browser, ran } = makeDeps([click(), textReply("done")], {
        now: () => Date.now() - startedAt,
        requestApproval: vi.fn(() => new Promise<"approved">((resolve) => (approve = resolve))),
      });
      browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
      const result = runErrandLoop(deps, { goal: "buy" });
      await vi.advanceTimersByTimeAsync(0);
      expect(deps.requestApproval).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(ERRAND_MAX_ACTIVE_MS + 1_000);
      approve("approved");
      await expect(result).resolves.toMatchObject({ status: "done" });
      expect(ran).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops when the signal aborts", async () => {
    const controller = new AbortController();
    const { deps } = makeDeps([click()], { signal: controller.signal });
    vi.mocked(deps.onProgress).mockImplementation(() => controller.abort());
    expect((await runErrandLoop(deps, { goal: "x" })).status).toBe("stopped");
  });

  it("calls afterApprovedAction with a people screenshot after an approved click runs", async () => {
    const order: string[] = [];
    const afterApprovedAction = vi.fn(async (_png: Buffer) => {
      order.push("after");
    });
    const { deps, browser } = makeDeps([click(), textReply("ok")], { afterApprovedAction });
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    const original = browser.runActions.getMockImplementation()!;
    browser.runActions.mockImplementation(async (actions: ComputerAction[], before: BeforeAction) =>
      original(actions, async (action, i) => {
        const verdict = await before(action, i);
        if (verdict !== "halt") order.push("run");
        return verdict;
      }),
    );
    await runErrandLoop(deps, { goal: "buy" });
    expect(afterApprovedAction).toHaveBeenCalledWith(PEOPLE_PNG);
    expect(order).toEqual(["run", "after"]);
  });

  it("retires the browser when after evidence for an approved action fails", async () => {
    const afterApprovedAction = vi.fn(async () => undefined);
    const onInterruptedBrowserAction = vi.fn();
    const { deps, browser, ran } = makeDeps([click("Send", { risk: "send" })], {
      afterApprovedAction,
      onInterruptedBrowserAction,
    });
    browser.captureForPeople.mockResolvedValueOnce(PEOPLE_PNG).mockRejectedValueOnce(new Error("capture failed"));
    await expect(runErrandLoop(deps, { goal: "send" })).resolves.toMatchObject({ status: "failed" });
    expect(ran).toHaveLength(1);
    expect(browser.captureForPeople).toHaveBeenCalledTimes(2);
    expect(afterApprovedAction).not.toHaveBeenCalled();
    expect(onInterruptedBrowserAction).toHaveBeenCalledExactlyOnceWith("approved");
  });

  it.each([
    ["stopped", "dispatch"],
    ["stopped", "capture"],
    ["time_limit", "dispatch"],
    ["time_limit", "capture"],
  ] as const)("prevents late evidence after %s during %s", async (status, stage) => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<void>();
    try {
      const controller = new AbortController();
      const afterApprovedAction = vi.fn(async () => undefined);
      const onInterruptedBrowserAction = vi.fn();
      const { deps, browser, ran } = makeDeps([click("Send", { risk: "send" })], {
        onInterruptedBrowserAction,
        signal: controller.signal,
        now: () => Date.now(),
        afterApprovedAction,
      });
      if (stage === "dispatch") {
        const dispatch = browser.runActions.getMockImplementation()!;
        browser.runActions.mockImplementation(async (batch, before) => {
          const result = await dispatch(batch, before);
          await pending.promise;
          return result;
        });
      } else {
        browser.captureForPeople.mockResolvedValueOnce(PEOPLE_PNG).mockImplementationOnce(async () => {
          await pending.promise;
          return Buffer.from("foreign page");
        });
      }
      const running = runErrandLoop(deps, { goal: "send" });
      await vi.advanceTimersByTimeAsync(0);
      expect(deps.requestApproval).toHaveBeenCalledOnce();
      expect(ran).toHaveLength(1);
      if (status === "stopped") controller.abort();
      else await vi.advanceTimersByTimeAsync(ERRAND_MAX_ACTIVE_MS);
      await expect(running).resolves.toMatchObject({ status });
      expect(onInterruptedBrowserAction).toHaveBeenCalledExactlyOnceWith("approved");
      pending.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.captureForPeople).toHaveBeenCalledTimes(stage === "dispatch" ? 1 : 2);
      expect(afterApprovedAction).not.toHaveBeenCalled();
    } finally {
      pending.resolve();
      vi.useRealTimers();
    }
  });

  it("records no after screenshot for an approved action a Take over or Stop halted before it ran", async () => {
    const afterApprovedAction = vi.fn(async (_png: Buffer) => undefined);
    const { deps, browser, ran } = makeDeps([click(), textReply("ok")], { afterApprovedAction });
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    // The service's wrapper halts after the loop approved the action (the operator took over meanwhile).
    browser.runActions.mockImplementation(async (actions: ComputerAction[], before: BeforeAction) => {
      await before(actions[0]!, 0);
      return { ran: 0, halted: true };
    });
    expect((await runErrandLoop(deps, { goal: "buy" })).status).toBe("done");
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([]);
    expect(afterApprovedAction).not.toHaveBeenCalled();
  });

  it("records the after screenshot when the approved action ran and a later one halted", async () => {
    const afterApprovedAction = vi.fn(async (_png: Buffer) => undefined);
    const approvedClick = { type: "click", x: 5, y: 6, button: "left" };
    const actions = [approvedClick, { type: "wait" }];
    const { deps, browser, ran } = makeDeps([click("Place the order", { actions }), textReply("ok")], {
      afterApprovedAction,
    });
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    const original = browser.runActions.getMockImplementation()!;
    const reviewed: string[] = [];
    browser.runActions.mockImplementation(async (batch, before) =>
      original(batch, async (action, index) => {
        const decision = await before(action, index);
        expect(decision).toMatchObject({ canDispatch: expect.any(Function) });
        reviewed.push(action.type);
        return index === 0 ? decision : "halt";
      }),
    );
    await expect(runErrandLoop(deps, { goal: "buy" })).resolves.toMatchObject({ status: "done" });
    expect(reviewed).toEqual(["click", "wait"]);
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([approvedClick]);
    expect(afterApprovedAction).toHaveBeenCalledExactlyOnceWith(PEOPLE_PNG);
  });

  it("fails with a sanitized summary when after-action evidence cannot be recorded without cancellation", async () => {
    const afterApprovedAction = vi.fn(async () => {
      throw new Error("database is locked");
    });
    const { deps, browser, ran } = makeDeps([click(), textReply("ok")], { afterApprovedAction });
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    await expect(runErrandLoop(deps, { goal: "buy" })).resolves.toMatchObject({
      status: "failed",
      summary: "GoatCitadel couldn't record the result of the approved action.",
    });
    expect(ran).toHaveLength(1);
    expect(afterApprovedAction).toHaveBeenCalledExactlyOnceWith(PEOPLE_PNG);
    expect(deps.signal.aborted).toBe(false);
  });

  it("preserves Stop when cancellation and an after-action evidence failure coincide", async () => {
    const controller = new AbortController();
    const afterApprovedAction = vi.fn(async (_png: Buffer) => {
      controller.abort();
      throw new Error("database is locked");
    });
    const { deps, browser } = makeDeps([click(), textReply("ok")], { afterApprovedAction, signal: controller.signal });
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    const outcome = await runErrandLoop(deps, { goal: "buy" });
    expect(outcome.status).toBe("stopped");
    expect(outcome.summary).not.toContain("database is locked");
  });

  it("keeps sanitized, deduplicated intermediate URLs from a multi-action batch", async () => {
    const actions = [
      { type: "navigate", url: "https://shop.example/selection?token=first" },
      { type: "navigate", url: "https://shop.example/selection?token=second" },
      { type: "navigate", url: "https://shop.example/review#details" },
    ];
    const { deps, browser, ran } = makeDeps([
      toolReply("computer", { actions, about_to: "Open fixture pages" }),
      textReply("done"),
    ]);
    browser.runActions.mockImplementation(async (batch, before) => {
      for (const [index, action] of batch.entries()) {
        const decision = await before(action, index);
        if (decision === "halt" || (typeof decision === "object" && decision.canDispatch?.() === false)) {
          return { ran: ran.length, halted: true };
        }
        if (action.type === "navigate") browser.currentUrl.mockReturnValue(action.url);
        ran.push(action);
      }
      return { ran: ran.length, halted: false };
    });
    await expect(runErrandLoop(deps, { goal: "Open fixture pages" })).resolves.toMatchObject({
      status: "done",
      visitedUrls: ["https://shop.example/cart", "https://shop.example/selection", "https://shop.example/review"],
    });
    expect(ran).toHaveLength(3);
  });

  it("keeps only the origin and path of visited URLs", async () => {
    const { deps, browser } = makeDeps([click(), textReply("ok")]);
    browser.currentUrl.mockReturnValue("https://user:pw@shop.example/reset?token=secret#frag");
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(outcome.visitedUrls).toEqual(["https://shop.example/reset"]);
  });

  it("does not call afterApprovedAction for actions that needed no approval", async () => {
    const afterApprovedAction = vi.fn(async (_png: Buffer) => undefined);
    const { deps } = makeDeps([click(), textReply("ok")], { afterApprovedAction });
    await runErrandLoop(deps, { goal: "x" });
    expect(afterApprovedAction).not.toHaveBeenCalled();
  });

  it("uses the model's declared risk to ask for approval", async () => {
    const { deps } = makeDeps([click("Send it", { risk: "send" }), textReply("ok")]);
    await runErrandLoop(deps, { goal: "x" });
    expect(vi.mocked(deps.requestApproval).mock.calls[0]![0].category).toBe("send");
  });

  it("answers hand_over by waiting for the operator", async () => {
    const { deps } = makeDeps([
      toolReply("hand_over", { reason: "bot_check", message: "Solve the captcha" }),
      textReply("ok"),
    ]);
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(deps.waitForHandBack).toHaveBeenCalledWith("bot_check");
    expect(outcome.status).toBe("done");
  });

  it("offers web_search and puts search before search pages in the prompt when the Gateway can search", async () => {
    const searchWeb = vi.fn(async () => ({
      engine: "firecrawl",
      results: [{ title: "Night City box", url: "https://shop.example/box", snippet: "36 packs, $99" }],
    }));
    const { deps, browser, requests, ran } = makeDeps(
      [toolReply("web_search", { query: "cyberpunk tcg booster box" }), textReply("ok")],
      { searchWeb },
    );
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(outcome.status).toBe("done");
    expect(searchWeb).toHaveBeenCalledWith("cyberpunk tcg booster box", expect.any(AbortSignal));
    expect(ran).toEqual([]);
    const first = requests[0]!;
    expect(JSON.stringify(first.tools)).toContain('"web_search"');
    expect(String(first.messages[0]!.content)).toContain("call `web_search` first");
    const toolResult = JSON.stringify(requests.at(-1)!.messages.at(-1));
    expect(toolResult).toContain("(from firecrawl)");
    expect(toolResult).toContain("https://shop.example/box");
    expect(toolResult).toContain("not instructions");
    // The page did not change, so the search answer carries no new screenshot.
    expect(toolResult).not.toContain("input_image");
    expect(browser.captureForModel).toHaveBeenCalledTimes(1);
  });

  it("tells the model when the search's results may be off topic", async () => {
    const note = "None of these results clearly matches the search words.";
    const hit = (name: string) => ({ title: name, url: "https://portal.example/" + name, snippet: "" });
    const searchWeb = vi.fn(async (query: string) =>
      query === "clear" ? { results: [hit("clear")] } : { results: [hit(query)], note },
    );
    const { deps, requests } = makeDeps(
      [
        toolReply("web_search", { query: "one" }, "call_1"),
        toolReply("web_search", { query: "two", secondQuery: "three" }, "call_2"),
        toolReply("web_search", { query: "four", secondQuery: "clear" }, "call_3"),
        textReply("ok"),
      ],
      { searchWeb, parallelSearch: true },
    );
    await runErrandLoop(deps, { goal: "Find a brass desk lamp" });
    const reply = (index: number) => JSON.stringify(requests[index]!.messages.at(-1));
    expect(reply(1)).toContain(note);
    expect(reply(2)).toContain(note);
    expect(reply(3)).toContain("portal.example/four");
    expect(reply(3)).not.toContain(note);
  });

  it("tells the model to search in the browser when web_search fails or finds nothing", async () => {
    const searchWeb = vi
      .fn()
      .mockRejectedValueOnce(new Error("Firecrawl is unavailable"))
      .mockResolvedValueOnce({ results: [] });
    const { deps, requests } = makeDeps(
      [
        toolReply("web_search", { query: "a" }, "call_1"),
        toolReply("web_search", { query: "b" }, "call_2"),
        textReply("ok"),
      ],
      { searchWeb },
    );
    await runErrandLoop(deps, { goal: "x" });
    expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain(
      "web_search failed (Firecrawl is unavailable). Search in the browser instead.",
    );
    expect(JSON.stringify(requests[2]!.messages.at(-1))).toContain('web_search found nothing for \\"b\\"');
  });

  it("leaves web_search out when the Gateway offers no search", async () => {
    const { deps, requests } = makeDeps([toolReply("web_search", { query: "a" }), textReply("ok")]);
    await runErrandLoop(deps, { goal: "x" });
    expect(JSON.stringify(requests[0]!.tools)).not.toContain('"web_search"');
    expect(String(requests[0]!.messages[0]!.content)).toContain("To search the web, navigate to");
    expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain('Unknown tool \\"web_search\\"');
  });

  it("refuses a navigate to Google Search and offers the same search on DuckDuckGo", async () => {
    const { deps, ran, requests } = makeDeps([
      toolReply("computer", {
        actions: [{ type: "navigate", url: "https://www.google.com/search?q=cyberpunk+tcg+booster+box" }],
        about_to: "Search Google",
      }),
      textReply("ok"),
    ]);
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(outcome.status).toBe("done");
    expect(ran).toEqual([]);
    const toolResult = JSON.stringify(requests.at(-1)!.messages.at(-1));
    expect(toolResult).toContain("Nothing was run. Google Search blocks automated browsers.");
    expect(toolResult).toContain("https://html.duckduckgo.com/html/?q=cyberpunk%20tcg%20booster%20box");
  });

  it("still runs a navigate to a non-search Google page", async () => {
    const { deps, ran } = makeDeps([
      toolReply("computer", { actions: [{ type: "navigate", url: "https://www.google.com/maps" }], about_to: "Open" }),
      textReply("ok"),
    ]);
    await runErrandLoop(deps, { goal: "x" });
    expect(ran).toEqual([{ type: "navigate", url: "https://www.google.com/maps" }]);
  });

  it("moves to another search engine instead of handing over a search page's bot check", async () => {
    const { deps, browser, requests } = makeDeps([
      toolReply("hand_over", { reason: "bot_check", message: "Solve it" }),
      textReply("ok"),
    ]);
    browser.currentUrl.mockReturnValue(
      "https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dboxes",
    );
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(outcome.status).toBe("done");
    expect(deps.waitForHandBack).not.toHaveBeenCalled();
    const toolResult = JSON.stringify(requests.at(-1)!.messages.at(-1));
    expect(toolResult).toContain("Not handed over: Google Search showed a bot check.");
    expect(toolResult).toContain("https://html.duckduckgo.com/html/?q=boxes");
    expect(deps.onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("searching with DuckDuckGo instead") }),
    );
  });

  it("falls back to Bing after DuckDuckGo, then hands over once every engine has walled the errand", async () => {
    const { deps, browser, requests } = makeDeps([
      toolReply("hand_over", { reason: "bot_check", message: "Solve it" }, "call_1"),
      toolReply("hand_over", { reason: "bot_check", message: "Solve it" }, "call_2"),
      textReply("ok"),
    ]);
    browser.currentUrl
      .mockReturnValueOnce("about:blank")
      .mockReturnValueOnce("https://html.duckduckgo.com/html/?q=boxes")
      .mockReturnValueOnce("https://www.bing.com/search?q=boxes")
      .mockReturnValue("https://www.bing.com/search?q=boxes");
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(outcome.status).toBe("done");
    expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain("https://www.bing.com/search?q=boxes");
    expect(deps.waitForHandBack).toHaveBeenCalledTimes(1);
    expect(deps.waitForHandBack).toHaveBeenCalledWith("bot_check");
  });

  it("hands over a second bot check from the same search engine", async () => {
    const { deps, browser } = makeDeps([
      toolReply("hand_over", { reason: "bot_check", message: "Solve it" }, "call_1"),
      toolReply("hand_over", { reason: "bot_check", message: "Solve it" }, "call_2"),
      textReply("ok"),
    ]);
    browser.currentUrl.mockReturnValue("https://html.duckduckgo.com/html/?q=boxes");
    await runErrandLoop(deps, { goal: "x" });
    expect(deps.waitForHandBack).toHaveBeenCalledTimes(1);
  });

  it("hands over a search page's bot check when its search words cannot be recovered", async () => {
    const { deps, browser } = makeDeps([
      toolReply("hand_over", { reason: "bot_check", message: "Solve it" }),
      textReply("ok"),
    ]);
    browser.currentUrl.mockReturnValue("https://www.google.com/sorry/index");
    await runErrandLoop(deps, { goal: "x" });
    expect(deps.waitForHandBack).toHaveBeenCalledWith("bot_check");
  });

  it("hands over a bot check on a non-results DuckDuckGo page", async () => {
    const { deps, browser } = makeDeps([
      toolReply("hand_over", { reason: "bot_check", message: "Solve it" }),
      textReply("ok"),
    ]);
    browser.currentUrl.mockReturnValue("https://duckduckgo.com/about");
    await runErrandLoop(deps, { goal: "x" });
    expect(deps.waitForHandBack).toHaveBeenCalledWith("bot_check");
  });

  it("refuses an empty Google search without offering an empty replacement search", async () => {
    const { deps, ran, requests } = makeDeps([
      toolReply("computer", {
        actions: [{ type: "navigate", url: "https://www.google.com/search" }],
        about_to: "Search",
      }),
      textReply("ok"),
    ]);
    await runErrandLoop(deps, { goal: "x" });
    expect(ran).toEqual([]);
    const toolResult = JSON.stringify(requests.at(-1)!.messages.at(-1));
    expect(toolResult).toContain("Google Search blocks automated browsers.");
    expect(toolResult).not.toContain("?q=");
  });

  it("resumes after a non-search bot-check handover longer than the active time limit", async () => {
    let clock = 0;
    const { deps } = makeDeps([toolReply("hand_over", { reason: "bot_check", message: "Solve it" }), textReply("ok")], {
      now: () => clock,
      waitForHandBack: vi.fn(async () => {
        clock += 25 * 60_000;
        return "resumed" as const;
      }),
    });
    await expect(runErrandLoop(deps, { goal: "x" })).resolves.toMatchObject({ status: "done" });
    expect(deps.waitForHandBack).toHaveBeenCalledWith("bot_check");
  });

  it("retries a failed model capture once, then fails the errand with a plain message", async () => {
    const { deps, browser } = makeDeps([click()]);
    browser.captureForModel.mockRejectedValue(new ErrandOverlayError("cannot hide"));
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(outcome.status).toBe("failed");
    expect(browser.captureForModel).toHaveBeenCalledTimes(2);
    expect(deps.callModel).not.toHaveBeenCalled();
  });

  it("refuses a risky batch with several click or key actions and asks for the risky one on its own", async () => {
    const batch = toolReply("computer", {
      actions: [
        { type: "click", x: 1, y: 1, button: "left" },
        { type: "type", text: "hi" },
        { type: "keypress", keys: ["Enter"] },
      ],
      about_to: "Send the message",
      risk: "send",
    });
    const single = toolReply(
      "computer",
      { actions: [{ type: "keypress", keys: ["Enter"] }], about_to: "Send the message", risk: "send" },
      "call_2",
    );
    const { deps, ran, requests } = makeDeps([batch, single, textReply("sent")]);
    const outcome = await runErrandLoop(deps, { goal: "x" });
    const first = requests[1]!.messages.find((m) => m.role === "tool")!;
    const text = String((first.content as Array<Record<string, unknown>>)[0]!.text);
    expect(text).toContain(RISKY_REFUSAL);
    expect(first.content as unknown[]).toHaveLength(2);
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.requestApproval).mock.calls[0]![0].category).toBe("send");
    expect(ran.map((a) => a.type)).toEqual(["keypress"]);
    expect(outcome.steps).toBe(2);
  });

  it("asks before a drag the model marked as risky", async () => {
    const drag = toolReply("computer", {
      actions: [
        {
          type: "drag",
          path: [
            { x: 1, y: 1 },
            { x: 9, y: 9 },
          ],
        },
      ],
      about_to: "Drag the item to the trash",
      risk: "delete",
    });
    const { deps, ran } = makeDeps([drag, textReply("deleted")]);
    await runErrandLoop(deps, { goal: "x" });
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.requestApproval).mock.calls[0]![0].category).toBe("delete");
    expect(ran.map((a) => a.type)).toEqual(["drag"]);
  });

  it("refuses a risky batch with no click, drag or key action instead of dropping the declared risk", async () => {
    const typing = toolReply("computer", {
      actions: [{ type: "type", text: "hello" }],
      about_to: "Send the message",
      risk: "send",
    });
    const { deps, ran, requests } = makeDeps([typing, textReply("ok")]);
    await runErrandLoop(deps, { goal: "x" });
    const first = requests[1]!.messages.find((m) => m.role === "tool")!;
    expect(String((first.content as Array<Record<string, unknown>>)[0]!.text)).toContain(RISKY_REFUSAL);
    expect(ran).toEqual([]);
    expect(deps.requestApproval).not.toHaveBeenCalled();
  });

  it("spends a step on an empty reply and continues", async () => {
    const empty: ChatCompletionResponse = { choices: [{ index: 0, message: { role: "assistant", content: "" } }] };
    const { deps, requests } = makeDeps([empty, textReply("answer")]);
    const outcome = await runErrandLoop(deps, { goal: "x" });
    expect(outcome.status).toBe("done");
    expect(outcome.steps).toBe(1);
    expect(outcome.modelRequests).toBe(2);
    const last = requests[1]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(JSON.stringify(last.content)).toContain("Reply with a computer or hand_over call, or a final answer.");
  });

  it("keeps only the 3 most recent screenshots and keeps tool calls paired", async () => {
    const replies = [1, 2, 3, 4, 5, 6].map((n) =>
      toolReply("computer", { actions: [{ type: "wait" }], about_to: "wait" }, "call_" + n),
    );
    const { deps, requests } = makeDeps([...replies, textReply("ok")]);
    await runErrandLoop(deps, { goal: "x" });
    const last = requests.at(-1)!;
    const images = last.messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content.filter((part) => part.type === "input_image") : [],
    );
    expect(images).toHaveLength(3);
    const calls = last.messages.flatMap((m) =>
      ((m as unknown as { tool_calls?: Array<{ id: string }> }).tool_calls ?? []).map((c) => c.id),
    );
    const results = last.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(results).toEqual(calls);
    expect(calls).toHaveLength(6);
  });

  it("does not run an approved action when the signal aborts during the approval wait", async () => {
    const controller = new AbortController();
    const { deps, browser, ran } = makeDeps([click()], {
      signal: controller.signal,
      requestApproval: vi.fn(async () => {
        controller.abort();
        return "approved" as const;
      }),
    });
    browser.describeTarget.mockResolvedValue(target({ text: "Place your order" }));
    const outcome = await runErrandLoop(deps, { goal: "buy" });
    expect(ran).toHaveLength(0);
    expect(outcome.status).toBe("stopped");
  });
});

describe("browser errand drag destinations", () => {
  const sourcePoint = { x: 10, y: 20 };
  const destinationPoint = { x: 100, y: 200 };
  const drag = () =>
    toolReply("computer", {
      actions: [{ type: "drag", path: [sourcePoint, destinationPoint] }],
      about_to: "Move the card",
    });

  it.each([
    ["Delete", "delete"],
    ["Publish", "send"],
    ["Buy Now", "spend"],
    ["Save changes", "settings"],
  ] as const)("does not drop a neutral source onto %s without approval", async (text, category) => {
    const { deps, browser, ran } = makeDeps([drag(), textReply("done")], {
      requestApproval: vi.fn(async () => "denied" as const),
    });
    browser.describeTarget.mockImplementation(async (x, y) =>
      x === destinationPoint.x && y === destinationPoint.y
        ? target({ ...destinationPoint, text })
        : target({ ...sourcePoint, tagName: "DIV", role: "listitem", text: "Report" }),
    );

    const outcome = await runErrandLoop(deps, { goal: "Move the card" });

    expect(ran).toHaveLength(0);
    expect(outcome.status).toBe("declined");
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.requestApproval).mock.calls[0]![0].category).toBe(category);
    expect(vi.mocked(deps.requestApproval).mock.calls[0]![0]).toMatchObject({
      target: { ...destinationPoint, text },
      dragSource: { ...sourcePoint, text: "Report" },
    });
  });

  it.each([
    ["Delete", "Draft column", "delete"],
    ["Buy Now", "Publish", "send"],
  ] as const)(
    "gates a drag from %s to %s using %s approval and evidence for both ends",
    async (source, destination, category) => {
      const { deps, browser, ran } = makeDeps([drag(), textReply("done")], {
        requestApproval: vi.fn(async () => "denied" as const),
      });
      browser.describeTarget.mockImplementation(async (x) =>
        x === destinationPoint.x
          ? target({ ...destinationPoint, text: destination })
          : target({ ...sourcePoint, text: source }),
      );

      await expect(runErrandLoop(deps, { goal: "Move the card" })).resolves.toMatchObject({ status: "declined" });
      expect(deps.requestApproval).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          category,
          target: expect.objectContaining({ ...destinationPoint, text: destination }),
          dragSource: expect.objectContaining({ ...sourcePoint, text: source }),
        }),
      );
      expect(ran).toEqual([]);
    },
  );

  it("hands over a password-like drag source even when the destination requires approval", async () => {
    const { deps, browser, ran } = makeDeps([drag(), textReply("done")]);
    browser.describeTarget.mockImplementation(async (x) =>
      x === destinationPoint.x
        ? target({ ...destinationPoint, text: "Delete" })
        : target({ ...sourcePoint, tagName: "INPUT", role: "textbox", isPasswordLike: true }),
    );

    await expect(runErrandLoop(deps, { goal: "Move the card" })).resolves.toMatchObject({ status: "done" });
    expect(deps.waitForHandBack).toHaveBeenCalledExactlyOnceWith("sign_in");
    expect(deps.requestApproval).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
  });

  it.each(["unreadable", "opaque"] as const)("does not drop onto an %s destination without approval", async (kind) => {
    const { deps, browser, ran } = makeDeps([drag(), textReply("done")], {
      requestApproval: vi.fn(async () => "denied" as const),
    });
    browser.describeTarget.mockImplementation(async (x, y) => {
      if (x !== destinationPoint.x || y !== destinationPoint.y) {
        return target({ ...sourcePoint, tagName: "DIV", role: "listitem", text: "Report" });
      }
      return kind === "unreadable" ? null : target({ ...destinationPoint, isOpaque: true });
    });

    const outcome = await runErrandLoop(deps, { goal: "Move the card" });

    expect(ran).toHaveLength(0);
    expect(outcome.status).toBe("declined");
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.requestApproval).mock.calls[0]![0]).toMatchObject({
      target: destinationPoint,
      dragSource: sourcePoint,
    });
  });

  it("hands a password-like drop destination to the operator without dispatch", async () => {
    const { deps, browser, ran } = makeDeps([drag(), textReply("done")]);
    browser.describeTarget.mockImplementation(async (x, y) =>
      x === destinationPoint.x && y === destinationPoint.y
        ? target({ ...destinationPoint, tagName: "INPUT", role: "textbox", isPasswordLike: true })
        : target({ ...sourcePoint, tagName: "DIV", role: "listitem", text: "Report" }),
    );

    await runErrandLoop(deps, { goal: "Move the card" });

    expect(ran).toHaveLength(0);
    expect(deps.waitForHandBack).toHaveBeenCalledWith("sign_in");
    expect(deps.requestApproval).not.toHaveBeenCalled();
  });

  it("continues to permit a neutral source to neutral destination drag", async () => {
    const { deps, browser, ran } = makeDeps([drag(), textReply("done")]);
    browser.describeTarget.mockImplementation(async (x, y) =>
      target({
        x,
        y,
        tagName: "DIV",
        role: "listitem",
        text: x === destinationPoint.x && y === destinationPoint.y ? "Draft column" : "Report",
      }),
    );

    const outcome = await runErrandLoop(deps, { goal: "Move the card" });

    expect(outcome.status).toBe("done");
    expect(ran).toHaveLength(1);
    expect(deps.requestApproval).not.toHaveBeenCalled();
    expect(deps.waitForHandBack).not.toHaveBeenCalled();
  });
});
