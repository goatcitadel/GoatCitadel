// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatToolOutput, SHOWN_CHARACTERS } from "./ChatToolOutput";

const api = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/chat", () => ({ fetchChatToolArtifact: api.read }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "shop" }),
}));
vi.mock("../library/library-download", () => ({ saveLibraryDownload: api.save }));

let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  client = new QueryClient();
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.resetAllMocks();
});

const STORED = { artifactId: "output-1", storedAsArtifact: true, originalByteLength: 217_088 };

const command = (result: Record<string, unknown>) =>
  ({
    toolRunId: "run-1",
    turnId: "turn-1",
    sessionId: "chat-1",
    toolName: "shell.exec",
    status: "executed",
    startedAt: "2026-12-26T08:00:00.000Z",
    result,
  }) as ChatToolRunRecord;

const answer = (content: string, redactionCount = 0) => ({
  artifact: { artifactId: "output-1", byteLength: content.length },
  content,
  ...(redactionCount ? { publicProjection: { contentRedacted: true, redactionCount } } : {}),
});

const render = (result: Record<string, unknown> = STORED) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ChatToolOutput tool={command(result)} />
      </QueryClientProvider>,
    ),
  );
const text = () => container.textContent;
const area = () => container.querySelector<HTMLElement>('[role="region"]');
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === name);

async function open() {
  await act(async () => {
    const details = container.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

describe("a tool's full output", () => {
  it("isn't offered when all of it is in the conversation", async () => {
    await render({ exitCode: 0, stdout: "done" });
    expect(container.innerHTML).toBe("");
  });

  it("is read when it is opened, and not before", async () => {
    api.read.mockResolvedValue(answer(JSON.stringify({ command: "npm test", stdout: "12 passed\n1 failed" })));
    await render();
    expect(container.querySelector("summary")?.textContent).toBe("See the full output 212 KB");
    expect(api.read).not.toHaveBeenCalled();

    await open();
    expect(api.read).toHaveBeenCalledExactlyOnceWith("output-1", "shop");
    await vi.waitFor(() => expect(area()?.textContent).toBe("12 passed\n1 failed"));
    // It scrolls, so the keyboard has to reach it, and it needs a name.
    expect(area()?.tabIndex).toBe(0);
    expect(area()?.getAttribute("aria-label")).toBe("Run command, full output");
  });

  it("names the errors a command wrote apart from the rest", async () => {
    api.read.mockResolvedValue(answer(JSON.stringify({ stdout: "12 passed", stderr: "price.test.ts" })));
    await render();
    await open();
    await vi.waitFor(() => expect(area()?.textContent).toBe("12 passedErrors and warningsprice.test.ts"));
  });

  it("says so when there was nothing", async () => {
    api.read.mockResolvedValue(answer(JSON.stringify({ stdout: "", stderr: "" })));
    await render();
    await open();
    await vi.waitFor(() => expect(text()).toContain("There was no output."));
    expect(area()).toBeNull();
    expect(button("Save as a file")).toBeUndefined();
  });

  it("says when it can't be opened, and tries again when asked", async () => {
    api.read.mockRejectedValueOnce(new Error("The app is restarting."));
    api.read.mockResolvedValue(answer("the page's text"));
    await render();
    await open();
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("restarting"));

    await act(async () => button("Try again")!.click());
    await vi.waitFor(() => expect(area()?.textContent).toBe("the page's text"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("says when something that looks like a secret is left out", async () => {
    api.read.mockResolvedValue(answer("key: [REDACTED]", 1));
    await render();
    await open();
    await vi.waitFor(() => expect(text()).toContain("1 value that looks like a secret is hidden."));

    api.read.mockResolvedValue(answer("keys: [REDACTED]", 3));
    await render({ ...STORED, artifactId: "output-2" });
    await open();
    await vi.waitFor(() => expect(text()).toContain("3 values that look like secrets are hidden."));
  });

  it("shows the beginning of a very long output, says so, and saves all of it", async () => {
    const long = "line of text\n".repeat(SHOWN_CHARACTERS / 10);
    api.read.mockResolvedValue(answer(long));
    await render();
    await open();
    await vi.waitFor(() => expect(area()?.textContent).toHaveLength(SHOWN_CHARACTERS));
    expect(text()).toContain("Only the beginning is shown here. The saved file has all of it.");

    await act(async () => button("Save as a file")!.click());
    const [name, file] = api.save.mock.calls[0] as [string, Blob];
    expect(name).toBe("shell.exec-output.txt");
    expect(await file.text()).toBe(long);
  });

  it("says when it can't be saved", async () => {
    api.read.mockResolvedValue(answer("the page's text"));
    api.save.mockImplementation(() => {
      throw new Error("Browser downloads are unavailable in this environment.");
    });
    await render();
    await open();
    await vi.waitFor(() => expect(button("Save as a file")).toBeDefined());
    expect(text()).not.toContain("Only the beginning");
    await act(async () => button("Save as a file")!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("downloads are unavailable");
  });
});
