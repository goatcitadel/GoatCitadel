// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { ChatInspectorTurnPanel } from "./ChatInspectorTurnPanel";

// Catalog labels read the query cache; the model id stands in for its name here.
// Sign-in modes come from the same LLM config read as the provider labels.
const authModes = vi.hoisted((): Record<string, string | undefined> => ({}));
vi.mock("../../data/use-model-label", () => ({
  useModelLabel: (_providerId?: string, modelId?: string) => modelId ?? "Unknown model",
  useProviderAuthMode: (providerId?: string) => (providerId ? authModes[providerId] : undefined),
}));

// It reads through the query cache and has its own tests.
vi.mock("./ChatReplyFields", () => ({
  ChatReplyFields: (scope: Record<string, string>) => <p data-reply-fields="">{JSON.stringify(scope)}</p>,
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

function turnWith(trace: Record<string, unknown>): ChatThreadTurnRecord {
  return {
    turnId: "turn-1",
    trace: { sessionId: "sess-1", model: "model-a", startedAt: "2026-10-25T00:30:20.697Z", ...trace },
    toolRuns: [],
    citations: [],
  } as unknown as ChatThreadTurnRecord;
}

function row(label: string): string | undefined {
  const term = [...container.querySelectorAll("dt")].find((node) => node.textContent === label);
  return term?.nextElementSibling?.textContent ?? undefined;
}

describe("ChatInspectorTurnPanel timing (#499)", () => {
  it("shows the whole turn's recorded time and the model-call time as separate, named figures", () => {
    // The live turn: 21 s from send to finish, 12 s of it waiting on an approval, one 4 s model call.
    act(() =>
      root.render(
        <ChatInspectorTurnPanel
          selectedTurn={turnWith({
            status: "completed",
            finishedAt: "2026-10-25T00:30:41.811Z",
            completion: { status: "complete", repaired: false, latencyMs: 4154 },
          })}
        />,
      ),
    );
    expect(row("Total time")).toBe("21 s");
    expect(row("Model time")).toBe("4 s");
    expect(row("Duration")).toBeUndefined();
  });

  it("separates provider timing from total time and preserves zero cache hits", () => {
    act(() =>
      root.render(
        <ChatInspectorTurnPanel
          selectedTurn={turnWith({
            status: "completed",
            completion: {
              localInference: {
                preparationMs: 1200,
                firstTextMs: 3450,
                promptMs: 3100,
                promptTokens: 423,
                generationMs: 800,
                tokensPerSecond: 40,
                cachedTokens: 0,
              },
            },
          })}
        />,
      ),
    );
    expect(row("Turn preparation")).toBe("1.20 s");
    expect(row("Model to first text")).toBe("3.45 s");
    expect(row("Prompt processing")).toBe("3.10 s · 423 tokens");
    expect(row("Generation")).toBe("0.80 s · 40.0 tokens/s");
    expect(row("Cached input")).toBe("0 tokens");
  });

  it("does not report a total for a turn that has not finished", () => {
    act(() => root.render(<ChatInspectorTurnPanel selectedTurn={turnWith({ status: "waiting_for_approval" })} />));
    expect(row("Cached input")).toBeUndefined();
    expect(row("Turn preparation")).toBeUndefined();
    expect(row("Model to first text")).toBeUndefined();
    expect(row("Total time")).toBe("Not finished");
    expect(row("Model time")).toBe("Not recorded");
  });

  it("says a finished turn's total is not recorded when its finish time is missing", () => {
    act(() => root.render(<ChatInspectorTurnPanel selectedTurn={turnWith({ status: "completed" })} />));
    expect(row("Total time")).toBe("Not recorded");
  });
});

describe("ChatInspectorTurnPanel usual fields", () => {
  const show = (durable: { runId?: string } | undefined, workspaceId?: string) =>
    act(() =>
      root.render(
        <ChatInspectorTurnPanel
          workspaceId={workspaceId}
          selectedTurn={turnWith({ turnId: "turn-1", status: "completed", durable })}
        />,
      ),
    );
  const asked = () => container.querySelector("[data-reply-fields]")?.textContent;

  it("compares a reply with the fields of the workspace it was made in", () => {
    show({ runId: "run-1" }, "shop");
    expect(JSON.parse(asked()!)).toEqual({ sessionId: "sess-1", turnId: "turn-1", workspaceId: "shop" });
  });

  it("doesn't ask for a reply that has no run, or before the workspace is known", () => {
    show(undefined, "shop");
    expect(asked()).toBeUndefined();
    show({ runId: "run-1" });
    expect(asked()).toBeUndefined();
  });
});

describe("ChatInspectorTurnPanel cost (#499)", () => {
  afterEach(() => {
    for (const key of Object.keys(authModes)) delete authModes[key];
  });
  const cliRouting = { effectiveProviderId: "claude-code-cli", effectiveModel: "claude-sonnet-5-5" };
  const cliTurn = () =>
    turnWith({
      status: "completed",
      routing: cliRouting,
      completion: { status: "complete", repaired: false, usage: { inputTokens: 1200, outputTokens: 300 } },
    });

  it("says a subscription sign-in's turn is included in the subscription instead of Unknown", () => {
    authModes["claude-code-cli"] = "claude-code-cli-login";
    act(() => root.render(<ChatInspectorTurnPanel selectedTurn={cliTurn()} />));
    expect(row("Cost")).toBe("Included in Claude subscription");
  });

  it.each([
    { state: "a queued turn", trace: { status: "running", durable: { runId: "run-1", status: "queued" } } },
    {
      state: "a cancelled turn",
      trace: { status: "cancelled", completion: { status: "interrupted", repaired: false } },
    },
    {
      state: "a completed turn with an empty usage record",
      trace: { status: "completed", completion: { status: "complete", repaired: false, usage: {} } },
    },
  ])("keeps Cost unknown for $state without recorded model usage", ({ trace }) => {
    authModes["claude-code-cli"] = "claude-code-cli-login";
    const selectedTurn = turnWith({ ...trace, routing: cliRouting });
    act(() => root.render(<ChatInspectorTurnPanel selectedTurn={selectedTurn} />));
    expect(row("Model")).toContain("claude-sonnet-5-5");
    expect(row("Cost")).toBe("Unknown");
  });

  it("does not infer subscription billing from the provider id alone", () => {
    // No sign-in mode was read for the provider, so its billing is not established.
    act(() => root.render(<ChatInspectorTurnPanel selectedTurn={cliTurn()} />));
    expect(row("Cost")).toBe("Unknown");
  });

  it("keeps Unknown for an API-key provider that recorded no cost", () => {
    authModes["claude-code-cli"] = "api-key";
    act(() => root.render(<ChatInspectorTurnPanel selectedTurn={cliTurn()} />));
    expect(row("Cost")).toBe("Unknown");
  });
});

describe("ChatInspectorTurnPanel chosen because", () => {
  it("says a recorded fallback was a fallback, without printing ids", () => {
    act(() =>
      root.render(
        <ChatInspectorTurnPanel
          selectedTurn={turnWith({
            status: "completed",
            routing: {
              primaryProviderId: "p1",
              primaryModel: "model-a",
              effectiveProviderId: "p2",
              effectiveModel: "model-b",
              fallbackUsed: true,
              fallbackReason: "The provider was unavailable",
            },
          })}
        />,
      ),
    );
    expect(row("Chosen because")).toBe("Fell back from model-a because the provider was unavailable");
  });

  it("names the selected model when nothing changed and stays neutral when nothing is recorded", () => {
    act(() =>
      root.render(
        <ChatInspectorTurnPanel
          selectedTurn={turnWith({
            status: "completed",
            routing: { primaryModel: "model-a", effectiveModel: "model-a" },
          })}
        />,
      ),
    );
    expect(row("Chosen because")).toBe("The requested model; no fallback was needed");
    act(() => root.render(<ChatInspectorTurnPanel selectedTurn={turnWith({ status: "completed", model: "" })} />));
    expect(row("Chosen because")).toBe("Selected by routing rules");
  });

  it("says which setting chose the model when the turn recorded it", () => {
    act(() =>
      root.render(
        <ChatInspectorTurnPanel
          selectedTurn={turnWith({
            status: "completed",
            routing: { primaryModel: "model-a", effectiveModel: "model-a", selectionSource: "global" },
          })}
        />,
      ),
    );
    expect(row("Chosen because")).toBe("Workspace default");
  });
});
