// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProtectedKeyIssues } from "./ProtectedKeyIssues";

const api = vi.hoisted(() => ({ read: vi.fn(), startOver: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/protected-keys", () => ({
  fetchProtectedKeyIssues: api.read,
  startOverProtectedKey: api.startOver,
}));
vi.mock("@goatcitadel/mission-control-shared/api/client-core", () => ({
  getGatewayApiBaseUrl: () => "http://fixture",
}));
vi.mock("../../ui/Dialog", () => ({
  Dialog: (props: { open: boolean; title: string; description?: string; children: ReactNode }) =>
    props.open ? (
      <section role="dialog" aria-label={props.title}>
        {props.description}
        {props.children}
      </section>
    ) : null,
}));

const MISSING = {
  key: "evidence_signing",
  problem: "missing",
  message: "The signing key is gone.",
  canStartOver: true,
};
let container: HTMLDivElement;
let root: Root;
const panel = () => container.querySelector('[aria-label="Keys that need attention"]');
const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === label);
const press = async (label: string) => {
  button(label)!.focus();
  await act(async () => button(label)!.click());
};
/** Waits in small steps React knows about, so a late update is applied before each look. */
const until = async (check: () => void) =>
  await vi.waitFor(async () => {
    await act(async () => await new Promise<void>((resolve) => setTimeout(resolve, 5)));
    check();
  });

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <button type="button">Refresh Vault metadata</button>
        <ProtectedKeyIssues />
      </QueryClientProvider>,
    ),
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("takes no space while every key works", async () => {
  api.read.mockResolvedValue({ items: [] });
  await mount();
  await until(() => expect(api.read).toHaveBeenCalledOnce());
  expect(panel()).toBeNull();
});

it("starts over only after the consequence is confirmed, then hands focus to a control that is still there", async () => {
  api.read.mockResolvedValue({ items: [MISSING] });
  api.startOver.mockResolvedValue({ items: [] });
  await mount();
  await until(() => expect(panel()?.textContent).toContain("The signing key is gone."));
  await press("Start over with a new key");
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain("signed with a different key");
  expect(api.startOver).not.toHaveBeenCalled();
  await press("Start over");
  await until(() => expect(panel()).toBeNull());
  expect(api.startOver.mock.calls[0]![0]).toBe("evidence_signing");
  await until(() => expect(document.activeElement).toBe(button("Refresh Vault metadata")));
});

it("offers no way to start over while the key may still be there", async () => {
  api.read.mockResolvedValue({ items: [{ ...MISSING, problem: "unreadable", canStartOver: false }] });
  await mount();
  await until(() => expect(button("Check keys again")).toBeDefined());
  expect(button("Start over with a new key")).toBeUndefined();
});

it("keeps the problem on screen, says why and returns to its button when starting over is refused", async () => {
  api.read.mockResolvedValue({ items: [MISSING] });
  api.startOver.mockRejectedValue(new Error("An approval in Inbox still holds a request."));
  await mount();
  await until(() => expect(button("Start over with a new key")).toBeDefined());
  await press("Start over with a new key");
  await press("Start over");
  await until(() => expect(panel()?.textContent).toContain("An approval in Inbox still holds a request."));
  expect(panel()?.textContent).toContain("The signing key is gone.");
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  await until(() => expect(document.activeElement).toBe(button("Start over with a new key")));
});
