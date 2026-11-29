// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canReadChromeHandoff } from "@goatcitadel/mission-control-shared/api/browser-errands";
import { ChromeShareDraft } from "./ChromeShareDraft";

vi.mock("../../data/use-workspace-name", () => ({ useActiveWorkspaceLabel: () => "Test workspace" }));
vi.mock("@goatcitadel/mission-control-shared/api/browser-errands", () => ({ canReadChromeHandoff: vi.fn() }));
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function render(node: ReactNode) {
  act(() => root.render(node));
}

function confirmAttach() {
  const button = Array.from(container.querySelectorAll("button")).find(
    (item) => item.textContent === "Attach to draft",
  );
  expect(button).toBeDefined();
  act(() => button?.click());
}

function createHost() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const host = {
    postMessage: vi.fn<(message: { context?: string; action?: string; attached?: boolean; id?: string }) => void>(),
    addEventListener: (_type: "message", listener: (event: MessageEvent) => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: "message", listener: (event: MessageEvent) => void) => {
      listeners.delete(listener);
    },
  };
  const send = (details: object, origin = window.location.origin) => {
    const event = new MessageEvent("message", {
      origin,
      data: { type: "goatcitadel.chrome-share", version: 1, ...details },
    });
    for (const listener of listeners) listener(event);
  };
  return { host, send };
}

it("waits for confirmation and attaches through the composer with an upload receipt", async () => {
  const { host, send } = createHost();
  vi.stubGlobal(
    "DataTransfer",
    class {
      files: File[] = [];
      items = { add: (file: File) => this.files.push(file) };
    },
  );
  const onUploadFiles = vi.fn().mockResolvedValue(true);
  render(
    <ChromeShareDraft
      host={host}
      destination={{ key: "first", label: "Research", newChat: true }}
      allowed
      onUploadFiles={onUploadFiles}
    />,
  );
  const context = host.postMessage.mock.calls[0]?.[0].context;
  const id = crypto.randomUUID();
  act(() => send({ action: "offer", context, id }, "https://other.example"));
  expect(container.textContent).toBe("");
  act(() => send({ action: "offer", context, id }));
  expect(container.textContent).toContain("Test workspace · Research");
  act(() => send({ action: "attach", context, id, attachment: "Page text" }));
  expect(onUploadFiles).not.toHaveBeenCalled();

  confirmAttach();
  expect(host.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ action: "attach", id, context }));
  await act(async () => {
    send({ action: "attach", context, id, attachment: "Page text" });
  });
  const [file] = onUploadFiles.mock.calls[0]?.[0] as File[];
  expect([file?.name, file?.type, file?.size]).toEqual(["Chrome page.txt", "text/plain", 9]);
  expect(host.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ action: "finish", attached: true, id }));
  expect(container.textContent).toBe("");
});

it("rejects a response for a conversation that was replaced", () => {
  const { host, send } = createHost();
  const onUploadFiles = vi.fn();
  const view = (key: string) => (
    <ChromeShareDraft
      key={key}
      host={host}
      destination={{ key, label: key, newChat: false }}
      allowed
      onUploadFiles={onUploadFiles}
    />
  );
  render(view("first"));
  const context = host.postMessage.mock.calls[0]?.[0].context;
  const id = crypto.randomUUID();
  act(() => send({ action: "offer", context, id }));
  confirmAttach();
  render(view("second"));
  act(() => send({ action: "attach", context, id, attachment: "Page text" }));
  expect(onUploadFiles).not.toHaveBeenCalled();
  expect(container.textContent).toBe("");
});

it("offers dismissal and names the original draft after interrupted attachment", () => {
  const { host, send } = createHost();
  const onUploadFiles = vi.fn();
  render(
    <ChromeShareDraft
      host={host}
      destination={{ key: "other", label: "Other chat", newChat: false }}
      allowed
      onUploadFiles={onUploadFiles}
    />,
  );
  const context = host.postMessage.mock.calls[0]?.[0].context;
  const id = crypto.randomUUID();
  act(() => send({ action: "offer", context, id, interruptedDestination: "Test workspace · Original chat" }));
  expect(container.textContent).toContain("Check the draft in Test workspace · Original chat");
  expect(container.textContent).not.toContain("Attach to draft");
  act(() => container.querySelector("button")?.click());
  expect(host.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ action: "cancel", id, context }));
  expect(onUploadFiles).not.toHaveBeenCalled();
});

it("requires Gateway permission before requesting a read and stages a read-only attachment", async () => {
  const { host, send } = createHost();
  vi.stubGlobal(
    "DataTransfer",
    class {
      files: File[] = [];
      items = { add: (file: File) => this.files.push(file) };
    },
  );
  vi.mocked(canReadChromeHandoff).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const onUploadFiles = vi.fn().mockResolvedValue(true);
  render(
    <ChromeShareDraft
      host={host}
      destination={{ key: "errand", label: "Research", newChat: true }}
      allowed
      onUploadFiles={onUploadFiles}
    />,
  );
  const context = host.postMessage.mock.calls[0]?.[0].context;
  const id = crypto.randomUUID();
  act(() => send({ action: "offer", context, id, purpose: "errand-read" }));
  const read = () =>
    Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent === "Read this tab")
      ?.click();

  await act(async () => {
    read();
  });
  expect(container.textContent).toContain("The local Gateway didn’t allow the read.");
  expect(host.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: "attach" }));
  await act(async () => {
    read();
  });
  expect(host.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ action: "attach", id, context }));
  await act(async () => {
    send({ action: "attach", context, id, purpose: "errand-read", attachment: "Fresh page text" });
  });
  expect(onUploadFiles.mock.calls[0]?.[0][0].name).toBe("Browser Errands Chrome read.txt");
  expect(container.textContent).toContain("The text is attached to this draft.");
});
