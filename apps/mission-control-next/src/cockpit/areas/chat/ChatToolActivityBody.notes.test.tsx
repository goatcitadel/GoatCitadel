// @vitest-environment happy-dom
import type { ChatThreadTurnRecord, ChatToolRunRecord } from "@goatcitadel/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatToolActivityBody } from "./ChatToolActivityBody";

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

async function showFailure(run: Partial<ChatToolRunRecord>): Promise<string> {
  const toolRun = {
    toolRunId: "run-1",
    turnId: "turn-1",
    sessionId: "session-1",
    toolName: "obsidian.read",
    status: "failed",
    startedAt: "2026-12-26T00:00:00.000Z",
    ...run,
  };
  const turn = { toolRuns: [toolRun] } as unknown as ChatThreadTurnRecord;
  await act(async () => root.render(<ChatToolActivityBody turn={turn} showTechnicalDetails={false} live={false} />));
  return container.textContent ?? "";
}

describe("a note tool that failed", () => {
  it.each([
    "GoatCitadel can't open the vault folder “D:\\Notes”. Check that its drive is connected.",
    "There is no note “Offline kit” in this vault. Search for it first.",
    "“Approval policy.md” can't be opened. Check that GoatCitadel has permission to open it.",
  ])("says what its tool said: %s", async (sentence) => {
    await expect(showFailure({ error: sentence })).resolves.toContain(sentence);
    const labelled = await showFailure({ error: `execution error: ${sentence}` });
    expect(labelled).toContain(sentence);
    expect(labelled).not.toContain("execution error");
  });

  it("keeps a rule's reason for stopping it, and any other tool's error, as they read elsewhere", async () => {
    const unreadable = "The recorded error isn't in a readable form.";
    const error = "denied: D:\\Notes is outside the allowed paths";
    await expect(showFailure({ status: "blocked", error })).resolves.toContain(unreadable);
    await expect(showFailure({ toolName: "fs.read", error })).resolves.toContain(unreadable);
  });
});
