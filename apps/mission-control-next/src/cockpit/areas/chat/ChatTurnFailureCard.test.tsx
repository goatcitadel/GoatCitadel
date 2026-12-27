// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { ChatTurnFailure, ChatTurnFailureCard } from "./ChatTurnFailureCard";

vi.mock("../../data/use-model-label", () => ({
  useProviderLabelLookup: () => (id?: string) => (id === "ut11-local-unreachable" ? "Local test runtime" : undefined),
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const render = (element: ReactElement) => act(async () => root.render(element));

describe("ChatTurnFailureCard provider reach failures", () => {
  it("names the provider that dropped the connection and links to model providers", async () => {
    await render(
      <ChatTurnFailureCard
        failed
        answered={false}
        failureClass="network_interrupted"
        providerId="ut11-local-unreachable"
        hint="Check the gateway or network connection, then retry the turn."
      />,
    );
    expect(container.textContent).toContain("Couldn't reach Local test runtime");
    expect(container.textContent).toContain(
      "The connection to Local test runtime dropped before it answered. Check the gateway or network connection, then retry the turn.",
    );
    expect(container.querySelector('a[href^="/settings/models"][href$="#providers"]')?.textContent).toBe(
      "Open model providers",
    );
  });

  it("takes the recovery from the hint for a turn that cannot be resent", async () => {
    await render(
      <ChatTurnFailureCard
        failed
        answered={false}
        failureClass="network_interrupted"
        providerId="ut11-local-unreachable"
        hint="Use Run details under More, below this message."
      />,
    );
    expect(container.textContent).toContain(
      "The connection to Local test runtime dropped before it answered. Use Run details under More, below this message.",
    );
    expect(container.textContent).not.toContain("retry");
  });

  it("keeps the generic card when the turn recorded no provider", async () => {
    await render(
      <ChatTurnFailureCard
        failed
        answered={false}
        failureClass="network_interrupted"
        hint="Check the gateway or network connection, then retry the turn."
      />,
    );
    expect(container.textContent).toContain("The connection dropped");
    expect(container.querySelector('a[href^="/settings/models"][href$="#providers"]')).toBeNull();
  });

  it("keeps the body lowercase mid-sentence when the provider has no label", async () => {
    await render(
      <ChatTurnFailureCard
        failed
        answered={false}
        failureClass="network_interrupted"
        providerId="other"
        hint="Check the gateway or network connection, then retry the turn."
      />,
    );
    expect(container.textContent).toContain("Couldn't reach the model provider");
    expect(container.textContent).toContain(
      "The connection to the model provider dropped before it answered. Check the gateway or network connection, then retry the turn.",
    );
  });

  it("says a named slow provider did not answer in time", async () => {
    await render(
      <ChatTurnFailureCard
        failed
        answered={false}
        failureClass="provider_timeout"
        providerId="ut11-local-unreachable"
        hint="Wait a moment, then retry"
      />,
    );
    expect(container.textContent).toContain("Local test runtime took too long to answer");
    expect(container.textContent).toContain("Local test runtime did not answer in time. Wait a moment, then retry");
  });

  it("says a slow provider took too long, by name", async () => {
    await render(
      <ChatTurnFailureCard
        failed
        answered={false}
        failureClass="provider_timeout"
        providerId="other"
        hint="Wait a moment, then retry"
      />,
    );
    expect(container.textContent).toContain("The model provider took too long to answer");
    expect(container.textContent).toContain("The model provider did not answer in time. Wait a moment, then retry");
  });
});

describe("ChatTurnFailureCard daily spending limit", () => {
  it.each([
    [true, "Your daily spending limit stopped this answer"],
    [false, "This answer may be incomplete"],
  ])("links to the limit when failed is %s", async (failed, title) => {
    await render(
      <ChatTurnFailureCard failed={failed} answered failureClass="budget_exceeded" hint="Raise the limit." />,
    );
    expect(container.textContent).toContain(title);
    expect(container.textContent).toContain("Raise the limit.");
    const link = Array.from(container.querySelectorAll("a")).find((a) => a.textContent === "Change limit");
    expect(link?.getAttribute("href")).toMatch(/^\/settings\/safety.*#daily-spending-limit$/u);
    if (!failed) expect(container.textContent).toContain("Cause: your daily spending limit.");
  });
});

describe("a reply that ended early", () => {
  const LIMIT = "This reply reached the limit you set (30 minutes) before the work was finished.";
  const CONTEXT = "This reply gathered nearly as much as the model can read at once before the work was finished.";
  const turn = (replyStop: string, message: string) =>
    ({
      turnId: "t1",
      trace: {
        status: "partial",
        failure: {
          failureClass: "turn_budget_exceeded",
          message,
          recommendedAction: "continue_from_partial",
          replyStop,
        },
      },
      assistantMessage: { content: "What I found" },
    }) as unknown as ChatThreadTurnRecord;
  const composer = { draft: "", canSend: true, selectedSessionId: "s1", onDraftChange: vi.fn(), onSend: vi.fn() };
  const show = (replyStop: string, message: string, resendable = true) =>
    render(
      <ChatTurnFailure
        turn={turn(replyStop, message)}
        failed={false}
        answered
        resendable={resendable}
        continueActions={composer as unknown as MissionThreadedActiveSessionSurfaceProps}
      />,
    );
  const continueButton = () =>
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Continue");
  const limitLink = () => Array.from(container.querySelectorAll("a")).find((a) => a.textContent === "Change limit");

  it("says the user's own limit stopped it and links to that limit", async () => {
    await show("user_limit", LIMIT);
    expect(container.textContent).toContain(
      "This reply reached the limit you set (30 minutes) before the work was finished. Ask GoatCitadel to continue, or change the limit.",
    );
    expect(container.textContent).not.toContain("Cause:");
    expect(limitLink()?.getAttribute("href")).toMatch(/^\/settings\/safety.*#chat-reply-limits$/u);
    expect(continueButton()).toBeDefined();
  });

  it("does not call a full model context a limit", async () => {
    await show("context_full", CONTEXT);
    expect(container.textContent).toContain("as much as the model can read at once");
    expect(container.textContent).not.toContain("limit");
    expect(limitLink()).toBeUndefined();
    expect(continueButton()).toBeDefined();
  });

  it("never suggests continuing in a channel conversation", async () => {
    await show("user_limit", LIMIT, false);
    expect(container.textContent).toContain(LIMIT);
    expect(container.textContent).not.toMatch(/continue/iu);
  });
});

describe("ChatTurnFailureCard blocked tools", () => {
  it("links a blocked tool to the tool rules", async () => {
    await render(
      <ChatTurnFailureCard failed answered={false} failureClass="tool_blocked" hint="Change the rule, then retry." />,
    );
    const link = Array.from(container.querySelectorAll("a")).find((a) => a.textContent === "Open tool rules");
    expect(link?.getAttribute("href")).toMatch(/^\/settings\/safety/u);
    expect(link?.getAttribute("href")).toContain("permission-profile");
  });

  it("offers no tool rules link for another failure", async () => {
    await render(<ChatTurnFailureCard failed answered={false} failureClass="tool_failed" hint="Retry." />);
    expect(container.textContent).not.toContain("Open tool rules");
  });
});
