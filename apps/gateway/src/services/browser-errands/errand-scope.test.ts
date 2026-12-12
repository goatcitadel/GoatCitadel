import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionRequest, ChatCompletionResponse } from "@goatcitadel/contracts";
import type { ComputerAction, ErrandTargetInfo } from "@goatcitadel/policy-engine";
import { runErrandLoop, type ErrandLoopDeps } from "./errand-loop.js";
import { ERRAND_READ_ONLY_NOTE } from "./errand-scope.js";

const PNG = Buffer.from("png-bytes");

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

function toolReply(name: string, args: unknown): ChatCompletionResponse {
  return {
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  };
}

const textReply = (text: string): ChatCompletionResponse => ({
  choices: [{ index: 0, message: { role: "assistant", content: text } }],
});

const click = (extra: Record<string, unknown> = {}) =>
  toolReply("computer", {
    actions: [
      { type: "click", x: 5, y: 6, button: "left" },
      { type: "click", x: 7, y: 8, button: "left" },
    ],
    about_to: "Click it",
    ...extra,
  });

type BeforeAction = (action: ComputerAction, index: number) => Promise<"proceed" | "halt">;

function makeDeps(replies: ChatCompletionResponse[], describe: (x: number) => ErrandTargetInfo | null) {
  const requests: ChatCompletionRequest[] = [];
  let index = 0;
  const ran: ComputerAction[] = [];
  const deps: ErrandLoopDeps = {
    callModel: vi.fn(async (request: ChatCompletionRequest) => {
      requests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ChatCompletionRequest);
      const next = replies[Math.min(index, replies.length - 1)]!;
      index += 1;
      return next;
    }),
    browser: {
      captureForModel: vi.fn(async () => PNG),
      captureForPeople: vi.fn(async () => PNG),
      currentUrl: vi.fn(() => "https://shop.example/product"),
      describeTarget: vi.fn(async (x: number) => describe(x)),
      describeFocused: vi.fn(async () => target({ tagName: "INPUT", role: "textbox", text: "" })),
      runActions: vi.fn(async (actions: ComputerAction[], before: BeforeAction) => {
        let count = 0;
        for (const [i, action] of actions.entries()) {
          if ((await before(action, i)) === "halt") return { ran: count, halted: true };
          ran.push(action);
          count += 1;
        }
        return { ran: count, halted: false };
      }),
      overlay: {} as never,
    },
    requestApproval: vi.fn(async () => "approved" as const),
    waitForHandBack: vi.fn(async () => "resumed" as const),
    onProgress: vi.fn(),
    now: () => 0,
    signal: new AbortController().signal,
  };
  return { deps, requests, ran };
}

/** The text the model was sent after its first call. */
const resultText = (requests: ChatCompletionRequest[]) => JSON.stringify(requests[1]?.messages.at(-1));

describe("read-only browser errands", () => {
  it("tells the model the errand is read-only in its first message", async () => {
    const { deps, requests } = makeDeps([textReply("Done")], () => target());
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(JSON.stringify(requests[0]?.messages[1])).toContain(ERRAND_READ_ONLY_NOTE);
  });

  it("does not add the read-only note to an errand that may act", async () => {
    const { deps, requests } = makeDeps([textReply("Done")], () => target());
    await runErrandLoop(deps, { goal: "order it", scope: "act_with_approval" });
    expect(JSON.stringify(requests[0]?.messages)).not.toContain(ERRAND_READ_ONLY_NOTE);
  });

  it("skips a step that would need approval without asking, and keeps going", async () => {
    const { deps, requests, ran } = makeDeps([click(), textReply("Cheapest is $90")], (x) =>
      x === 5 ? target({ text: "Next" }) : target({ text: "Buy now" }),
    );
    const outcome = await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(outcome).toMatchObject({ status: "done", answer: "Cheapest is $90" });
    expect(deps.requestApproval).not.toHaveBeenCalled();
    expect(ran).toEqual([{ type: "click", x: 5, y: 6, button: "left" }]);
    const text = resultText(requests);
    expect(text).toContain("Ran 1 of 2 actions.");
    expect(text).toContain('Click \\"Buy now\\" is outside this read-only errand');
  });

  it("skips a step the model marked as risky", async () => {
    const { deps, requests, ran } = makeDeps(
      [
        toolReply("computer", {
          actions: [{ type: "click", x: 5, y: 6, button: "left" }],
          about_to: "Post the review",
          risk: "send",
        }),
        textReply("Done"),
      ],
      () => target(),
    );
    await runErrandLoop(deps, { goal: "read reviews", scope: "read_only" });
    expect(deps.requestApproval).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
    expect(resultText(requests)).toContain("outside this read-only errand");
  });

  it("skips a sign-in field instead of handing over", async () => {
    const { deps, requests, ran } = makeDeps([click(), textReply("Done")], () =>
      target({ tagName: "INPUT", role: "textbox", text: "", isPasswordLike: true }),
    );
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(deps.waitForHandBack).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
    expect(resultText(requests)).toContain("Signing in is outside this read-only errand");
  });

  it("refuses a hand_over for a sign-in without waiting on the operator", async () => {
    const { deps, requests } = makeDeps(
      [toolReply("hand_over", { reason: "sign_in", message: "Please sign in" }), textReply("Done")],
      () => target(),
    );
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(deps.waitForHandBack).not.toHaveBeenCalled();
    expect(resultText(requests)).toContain("Signing in is outside this read-only errand");
  });

  it("still hands a bot check off a search page to the operator", async () => {
    const { deps } = makeDeps(
      [toolReply("hand_over", { reason: "bot_check", message: "Bot check" }), textReply("Done")],
      () => target(),
    );
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(deps.waitForHandBack).toHaveBeenCalledExactlyOnceWith("bot_check");
  });

  it("still asks before a risky step when the errand may act", async () => {
    const { deps, ran } = makeDeps([click(), textReply("Done")], (x) =>
      x === 5 ? target({ text: "Next" }) : target({ text: "Buy now" }),
    );
    await runErrandLoop(deps, { goal: "order it", scope: "act_with_approval" });
    expect(deps.requestApproval).toHaveBeenCalledTimes(1);
    expect(ran).toHaveLength(2);
  });

  const postForm = { formMethod: "post", formLooksLikeSearch: false, formSubmitText: "Submit" };
  const searchForm = { formMethod: "get", formLooksLikeSearch: true, formSubmitText: "Go" };

  it.each([
    ["a form's submit button", target({ text: "Done", isSubmitControl: true, ...postForm }), "Submitting a form"],
    ["a button labelled Submit", target({ text: "Submit" }), 'Clicking \\"Submit\\"'],
    [
      "a submit button on a form with no method",
      target({ text: "Continue", isSubmitControl: true, formMethod: "get", formLooksLikeSearch: false }),
      "Submitting a form",
    ],
    ["Add to cart", target({ text: "Add to cart" }), 'Clicking \\"Add to cart\\"'],
    ["Sign up", target({ role: "link", text: "Sign up" }), 'Clicking \\"Sign up\\"'],
  ])("skips clicking %s without asking", async (_label, hit, expected) => {
    const { deps, requests, ran } = makeDeps([click(), textReply("Done")], () => hit);
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(deps.requestApproval).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
    expect(resultText(requests)).toContain(`${expected}`);
    expect(resultText(requests)).toContain("outside this read-only errand");
  });

  it("still clicks a search form's button, a plain button and a link", async () => {
    const hits = [
      target({ text: "Go", isSubmitControl: true, ...searchForm }),
      target({ role: "link", text: "Specs" }),
    ];
    const { deps, ran } = makeDeps([click(), textReply("Done")], (x) => (x === 5 ? hits[0]! : hits[1]!));
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(ran).toHaveLength(2);
  });

  it.each([
    ["Enter in a form field", target({ tagName: "INPUT", role: "textbox", text: "Name", ...postForm }), ["Enter"]],
    ["Space on a submit button", target({ text: "Done", isSubmitControl: true, ...postForm }), ["Space"]],
  ])("skips %s that would submit the form", async (_label, focused, keys) => {
    const { deps, requests, ran } = makeDeps(
      [toolReply("computer", { actions: [{ type: "keypress", keys }], about_to: "Submit" }), textReply("Done")],
      () => target(),
    );
    vi.mocked(deps.browser.describeFocused).mockResolvedValue(focused);
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(ran).toEqual([]);
    expect(deps.requestApproval).not.toHaveBeenCalled();
    expect(resultText(requests)).toContain("Submitting a form is outside this read-only errand");
  });

  it.each([["Enter"], ["Space"]])("skips %s on a focused Add to cart button outside any form", async (key) => {
    const { deps, requests, ran } = makeDeps(
      [toolReply("computer", { actions: [{ type: "keypress", keys: [key] }], about_to: "Add it" }), textReply("Done")],
      () => target(),
    );
    vi.mocked(deps.browser.describeFocused).mockResolvedValue(target({ tagName: "BUTTON", text: "Add to cart" }));
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(ran).toEqual([]);
    expect(deps.requestApproval).not.toHaveBeenCalled();
    expect(resultText(requests)).toContain('Pressing a key on \\"Add to cart\\" is outside this read-only errand');
  });

  it("still presses Tab on a focused Add to cart button", async () => {
    const { deps, ran } = makeDeps(
      [toolReply("computer", { actions: [{ type: "keypress", keys: ["Tab"] }], about_to: "Next" }), textReply("Done")],
      () => target(),
    );
    vi.mocked(deps.browser.describeFocused).mockResolvedValue(target({ tagName: "BUTTON", text: "Add to cart" }));
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(ran).toHaveLength(1);
  });

  it("still presses Enter in a search box and types plain text into a form field", async () => {
    const { deps, ran } = makeDeps(
      [
        toolReply("computer", {
          actions: [
            { type: "type", text: "booster box" },
            { type: "keypress", keys: ["Enter"] },
          ],
          about_to: "Search",
        }),
        textReply("Done"),
      ],
      () => target(),
    );
    vi.mocked(deps.browser.describeFocused).mockResolvedValue(
      target({ tagName: "INPUT", role: "textbox", text: "Search", ...searchForm }),
    );
    await runErrandLoop(deps, { goal: "compare prices", scope: "read_only" });
    expect(ran).toHaveLength(2);
  });

  it("does not skip form submissions in an errand that may act", async () => {
    const { deps, ran } = makeDeps([click(), textReply("Done")], () =>
      target({ text: "Submit", isSubmitControl: true, ...postForm }),
    );
    await runErrandLoop(deps, { goal: "fill the form", scope: "act_with_approval" });
    expect(ran).toHaveLength(2);
  });

  it("asks as before when no scope is given", async () => {
    const { deps } = makeDeps([click(), textReply("Done")], () => target({ text: "Buy now" }));
    await runErrandLoop(deps, { goal: "order it" });
    expect(deps.requestApproval).toHaveBeenCalled();
  });
});
