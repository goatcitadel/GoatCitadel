// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { redactStructuredSecrets, type ChatToolRunRecord } from "@goatcitadel/contracts";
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

const call = (result: Record<string, unknown>, toolName: string) =>
  ({
    toolRunId: "run-1",
    turnId: "turn-1",
    sessionId: "chat-1",
    toolName,
    status: "executed",
    startedAt: "2026-12-26T08:00:00.000Z",
    result,
  }) as ChatToolRunRecord;

const answer = (content: string, redactionCount = 0) => ({
  artifact: { artifactId: "output-1", byteLength: content.length },
  content,
  ...(redactionCount ? { publicProjection: { contentRedacted: true, redactionCount } } : {}),
});

/** A record as the Gateway sends it: what looks like a secret is hidden when it is stored, and again when it is read. */
function storedAndRead(record: Record<string, unknown>) {
  const stored = redactStructuredSecrets(record);
  const read = redactStructuredSecrets(stored.value);
  return answer(JSON.stringify(read.value, null, 2), read.redactionCount);
}

const render = (result: Record<string, unknown> = STORED, toolName = "shell.exec") =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ChatToolOutput tool={call(result, toolName)} />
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

  it("keeps the button, and the keyboard's place on it, while it tries again", async () => {
    let answerNow: (value: unknown) => void = () => undefined;
    api.read.mockRejectedValueOnce(new Error("The app is restarting."));
    api.read.mockReturnValueOnce(new Promise((resolve) => (answerNow = resolve)));
    await render();
    await open();
    await vi.waitFor(() => expect(button("Try again")).toBeDefined());
    const again = button("Try again")!;
    again.focus();
    await act(async () => again.click());
    await vi.waitFor(() => expect(container.querySelector("[aria-busy]")).toBe(again));
    expect(document.activeElement).toBe(again);

    await act(async () => answerNow(answer("the page's text")));
    await vi.waitFor(() => expect(area()?.textContent).toBe("the page's text"));
  });

  const HIDDEN = "Values that look like secrets are hidden.";
  const key = (character: string) => `sk-${character.repeat(24)}`;

  it("says that values are hidden when the text has some, and never how many", async () => {
    api.read.mockResolvedValue(storedAndRead({ command: "npm run keys", stdout: `${key("a")}\n${key("b")}\n` }));
    await render();
    await open();
    await vi.waitFor(() => expect(area()?.textContent).toBe("[REDACTED]\n[REDACTED]\n"));
    expect(text()).toContain(HIDDEN);
    expect(text()).not.toMatch(/\d+ values?/u);
  });

  it("says nothing about hidden values when only the command itself had one", async () => {
    const command = `curl -H "Authorization: Bearer ${key("a")}" https://shop.example/orders`;
    api.read.mockResolvedValue(storedAndRead({ command, argv: ["-H", command], stdout: "12 orders" }));
    await render();
    await open();
    await vi.waitFor(() => expect(area()?.textContent).toBe("12 orders"));
    expect(text()).not.toContain("hidden");
  });

  it("shows and saves an answer from the web exactly as it was stored, also when it is JSON", async () => {
    const page = '{"id": 1234567890123456789, "next": null, "errors": [], "stdout": "compiling", "result": "FAILED"}';
    api.read.mockResolvedValue(answer(page));
    await render(STORED, "http.get");
    await open();
    await vi.waitFor(() => expect(area()?.textContent).toBe(page));

    await act(async () => button("Save as a file")!.click());
    const [, file] = api.save.mock.calls[0] as [string, Blob];
    expect(await file.text()).toBe(page);
  });

  it("says when the middle of a command's output was too long to keep, before it is opened", async () => {
    api.read.mockResolvedValue(
      answer(JSON.stringify({ stdout: "first\n…[shell output truncated: 9 bytes omitted]…\nlast" })),
    );
    for (const cut of [{ stdoutTruncated: true }, { stderrTruncated: true }]) {
      await render({ ...STORED, ...cut });
      expect(container.querySelector("summary")?.textContent).toBe("See the output 212 KB");
      expect(text()).toContain("The middle of this output was too long to keep.");
    }
    await open();
    await vi.waitFor(() => expect(area()?.getAttribute("aria-label")).toBe("Run command, output"));
    expect(text()).not.toContain("full output");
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
