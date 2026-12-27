// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import { createDraftStorageKey } from "@goatcitadel/threaded-surface-core";
import { describeFixRequest, fixConversationTitle, openMessageBox, putInMessageBox } from "./fix-request";
import { reviewFinding } from "./review.test-support";

const finding = reviewFinding({
  evidence: [{ path: "src/refunds.ts", startLine: 41, endLine: 58 }],
  suggestedFix: "Send the order's id as the idempotency key.",
});

describe("describeFixRequest", () => {
  it("hands over what the review said, and asks to check it before anything is changed", () => {
    expect(describeFixRequest(finding)).toBe(
      [
        "Fix the problem below. A code review of this project's uncommitted changes reported it.",
        "First check that it is real in the code as it is now. If it isn't, tell me why and change nothing.",
        "Problem: A refund can be sent twice",
        "If the payment service answers late, the retry sends the refund again.",
        "Where: src/refunds.ts, lines 41 to 58 at the time of the review",
        "Suggested fix: Send the order's id as the idempotency key.",
      ].join("\n\n"),
    );
  });

  it("leaves out what the review didn't say", () => {
    const text = describeFixRequest(reviewFinding({ title: "No tests", summary: "No tests", files: [] }));

    expect(text).toContain("Problem: No tests");
    expect(text.match(/No tests/gu)).toHaveLength(1);
    expect(text).not.toMatch(/Where|Suggested fix/u);
  });
});

describe("fixConversationTitle", () => {
  it("names the problem, and stays short enough for a list", () => {
    expect(fixConversationTitle(finding)).toBe("Fix: A refund can be sent twice");
    const long = fixConversationTitle(reviewFinding({ title: "x".repeat(300) }));
    expect(long).toHaveLength(120);
    expect(long.endsWith("x…")).toBe(true);
  });

  it("never cuts a character in half", () => {
    for (const before of [113, 114, 115]) {
      const title = fixConversationTitle(reviewFinding({ title: `${"x".repeat(before)}\u{1f410}xxxxxx` }));
      expect(() => encodeURIComponent(title)).not.toThrow();
    }
  });
});

describe("putInMessageBox", () => {
  beforeEach(() => window.localStorage.clear());

  it("saves the text where Chat keeps what was typed but not sent", async () => {
    await putInMessageBox("workspace-a", "session-1", "Fix this");

    expect(window.localStorage.getItem(createDraftStorageKey("workspace-a", "session-1"))).toBe("Fix this");
  });

  it("leaves nothing for someone else who has signed in meanwhile", async () => {
    setGatewayCallerScope("");
    const saving = putInMessageBox("workspace-a", "session-1", "Fix this");
    setGatewayCallerScope("someone-else");

    expect(await saving).toBe(false);
    setGatewayCallerScope("");
    expect(Object.values({ ...window.localStorage })).not.toContain("Fix this");
  });

  it("leaves alone what the person has typed there", async () => {
    const key = createDraftStorageKey("workspace-a", "session-1");
    window.localStorage.setItem(key, "Only in refunds.ts, please");
    await putInMessageBox("workspace-a", "session-1", "Fix this");

    expect(window.localStorage.getItem(key)).toBe("Only in refunds.ts, please");
  });

  it("takes a message box that holds only blank space for an empty one", async () => {
    const key = createDraftStorageKey("workspace-a", "session-1");
    window.localStorage.setItem(key, "\n ");
    await putInMessageBox("workspace-a", "session-1", "Fix this");

    expect(window.localStorage.getItem(key)).toBe("Fix this");
  });
});

describe("openMessageBox", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "<main><h1>Chat</h1><button>Menu</button></main>";
  });
  afterEach(() => vi.useRealTimers());

  const showMessageBox = async ({ session = "session-1", text = "", disabled = false } = {}) => {
    const box = document.createElement("textarea");
    box.id = "cockpit-chat-draft";
    box.dataset.session = session;
    box.value = text;
    box.disabled = disabled;
    document.querySelector("main")!.append(box);
    await vi.advanceTimersByTimeAsync(0);
    return box;
  };

  it("starts at the page's title, and goes on once the conversation shows a message box that takes text", async () => {
    openMessageBox("session-1", "Fix this");
    await vi.advanceTimersByTimeAsync(100);
    const box = await showMessageBox({ disabled: true });
    expect(document.activeElement).toBe(document.querySelector("h1"));
    box.disabled = false;
    await vi.advanceTimersByTimeAsync(0);

    expect(document.activeElement).toBe(box);
  });

  it("goes straight there when Chat shows it at once", async () => {
    openMessageBox("session-1", "Fix this");
    const box = await showMessageBox();
    await vi.advanceTimersByTimeAsync(100);

    expect(document.activeElement).toBe(box);
  });

  it("takes the keyboard from nothing that the person has moved it to", async () => {
    openMessageBox("session-1", "Fix this");
    document.querySelector("button")!.focus();
    await showMessageBox();

    expect(document.activeElement).toBe(document.querySelector("button"));
  });

  it("leaves it where it is when the message box comes much later", async () => {
    openMessageBox("session-1", "Fix this");
    await vi.advanceTimersByTimeAsync(60_000);
    await showMessageBox();

    expect(document.activeElement).toBe(document.querySelector("h1"));
  });

  it("waits for the conversation's own message box while Chat still shows another one", async () => {
    openMessageBox("session-1", "Fix this");
    const box = await showMessageBox({ session: "session-2" });
    expect(box.value).toBe("");
    expect(document.activeElement).not.toBe(box);
    box.dataset.session = "session-1";
    await vi.advanceTimersByTimeAsync(0);

    expect(box.value).toBe("Fix this");
    expect(document.activeElement).toBe(box);
  });

  it("leaves alone what is in the message box", async () => {
    openMessageBox("session-1", "Fix this");
    const box = await showMessageBox({ text: "Only in refunds.ts, please" });

    expect(box.value).toBe("Only in refunds.ts, please");
    expect(document.activeElement).toBe(box);
  });
});
