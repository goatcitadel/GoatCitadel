// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { LlmProviderOAuthProblem } from "@goatcitadel/contracts";
import type { OpenAICodexOAuthStatus } from "@goatcitadel/mission-control-shared/api/client";
import { ProviderOAuthSettings } from "./ProviderOAuthSettings";

type Props = Parameters<typeof ProviderOAuthSettings>[0];

async function show(codexOAuthStatus: Partial<OpenAICodexOAuthStatus>) {
  const refreshCodexOAuthStatus = vi.fn(async () => undefined);
  const container = document.createElement("div");
  const root = createRoot(container);
  const props = {
    oauth: { codexOAuthStatus, refreshCodexOAuthStatus, mutation: {} },
    setup: {},
    configured: true,
    onReview: vi.fn(),
  } as unknown as Props;
  await act(async () => root.render(<ProviderOAuthSettings {...props} />));
  const button = (name: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === name)!;
  return { text: container.textContent ?? "", button, refreshCodexOAuthStatus, close: () => act(() => root.unmount()) };
}

const problem = (kind: LlmProviderOAuthProblem["kind"]) => ({ kind, message: `What to do when it is ${kind}.` });

it("says that the ChatGPT login could not be read just now, and offers to read it again or to sign in", async () => {
  const view = await show({ available: true, connected: false, problem: problem("unreadable") });
  expect(view.text).toContain("Login: Sign-in could not be read.");
  expect(view.text).toContain("What to do when it is unreadable.");
  expect(view.text).not.toContain("Not connected");
  expect(view.button("Start ChatGPT login").disabled).toBe(false);
  await act(async () => view.button("Refresh OAuth status").click());
  expect(view.refreshCodexOAuthStatus).toHaveBeenCalledOnce();
  view.close();
});

it("offers no ChatGPT login on a computer without a keychain", async () => {
  const view = await show({ available: false, connected: false, problem: problem("no_keychain") });
  expect(view.text).toContain("Login: No keychain on this computer.");
  expect(view.text).toContain("What to do when it is no_keychain.");
  expect(view.text).not.toContain("could not be read");
  expect(view.button("Start ChatGPT login").disabled).toBe(true);
  view.close();
});

it("lets the operator renew or remove a stored ChatGPT login that can no longer be used", async () => {
  const view = await show({
    available: true,
    connected: false,
    requiresReauth: true,
    problem: problem("unusable"),
  });
  expect(view.text).toContain("Login: Reauthorization required.");
  expect(view.text).toContain("What to do when it is unusable.");
  expect(view.button("Reconnect ChatGPT").disabled).toBe(false);
  expect(view.button("Review OAuth disconnect").disabled).toBe(false);
  view.close();
});

it.each([
  [{ available: true, connected: true }, "Login: Connected."],
  [{ available: true, connected: false, requiresReauth: true }, "Login: Reauthorization required."],
  [{ available: true, connected: false }, "Login: Not connected."],
])("shows the login state %j", async (status, label) => {
  const view = await show(status);
  expect(view.text).toContain(label);
  expect(view.text).not.toContain("could not read");
  view.close();
});
