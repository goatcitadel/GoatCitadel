// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Plus } from "lucide-react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { publishEventStreamStatus } from "@goatcitadel/mission-control-shared/state/event-stream-status-store";
import { AreaHeader, AreaTabsProvider } from "./AreaHeader";
import { HeaderAction, HeaderActionLabel } from "./HeaderAction";
import { PageRefresh } from "./PageRefresh";

const media = vi.hoisted(() => ({ phone: true }));
vi.mock("@goatcitadel/mission-control-shared/hooks/useMediaQuery", () => ({ useMediaQuery: () => media.phone }));

let main: HTMLElement;
let root: Root;
// The info panel loads its runtime on first use; load it once so no test waits for it.
beforeAll(async () => void (await import("./PopoverRuntime")));
beforeEach(() => {
  media.phone = true;
  main = document.createElement("main");
  main.id = "main-content";
  document.body.append(main);
  root = createRoot(main);
});
afterEach(() => {
  act(() => root.unmount());
  main.remove();
  document.body.replaceChildren();
});
const tabs = ["Health", "Activity", "Spend", "Diagnostics"].map((label) => ({
  id: label.toLowerCase(),
  label,
  href: `/system/${label.toLowerCase()}`,
}));
const show = (node: ReactNode, parent?: (typeof tabs)[number], navigate = vi.fn()) => {
  act(() =>
    root.render(
      <AreaTabsProvider label="System views" tabs={tabs} current="health" parent={parent} navigate={navigate}>
        {node}
      </AreaTabsProvider>,
    ),
  );
  return navigate;
};
const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (node) => (node.getAttribute("aria-label") ?? node.textContent) === name,
  );
const controls = () => main.querySelector<HTMLElement>("[data-header-controls]")!;
const collapsed = () => main.querySelector("[data-area-header]")!.hasAttribute("data-collapsed");
const scrollTo = (top: number) =>
  act(() => {
    main.scrollTop = top;
    main.dispatchEvent(new Event("scroll"));
  });

it("moves the description into an info button beside the title", async () => {
  show(<AreaHeader title="Health" description="What needs attention." />);
  expect(main.textContent).not.toContain("What needs attention.");
  const info = button("About this page")!;
  await act(async () => info.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("What needs attention."));
});

it("keeps the full accessible title while bounding a long phone heading", () => {
  const title = "Project".repeat(50);
  show(<AreaHeader title={title} />);
  const heading = main.querySelector("h1")!;
  expect(heading.textContent).toBe(title);
  expect(heading.title).toBe(title);
  expect(heading.classList.contains("line-clamp-2")).toBe(true);
});

it("shows no info button without a description", () => {
  show(<AreaHeader title="Health" />);
  expect(button("About this page")).toBeUndefined();
});

it("turns actions into icons that keep their names, on the title's row", () => {
  const add = vi.fn();
  publishEventStreamStatus({ state: "open", reconnectAttempts: 0 });
  show(
    <AreaHeader
      title="Health"
      actions={
        <>
          <HeaderAction icon={Plus} label="New board" variant="primary" onClick={add} />
          <a href="/chat">
            <HeaderActionLabel icon={Plus} label="Back to channels" />
          </a>
          <PageRefresh live={false} busy={false} onRefresh={vi.fn()} />
        </>
      }
    />,
  );
  const row = main.querySelector("h1")!.closest("[data-header-title-row]")!;
  for (const name of ["New board", "Refresh"]) {
    expect(row.contains(button(name)!)).toBe(true);
    expect(button(name)!.textContent).toBe("");
    expect(button(name)!.className).toContain("size-11");
  }
  act(() => button("New board")!.click());
  expect(add).toHaveBeenCalledOnce();
  expect(row.querySelector("a .sr-only")?.textContent).toBe("Back to channels");
});

it("keeps a busy icon action named, focusable and inert to clicks", () => {
  const refresh = vi.fn();
  show(<AreaHeader title="Health" actions={<PageRefresh live={false} busy onRefresh={refresh} />} />);
  const control = button("Refresh")!;
  expect(control.getAttribute("aria-busy")).toBe("true");
  expect(control.disabled).toBe(false);
  act(() => control.click());
  expect(refresh).not.toHaveBeenCalled();
});

it("leads back to the owning tab from an arrow before the title", () => {
  const navigate = show(<AreaHeader title="Repairs" />, tabs[0]);
  const back = main.querySelector<HTMLAnchorElement>('a[aria-label="Back to Health"]')!;
  expect(new URL(back.href).searchParams.get("shell")).toBe("cockpit");
  expect(back.compareDocumentPosition(main.querySelector("h1")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  act(() => back.click());
  expect(navigate).toHaveBeenCalledWith("/system/health");
});

it("lets status lines scroll with the page instead of staying in the fixed header", () => {
  show(
    <AreaHeader title="Health">
      <p data-status="">Updated just now</p>
    </AreaHeader>,
  );
  expect(main.querySelector("[data-status]")).not.toBeNull();
  expect(main.querySelector("header [data-status]")).toBeNull();
});

it("leaves only the title row after 80 px and brings the rest back on the way up", () => {
  show(<AreaHeader title="Health" />);
  scrollTo(60);
  expect(collapsed()).toBe(false);
  scrollTo(200);
  expect(collapsed()).toBe(true);
  scrollTo(160);
  expect(collapsed()).toBe(false);
  scrollTo(300);
  expect(collapsed()).toBe(true);
  scrollTo(40);
  expect(collapsed()).toBe(false);
  expect(controls().className).toContain("motion-reduce:transition-none");
});

it("never moves focus, and keyboard focus brings the controls back", () => {
  show(<AreaHeader title="Health" actions={<HeaderAction icon={Plus} label="New board" />} />);
  act(() => button("New board")!.focus());
  scrollTo(200);
  expect(document.activeElement).toBe(button("New board"));
  expect(collapsed()).toBe(true);
  act(() => controls().querySelector("select")!.focus());
  expect(collapsed()).toBe(false);
});

it("shows extra pickers beside the section picker, or one row in their place", () => {
  show(<AreaHeader title="Advanced" phonePicker={<select aria-label="Section" />} />);
  expect(controls().querySelectorAll("select")).toHaveLength(2);
  show(
    <AreaHeader title="Advanced" phonePicker={<select aria-label="Section" />} phoneRow={<input type="search" />} />,
  );
  expect(controls().querySelectorAll("select")).toHaveLength(0);
  expect(controls().querySelector("input")).not.toBeNull();
});

it("keeps what an action opened when the screen crosses the phone width", () => {
  function Archive() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <HeaderAction icon={Plus} label="Archive board" onClick={() => setOpen(true)} />
        {open ? <div role="dialog">Review the archive</div> : null}
      </>
    );
  }
  const page = () => show(<AreaHeader title="Health" actions={<Archive />} />);
  page();
  act(() => button("Archive board")!.click());
  scrollTo(200);
  for (const phone of [false, true]) {
    media.phone = phone;
    page();
    expect(main.querySelector('[role="dialog"]')).not.toBeNull();
    expect(collapsed()).toBe(false);
  }
});

it("leaves wider screens as they were", () => {
  media.phone = false;
  show(
    <AreaHeader
      title="Health"
      description="What needs attention."
      phonePicker={<select aria-label="Section" />}
      actions={
        <a href="/chat">
          <HeaderActionLabel icon={Plus} label="Back to channels" />
        </a>
      }
    />,
  );
  expect(main.querySelector("[data-area-description]")?.textContent).toBe("What needs attention.");
  expect(main.querySelector("select")).toBeNull();
  expect(main.querySelector("header a")!.innerHTML).toBe("Back to channels");
  expect(button("About this page")).toBeUndefined();
});
