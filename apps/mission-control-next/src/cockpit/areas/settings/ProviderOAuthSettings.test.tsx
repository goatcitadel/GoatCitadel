// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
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

it("says that the ChatGPT login could not be read and offers to read it again", async () => {
  const view = await show({ available: false, connected: false });
  expect(view.text).toContain("Login: Could not be read.");
  expect(view.text).toContain("could not read the ChatGPT sign-in from this computer's keychain");
  expect(view.text).not.toContain("Not connected");
  expect(view.button("Start ChatGPT login").disabled).toBe(true);
  await act(async () => view.button("Refresh OAuth status").click());
  expect(view.refreshCodexOAuthStatus).toHaveBeenCalledOnce();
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
