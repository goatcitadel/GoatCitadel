// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Storage } from "happy-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { request } from "@goatcitadel/mission-control-shared/api/client-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InspectorProvider } from "../../app/inspector";
import { ChatTranscript } from "./ChatTranscript";

vi.mock("./ChatLearnedFactNotice", () => ({ ChatLearnedFactNotices: () => null }));
vi.mock("./ChatLearnedSkillNotice", () => ({ ChatLearnedSkillNotices: () => null }));
vi.mock("./ChatTurnDetails", () => ({ ChatTurnDetails: () => null }));
vi.mock("./NativeMessageRenderer", () => ({
  NativeMessageRenderer: ({ content }: { content: string }) => <span>{content}</span>,
}));
vi.mock("@goatcitadel/mission-control-shared/api/client-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/client-core")>()),
  request: vi.fn(),
}));
// The sandboxed frame's message channel needs a real browser; this stands in for a widget offering a prompt.
vi.mock("./canvas/CanvasWidgetFrame", () => ({
  CanvasWidgetFrame: ({ onPrompt }: { onPrompt: (text: string) => boolean | void }) => (
    <button
      type="button"
      onClick={(event) => {
        event.currentTarget.dataset.accepted = String(onPrompt("Widget prompt") !== false);
      }}
    >
      Offer prompt
    </button>
  ),
}));

const LIST = "/api/v1/canvas/widgets?sessionId=session-1&workspaceId=workspace-1";
const report = {
  widgetId: "report-1",
  turnId: "t1",
  kind: "report",
  title: "Launch report",
  pinned: false,
  capabilities: {},
  contentHash: "a",
  report: { blocks: [{ kind: "text", text: "Three launches are ready." }] },
};
const html = {
  ...report,
  widgetId: "html-1",
  kind: "html_sandboxed",
  title: "Picker",
  capabilities: { prompt: true },
  report: undefined,
};

function turn(turnId: string): ChatThreadTurnRecord {
  return {
    turnId,
    userMessage: { messageId: `user-${turnId}`, content: `User ${turnId}` },
    assistantMessage: { content: `Assistant ${turnId}` },
    trace: { status: "completed", model: "sample/model" },
    toolRuns: [],
    citations: [],
    branch: { isSelectedPath: true },
  } as unknown as ChatThreadTurnRecord;
}

function surface(overrides: Record<string, unknown> = {}, hasCanvasWidgets = true) {
  return {
    selectedSessionId: "session-1",
    workspaceId: "workspace-1",
    draft: "",
    onDraftChange: vi.fn(),
    composerRef: { current: { focus: vi.fn() } },
    loading: false,
    historicalReadOnly: false,
    sending: false,
    thread: { sessionId: "session-1", turns: [turn("t1"), turn("t2")], hasCanvasWidgets },
    followOutput: true,
    hasActiveStream: false,
    ...overrides,
  } as unknown as MissionThreadedActiveSessionSurfaceProps;
}

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const render = (props: MissionThreadedActiveSessionSurfaceProps) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <InspectorProvider>
          <ChatTranscript props={props} />
        </InspectorProvider>
      </QueryClientProvider>,
    ),
  );
const serve = (...widgets: unknown[]) =>
  vi.mocked(request).mockImplementation(async (path) => (path === LIST ? { widgets, htmlEnabled: true } : {}));
/** Lets lazy code and reads land inside act until the check passes. */
const settle = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    check();
  });
const openPins = async () => {
  await settle(() => expect(container.querySelector("summary")?.textContent).toBe("Pinned widgets"));
  const pins = container.querySelector<HTMLDetailsElement>("details.canvas-pins")!;
  await act(async () => {
    pins.open = true;
    pins.dispatchEvent(new Event("toggle"));
  });
  return pins;
};
/** Serves the list as the Gateway would, with each saved pin showing in the next read. */
const servePins = (...widgets: (typeof report)[]) => {
  let current = widgets;
  vi.mocked(request).mockImplementation(async (path, init) => {
    if (path === LIST) return { widgets: current, htmlEnabled: true };
    const { pinned } = JSON.parse(String(init?.body)) as { pinned: boolean };
    current = current.map((widget) => (path.includes(`/${widget.widgetId}/pin?`) ? { ...widget, pinned } : widget));
    return {};
  });
};
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
const findButton = async (label: string) => {
  await settle(() => expect(button(label)).toBeDefined());
  return button(label)!;
};

beforeEach(() => {
  vi.stubGlobal("localStorage", new Storage());
  vi.mocked(request).mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("<p>Picker</p>")),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  client.clear();
  vi.unstubAllGlobals();
});

describe("Canvas widgets in the Cockpit transcript", () => {
  it("shows a widget after the turn that made it and before the next turn", async () => {
    serve(report);
    await render(surface());
    await settle(() => expect(container.textContent).toContain("Three launches are ready."));
    const card = container.querySelector('section[aria-label="Launch report"]')!;
    const [first, second] = container.querySelectorAll("article[data-turn-id]");
    expect(first!.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.compareDocumentPosition(second!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("asks for no widgets in a conversation that has none", async () => {
    serve(report);
    await render(surface({}, false));
    expect(vi.mocked(request).mock.calls.some(([path]) => String(path).includes("/canvas/"))).toBe(false);
  });

  it("finds widgets from a turn's own Canvas artifact, before the thread says it has any", async () => {
    serve(report);
    const made = { ...turn("t1"), generatedArtifacts: [{ artifactId: "report-1", kind: "canvas" }] };
    await render(surface({ thread: { sessionId: "session-1", turns: [made] } }));
    await settle(() => expect(container.textContent).toContain("Three launches are ready."));
  });

  it("drops one conversation's widgets as soon as another opens", async () => {
    serve(report);
    await render(surface());
    await settle(() => expect(container.textContent).toContain("Three launches are ready."));
    const thread = { sessionId: "session-2", turns: [turn("t1")], hasCanvasWidgets: true };
    vi.mocked(request).mockReturnValue(new Promise(() => {}));
    await render(surface({ selectedSessionId: "session-2", thread }));
    expect(container.textContent).not.toContain("Three launches are ready.");
  });

  it("offers a pinned widget even when its turn is on another branch", async () => {
    serve({ ...report, turnId: "other-branch", pinned: true });
    await render(surface());
    const pins = await openPins();
    expect(pins.querySelector('section[aria-label="Launch report"]')?.textContent).toContain(
      "Three launches are ready.",
    );
  });

  it("saves a pin from the card, shows it, and keeps focus on the button", async () => {
    servePins(report);
    await render(surface());
    const pin = await findButton("Pin");
    pin.focus();
    await act(async () => pin.click());
    await settle(() => expect(pin.textContent).toBe("Unpin"));
    expect(document.activeElement).toBe(pin);
    expect(vi.mocked(request).mock.calls.filter(([path]) => path === LIST).length).toBeGreaterThan(1);
    expect(request).toHaveBeenCalledWith(
      "/api/v1/canvas/widgets/report-1/pin?sessionId=session-1&workspaceId=workspace-1",
      { method: "PUT", body: JSON.stringify({ pinned: true }) },
    );
  });

  it("says when a pin couldn't be saved", async () => {
    vi.mocked(request).mockImplementation(async (path) => {
      if (path === LIST) return { widgets: [report], htmlEnabled: true };
      throw new Error("Unavailable");
    });
    await render(surface());
    const pin = await findButton("Pin");
    await act(async () => pin.click());
    await settle(() => expect(container.textContent).toContain("The pin couldn’t be saved."));
  });

  it("moves focus to the composer when the last pinned widget is unpinned from the panel", async () => {
    servePins({ ...report, turnId: "other-branch", pinned: true });
    const props = surface();
    await render(props);
    const unpin = (await openPins()).querySelector("button")!;
    unpin.focus();
    await act(async () => unpin.click());
    await settle(() => expect(container.querySelector("details.canvas-pins")).toBeNull());
    expect(props.composerRef.current?.focus).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the composer when the last pin goes while the panel's summary has focus", async () => {
    servePins({ ...report, pinned: true });
    const props = surface();
    await render(props);
    const pins = await openPins();
    pins.querySelector("summary")!.focus();
    const card = [...container.querySelectorAll("section.canvas-card")].find((section) => !section.closest("details"))!;
    // Unpinned somewhere else, so focus is still on the summary when the panel goes.
    await act(async () => card.querySelector("button")!.click());
    await settle(() => expect(container.querySelector("details.canvas-pins")).toBeNull());
    expect(props.composerRef.current?.focus).toHaveBeenCalledTimes(1);
  });

  it("keeps focus in the panel while other widgets stay pinned", async () => {
    const pinned = { ...report, turnId: "other-branch", pinned: true };
    servePins(pinned, { ...pinned, widgetId: "report-2", title: "Second report" });
    const props = surface();
    await render(props);
    const pins = await openPins();
    const unpin = pins.querySelector("button")!;
    unpin.focus();
    await act(async () => unpin.click());
    await settle(() => expect(pins.querySelectorAll("section")).toHaveLength(1));
    expect(document.activeElement).toBe(pins.querySelector("summary"));
    expect(props.composerRef.current?.focus).not.toHaveBeenCalled();
  });

  it("leaves focus alone when the panel goes while the operator is elsewhere", async () => {
    servePins({ ...report, pinned: true });
    const props = surface();
    await render(props);
    await openPins();
    const card = [...container.querySelectorAll("section.canvas-card")].find((section) => !section.closest("details"))!;
    const unpin = card.querySelector("button")!;
    unpin.focus();
    await act(async () => unpin.click());
    await settle(() => expect(container.querySelector("details.canvas-pins")).toBeNull());
    expect(document.activeElement).toBe(unpin);
    expect(props.composerRef.current?.focus).not.toHaveBeenCalled();
  });

  it("puts a widget's prompt in the empty composer and focuses it, without sending", async () => {
    serve(html);
    const props = surface();
    await render(props);
    const offer = await findButton("Offer prompt");
    await act(async () => offer.click());
    expect(props.onDraftChange).toHaveBeenCalledWith("Widget prompt");
    expect(props.composerRef.current?.focus).toHaveBeenCalled();
    expect(offer.dataset.accepted).toBe("true");
  });

  it.each([
    ["the composer already has a draft", { draft: "Mine" }],
    ["the conversation is read only", { historicalReadOnly: true }],
    ["a message is being sent", { sending: true }],
  ])("refuses a widget's prompt when %s", async (_reason, overrides) => {
    serve(html);
    const props = surface(overrides);
    await render(props);
    const offer = await findButton("Offer prompt");
    await act(async () => offer.click());
    expect(props.onDraftChange).not.toHaveBeenCalled();
    expect(offer.dataset.accepted).toBe("false");
  });
});
