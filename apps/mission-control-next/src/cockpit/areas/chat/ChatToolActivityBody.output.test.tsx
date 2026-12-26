// @vitest-environment happy-dom
import type { ChatThreadTurnRecord, ChatToolRunRecord } from "@goatcitadel/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatToolActivityBody } from "./ChatToolActivityBody";

vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "default" }),
}));

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  client = new QueryClient();
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});

const run = (toolRunId: string, fields: Partial<ChatToolRunRecord>): ChatToolRunRecord => ({
  toolRunId,
  turnId: "turn-1",
  sessionId: "chat-1",
  toolName: "shell.exec",
  args: { command: "npm test" },
  status: "executed",
  startedAt: "2026-12-26T08:00:00.000Z",
  ...fields,
});
const stored = (result: Record<string, unknown> = {}) => ({
  result: {
    storedAsArtifact: true,
    virtualized: true,
    artifactId: "output-1",
    artifactSummary: "Stored shell.exec output as an artifact to keep live context compact.",
    originalByteLength: 217_088,
    ...result,
  },
});
const show = (...toolRuns: ChatToolRunRecord[]) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ChatToolActivityBody
          turn={{ turnId: "turn-1", toolRuns } as unknown as ChatThreadTurnRecord}
          showTechnicalDetails={false}
          live={false}
        />
      </QueryClientProvider>,
    ),
  );
const summaries = () => [...container.querySelectorAll("summary")].map((summary) => summary.textContent);

it("offers the full output of a call whose output was too long for the conversation", async () => {
  await show(run("run-1", stored()));
  expect(summaries()).toEqual(["See the full output 212 KB"]);
  // The link says it; how it is stored is nobody's concern here.
  expect(container.textContent).not.toContain("artifact");
});

it("keeps what the call itself said about its result", async () => {
  await show(run("run-1", stored({ exitCode: 1 })));
  expect(container.textContent).toContain("Command exited with code 1.");
  expect(summaries()).toEqual(["See the full output 212 KB"]);
});

it("offers nothing when all of the output is in the conversation", async () => {
  await show(run("run-1", { result: { exitCode: 0, stdout: "done" } }));
  expect(summaries()).toEqual([]);
});

it("offers it for the tries before the last one too", async () => {
  await show(
    run("run-1", { status: "failed", error: "exit code 1", ...stored() }),
    run("run-2", { startedAt: "2026-12-26T08:01:00.000Z", result: { exitCode: 0, stdout: "done" } }),
  );
  expect(summaries()).toEqual(["1 earlier try", "See the full output 212 KB"]);
});
