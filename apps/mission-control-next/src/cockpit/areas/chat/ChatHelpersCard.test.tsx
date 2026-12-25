// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatHelper, ChatThreadSystemNoticeRecord, ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { ChatSystemNotice } from "./ChatSystemNotice";
import { DeferredChatHelpers } from "./DeferredChatLeaves";
import "./ChatHelpersCard";

const api = vi.hoisted(() => ({ fetchChatHelpers: vi.fn(), stopChatHelper: vi.fn(), stopChatFanout: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/chat", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...api,
}));
vi.mock("../../ui/NativeOwnerLink", () => ({
  NativeOwnerLink: ({ scope: _scope, ...props }: { scope: unknown; href: string }) => <a {...props} />,
}));

const ID = "chat-fanout-abc";
const turn = (status = "started") =>
  ({
    turnId: "turn-1",
    toolRuns: [{ toolName: "agent.fanout", sessionId: "session-1", result: { status, fanoutInvocationId: ID } }],
  }) as unknown as ChatThreadTurnRecord;
const notice = (content: string) =>
  ({
    kind: "helpers_finished",
    noticeId: `helpers:turn-1:${ID}`,
    turnId: "turn-1",
    message: { content, timestamp: "2026-12-24T10:00:00.000Z" },
  }) as unknown as ChatThreadSystemNoticeRecord;
const helper = (index: number, patch: Partial<ChatHelper> = {}): ChatHelper => ({
  index,
  label: `Vendor ${"AB"[index]} pricing`,
  status: "working",
  startedAt: new Date(Date.now() - 185_000).toISOString(),
  runId: `run-${index}`,
  ...patch,
});
const group = (...helpers: ChatHelper[]) => ({ group: { invocationId: ID, helpers } });

let root: Root;
let container: HTMLDivElement;
const onRefreshThread = vi.fn<() => Promise<boolean>>();

beforeEach(() => {
  onRefreshThread.mockReset().mockResolvedValue(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function render(
  props: Partial<Parameters<typeof DeferredChatHelpers>[0]> = {},
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <DeferredChatHelpers turn={turn()} notices={[]} readOnly={false} {...{ onRefreshThread }} {...props} />
      </QueryClientProvider>,
    ),
  );
  await tick(50);
}
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === name,
  );

describe("helpers card", () => {
  it("shows what each helper is doing, with Open and Stop", async () => {
    api.fetchChatHelpers.mockResolvedValue(group(helper(0, { pagesRead: 4 }), helper(1, { status: "done" })));
    await render();
    expect(container.textContent).toContain("1 helper working");
    expect(container.textContent).toContain("Vendor A pricing · 3 min · read 4 pages");
    expect(container.textContent).toContain("Vendor B pricing · done");
    expect(container.querySelector('a[aria-label="Open Vendor B pricing"]')?.getAttribute("href")).toBe(
      "/work/runs/run-1",
    );
    expect(button("Stop Vendor A pricing")).toBeTruthy();
    expect(button("Stop Vendor B pricing")).toBeUndefined();
  });

  it("stops one helper, or all, and keeps the keyboard in the card", async () => {
    api.fetchChatHelpers.mockResolvedValue(group(helper(0), helper(1)));
    api.stopChatHelper.mockResolvedValue({ group: null });
    api.stopChatFanout.mockResolvedValue({});
    await render();
    await act(async () => button("Stop Vendor B pricing")!.click());
    expect(api.stopChatHelper).toHaveBeenCalledWith("session-1", ID, 1);
    expect(document.activeElement?.textContent).toBe("2 helpers working");
    await tick(50);
    await act(async () => button("Stop all")!.click());
    expect(api.stopChatFanout).toHaveBeenCalledWith("session-1", ID);
  });

  it("asks Chat to show a helper's approval and then its findings", async () => {
    api.fetchChatHelpers.mockResolvedValue(group(helper(0)));
    await render();
    expect(onRefreshThread).not.toHaveBeenCalled();
    api.fetchChatHelpers.mockResolvedValue(group(helper(0, { status: "needs_approval" })));
    await tick(3_100);
    expect(container.textContent).toContain("needs your approval");
    expect(onRefreshThread).toHaveBeenCalledTimes(1);
    api.fetchChatHelpers.mockResolvedValue({ group: null });
    await tick(3_100);
    expect(onRefreshThread).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("");
    const reads = api.fetchChatHelpers.mock.calls.length;
    await tick(20_000);
    expect(api.fetchChatHelpers).toHaveBeenCalledTimes(reads);
  });

  it("catches up once when the helpers had already ended before the first read", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    api.fetchChatHelpers.mockResolvedValue({ group: null });
    await render({}, client);
    expect(onRefreshThread).toHaveBeenCalledTimes(1);
    // Scrolling back to the reply mounts the card again, now with the answer already in the cache.
    await act(async () => root.unmount());
    root = createRoot(container);
    await render({}, client);
    expect(onRefreshThread).toHaveBeenCalledTimes(1);
  });

  it("catches up when the first answer comes from the cache", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["chat", "helpers", "session-1", ID], { group: null });
    api.fetchChatHelpers.mockResolvedValue({ group: null });
    await render({}, client);
    expect(onRefreshThread).toHaveBeenCalledTimes(1);
  });

  it("retries a failed catch-up and only caches a successful refresh", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ["chat", "helpers-caught-up", "session-1", ID];
    api.fetchChatHelpers.mockResolvedValue({ group: null });
    onRefreshThread.mockResolvedValueOnce(false);
    await render({}, client);
    expect(onRefreshThread).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(key)).toBeUndefined();
    await tick(3_100);
    expect(onRefreshThread).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(key)).toBe(true);
  });

  it("says findings are on their way while the chat is busy", async () => {
    api.fetchChatHelpers.mockResolvedValue(group(helper(0, { status: "done" }), helper(1, { status: "stopped" })));
    await render();
    expect(container.textContent).toContain("Helpers finished");
    expect(container.textContent).toContain("posted here once the chat is free");
    expect(button("Stop all")).toBeUndefined();
  });

  it("offers no Stop in a read-only chat, and says when a stop failed", async () => {
    api.fetchChatHelpers.mockResolvedValue(group(helper(0)));
    await render({ readOnly: true });
    expect(container.querySelector("button")).toBeNull();
    await render();
    api.stopChatFanout.mockRejectedValue(new Error("nope"));
    await act(async () => button("Stop all")!.click());
    await tick(50);
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
  });

  it("says when a stop is still being finished", async () => {
    api.fetchChatHelpers.mockResolvedValue(group(helper(0)));
    await render();
    api.stopChatFanout.mockRejectedValue(
      new ApiRequestError("conflict", { kind: "http", method: "POST", path: "/stop", status: 409 }),
    );
    await act(async () => button("Stop all")!.click());
    await tick(50);
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("GoatCitadel keeps trying.");
    expect(alert?.textContent).not.toContain("changed somewhere else");
  });

  it("says when it shows the last reading, until a check succeeds", async () => {
    api.fetchChatHelpers.mockResolvedValue(group(helper(0, { pagesRead: 4 })));
    await render();
    api.fetchChatHelpers.mockRejectedValue(new Error("offline"));
    await tick(3_100);
    expect(container.textContent).toContain("read 4 pages");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not check on the helpers.");
    expect(container.textContent).toContain("This is the last reading.");
    api.fetchChatHelpers.mockResolvedValue(group(helper(0, { pagesRead: 5 })));
    await tick(3_100);
    expect(container.textContent).toContain("read 5 pages");
    expect(container.textContent).not.toContain("last reading");
  });

  it.each([
    ["the findings are posted", { notices: [notice("x")] }],
    ["the reply waited for its helpers", { turn: turn("completed") }],
  ])("asks nothing once %s", async (_label, props) => {
    await render(props);
    expect(api.fetchChatHelpers).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });
});

it("heads the findings with the Gateway's own count", async () => {
  await act(async () =>
    root.render(<ChatSystemNotice notice={notice("**Helpers finished · 2 of 2**\n\nIt costs 4.")} />),
  );
  const section = container.querySelector('section[aria-label="Helpers finished · 2 of 2"]')!;
  expect(section.textContent!.match(/Helpers finished/gu)).toHaveLength(1);
  expect(section.textContent).toContain("It costs 4.");
});
