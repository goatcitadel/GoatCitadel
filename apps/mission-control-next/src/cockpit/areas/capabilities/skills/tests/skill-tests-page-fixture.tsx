import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { vi } from "vitest";
import { CockpitNavigationProvider } from "../../../../app/CockpitNavigationProvider";

/** The section as a person meets it: what it says, what can be pressed, and where the keyboard is. */
export function createPage(content: () => ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  let root: Root | undefined;

  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>("button")];
  const names = () => buttons().map((item) => item.textContent?.trim() ?? "");
  const button = (name: string) => {
    const found = buttons().find((item) => item.textContent?.trim() === name);
    if (!found) throw new Error(`No button "${name}" among ${names().join(" | ")}`);
    return found;
  };
  const field = (label: string) => {
    const caption = [...container.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label));
    const found = document.getElementById(caption?.htmlFor ?? "");
    if (!found) throw new Error(`No field "${label}"`);
    return found as HTMLTextAreaElement | HTMLSelectElement;
  };
  const settle = (ms = 5) =>
    act(async () => {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
      else await new Promise((resolve) => setTimeout(resolve, ms));
    });
  const open = async () => {
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <QueryClientProvider client={client}>
          <CockpitNavigationProvider>{content()}</CockpitNavigationProvider>
        </QueryClientProvider>,
      ),
    );
    await settle();
  };
  const close = async () => {
    await act(async () => root?.unmount());
    root = undefined;
  };
  return {
    client,
    container,
    names,
    button,
    field,
    settle,
    /** For what loads only once it is needed: on a busy computer that takes a while. */
    until: (check: () => void) => vi.waitFor(check, { timeout: 15_000 }),
    open,
    close,
    /** Closing the panel, or showing it larger, mounts everything in it anew. */
    reopen: async () => {
      await close();
      await open();
    },
    text: () => container.textContent ?? "",
    /** What a screen reader is told without moving there. */
    said: () => container.querySelector('[role="status"]')?.textContent ?? "",
    alerts: () => [...container.querySelectorAll('[role="alert"]')].map((item) => item.textContent),
    rows: () => [...container.querySelectorAll("li")].map((item) => item.textContent ?? ""),
    /** As with the keyboard: the pressed button has focus. */
    press: async (name: string) => {
      const target = button(name);
      target.focus();
      await act(async () => target.click());
      await settle();
    },
    fill: async (label: string, value: string) => {
      const input = field(label);
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, "value")?.set?.call(input, value);
        input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
      });
      await settle();
    },
    /** Opens what is folded away behind these words. */
    unfold: async (words: string, at = 0) => {
      const summary = [...container.querySelectorAll("summary")].filter((item) => item.textContent?.includes(words))[
        at
      ];
      const details = summary?.closest("details");
      if (!details) throw new Error(`Nothing folded behind "${words}"`);
      await act(async () => {
        details.open = true;
        details.dispatchEvent(new Event("toggle"));
      });
      await settle();
    },
    remove: async () => {
      await close();
      container.remove();
      client.clear();
    },
  };
}
