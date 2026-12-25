// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AreaHeader, AreaTabsProvider } from "./AreaHeader";
import { MetricList } from "./MetricList";
import { Section } from "./Section";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("puts the title row first and the area's tab row under it, with the current tab marked", async () => {
  const navigate = vi.fn();
  await act(async () =>
    root.render(
      <AreaTabsProvider
        label="System views"
        current="spend"
        navigate={navigate}
        tabs={[
          { id: "health", label: "Health", href: "/system" },
          { id: "spend", label: "Spend", href: "/system/spend" },
        ]}
      >
        <AreaHeader title="Spend" description="Model costs by day." actions={<button type="button">Refresh</button>} />
      </AreaTabsProvider>,
    ),
  );
  const header = container.querySelector("header")!;
  const order = [...header.querySelectorAll("h1, nav")].map((node) => node.tagName);
  expect(order).toEqual(["H1", "NAV"]);
  expect(header.querySelector('nav[aria-label="System views"] [aria-current="page"]')?.textContent).toBe("Spend");
  await act(async () => (header.querySelector('a[href="/system"]') as HTMLAnchorElement).click());
  expect(navigate).toHaveBeenCalledWith("/system");
});

it("keeps the tab row at one height across an area's pages: a fixed description slot, status lines after the tabs", async () => {
  const render = async (description: string | undefined, status?: string) =>
    act(async () =>
      root.render(
        <AreaTabsProvider
          label="Library sections"
          current="a"
          navigate={vi.fn()}
          tabs={[{ id: "a", label: "A", href: "/a" }]}
        >
          <AreaHeader title="Page" description={description}>
            {status ? <p data-status="">{status}</p> : null}
          </AreaHeader>
        </AreaTabsProvider>,
      ),
    );
  await render("A long description that would run onto a second line.", "Updated just now");
  const slot = container.querySelector("[data-area-description]")!;
  expect(slot.className).toContain("line-clamp-2");
  expect(slot.className).toContain("min-h-two-lines");
  expect(slot.getAttribute("title")).toBe("A long description that would run onto a second line.");
  const order = [
    ...container.querySelectorAll("header h1, header [data-area-description], header nav, header [data-status]"),
  ].map((node) => node.tagName + (node.hasAttribute("data-status") ? ":status" : ""));
  expect(order).toEqual(["H1", "P", "NAV", "P:status"]);

  await render(undefined);
  const empty = container.querySelector("[data-area-description]")!;
  expect(empty.getAttribute("aria-hidden")).toBe("true");
  expect(empty.className).toContain("min-h-two-lines");
});

it("renders no tab row outside an area and keeps sections and metrics flat", async () => {
  await act(async () =>
    root.render(
      <>
        <AreaHeader title="Inbox" />
        <Section title="Needs decision" description="Approvals waiting on you.">
          <MetricList label="Spend summary" items={[{ term: "Cost", value: "$1.20", hint: "at least" }]} />
        </Section>
      </>,
    ),
  );
  expect(container.querySelector("nav")).toBeNull();
  const section = container.querySelector("section")!;
  expect(section.getAttribute("aria-labelledby")).toBe(section.querySelector("h2")!.id);
  expect(container.querySelector('dl[aria-label="Spend summary"] dt')?.textContent).toBe("Cost");
});

it("puts the Cockpit override in the parent link while keeping normal clicks in the current shell", async () => {
  const navigate = vi.fn();
  await act(async () =>
    root.render(
      <AreaTabsProvider
        label="System views"
        current="runtime"
        navigate={navigate}
        tabs={[]}
        parent={{ id: "health", label: "Health", href: "/system?workspaceId=active#status" }}
      >
        <AreaHeader title="Runtime" />
      </AreaTabsProvider>,
    ),
  );
  const back = container.querySelector<HTMLAnchorElement>("a")!;
  expect(back.getAttribute("href")).toBe("/system?workspaceId=active&shell=cockpit#status");
  await act(async () => back.click());
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/system?workspaceId=active#status");
});

it("lets the actions row shrink and wrap inside a phone-width header", async () => {
  await act(async () => root.render(<AreaHeader title="Settings" actions={<button type="button">Refresh</button>} />));
  const actions = container.querySelector("button")!.parentElement!;
  expect(actions.className).toContain("min-w-0");
  expect(actions.className).toContain("max-w-full");
});
