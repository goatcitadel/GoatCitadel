// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_MCP_ACCESS_MESSAGES } from "@goatcitadel/contracts";
import { ChatStreamErrorNotice } from "./ChatStreamErrorNotice";

vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ showTechnicalDetails: true }),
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

describe("Chat stream error notice", () => {
  it.each([
    ["sign_in", "Open sign-in settings", "/settings/access"],
    ["tool_policy", "Inspect tool policy", "/settings/permissions"],
    ["server_disconnected", "Open MCP servers", "/capabilities/connectors"],
  ] as const)("opens the owner for an MCP %s blocker", async (reason, label, destination) => {
    const error = `API error 409: ${JSON.stringify({
      code: "STATE_CONFLICT",
      error: CHAT_MCP_ACCESS_MESSAGES[reason],
      details: { mcpAccessBlocker: reason },
    })}`;
    const onReload = vi.fn();
    await act(async () => root.render(<ChatStreamErrorNotice error={error} source="send" onReload={onReload} />));
    const notice = container.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain(CHAT_MCP_ACCESS_MESSAGES[reason]);
    expect(notice?.querySelector("a")?.textContent).toBe(label);
    expect(notice?.querySelector("a")?.getAttribute("href")).toContain(destination);
    expect(notice?.querySelector("button, details")).toBeNull();
  });

  it("shows plain-language copy for a recognized network failure", async () => {
    await act(async () => root.render(<ChatStreamErrorNotice error="Failed to fetch" source="send" />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Can't reach the GoatCitadel gateway");
    expect(container.querySelector("details")).toBeNull();
  });

  it("keeps the generic sentence and tucks an unrecognized raw error behind technical details", async () => {
    await act(async () => root.render(<ChatStreamErrorNotice error="E_WEIRD_42 internal" source="other" />));
    expect(container.textContent).toContain("The request failed.");
    const details = container.querySelector("details");
    expect(details?.querySelector("summary")?.textContent).toBe("Technical details");
    expect(details?.textContent).toContain("E_WEIRD_42 internal");
    expect(container.querySelector("button")).toBeNull();
  });

  it("offers Reload conversation, which re-reads the conversation without resending (CH-22)", async () => {
    const onReload = vi.fn();
    await act(async () =>
      root.render(<ChatStreamErrorNotice error="stream disconnected" source="send" onReload={onReload} />),
    );
    const reload = [...container.querySelectorAll("button")].find((b) => b.textContent === "Reload conversation");
    expect(reload).toBeDefined();
    await act(async () => reload!.click());
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("links a missing-model failure to setup instead of offering a reload that cannot help", async () => {
    await act(async () =>
      root.render(<ChatStreamErrorNotice error="No model provider is configured." source="send" onReload={vi.fn()} />),
    );
    expect(container.textContent).toContain("The run cannot start because no provider is configured.");
    expect(container.querySelector('a[href^="/settings/first-run"]')?.textContent).toBe("Set up a model");
    expect([...container.querySelectorAll("button")].some((item) => item.textContent === "Reload conversation")).toBe(
      false,
    );
  });

  it("says when another message is still being sent (U-CH-022)", async () => {
    const raw =
      "A chat turn write is already in progress for session session-1. Wait for the current agent-send to finish and retry.";
    await act(async () => root.render(<ChatStreamErrorNotice error={raw} source="send" />));
    expect(container.textContent).toContain("Another message is still being sent in this conversation.");
    expect(container.textContent).not.toContain("The response was interrupted");
    expect(container.querySelector("details")).toBeNull();
  });

  it("shows a Talk problem in its own words, with no reload that cannot help", async () => {
    const raw = "The microphone disconnected, so Talk stopped. Reconnect it, then start Talk again.";
    await act(async () => root.render(<ChatStreamErrorNotice error={raw} source="talk" onReload={vi.fn()} />));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(raw);
  });

  it.each([
    ["Network error POST /api/v1/voice/transcribe: Failed to fetch", "Can't reach the GoatCitadel gateway"],
    ['API error 500: {"error":"spawn failed"}', "The provider request failed"],
    ["Protocol error POST /api/v1/voice/transcribe: malformed JSON response", "The request failed."],
  ])("explains a failed Talk request and keeps its raw text in technical details: %s", async (raw, summary) => {
    await act(async () => root.render(<ChatStreamErrorNotice error={raw} source="talk" onReload={vi.fn()} />));
    const text = container.querySelector('[role="alert"] > p')?.textContent;
    expect(text).toContain(summary);
    expect(text).not.toMatch(/\/api\/|API error|[{}]/);
    expect(container.querySelector("details")?.textContent).toContain(raw);
    expect(container.querySelector("button")).toBeNull();
  });
});
