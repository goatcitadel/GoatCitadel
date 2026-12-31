import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import {
  notifyGatewayAccessChanged,
  setGatewayCallerScope,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { useChatNoticesAndPresetRefresh } from "./useChatNoticesAndPresetRefresh";

vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchAgents: () => fetchAgents(),
}));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fetchAgents = vi.fn(async () => ({ items: [] as unknown[] }));
let root: ReactTestRenderer | undefined;
let notices: ReturnType<typeof useChatNoticesAndPresetRefresh>;
const coordination = { pushLocalNoticeRef: { current: vi.fn() } };
const presetCatalog = { setActiveAgents: vi.fn(), setPresetProfiles: vi.fn() };

function Harness({ sessionId, workspaceId }: { sessionId: string | null; workspaceId: string }) {
  notices = useChatNoticesAndPresetRefresh({ workspaceId, sessionId, coordination, presetCatalog });
  return null;
}

async function select(sessionId: string | null, workspaceId = "workspace") {
  await act(async () => {
    const view = <Harness sessionId={sessionId} workspaceId={workspaceId} />;
    if (root) root.update(view);
    else root = create(view);
  });
  // The approval controller clears ordinary notices after each selection change.
  act(() => notices.setLocalNotices([]));
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  setGatewayCallerScope("");
});

it("keeps only unconfirmed words on return and routes late recovery to the originating Chat", async () => {
  await select("one");
  const retain = notices.retainUnconfirmed;
  act(() => {
    notices.pushLocalNotice("unrelated");
    retain("spoken question");
  });
  await select("two");
  act(() => {
    retain("late message");
    retain("late message");
  });
  expect(notices.localNotices).toEqual([]);
  await select("one");
  expect(notices.localNotices).toMatchObject([
    { tone: "warning", content: expect.stringContaining("late message") },
    { tone: "warning", content: expect.stringContaining("spoken question") },
  ]);
});

it.each(["workspace", "caller", "access", "new conversation"])(
  "drops stale recovery across a %s change",
  async (change) => {
    const session = change === "new conversation" ? null : "one";
    await select(session);
    const retain = notices.retainUnconfirmed;
    act(() => retain("private draft"));
    expect(notices.localNotices).toHaveLength(1);
    if (change === "workspace") await select(session, "second workspace");
    if (change === "caller")
      act(() => {
        setGatewayCallerScope("different operator");
        setGatewayCallerScope("");
      });
    if (change === "access") act(() => notifyGatewayAccessChanged(false));
    if (change === "new conversation") await select("two");
    await select(session);
    act(() => retain("late private draft"));
    expect(notices.localNotices).toEqual([]);
  },
);

it("reads the profiles again on request, and keeps the last ones when that read fails", async () => {
  await select("one");
  presetCatalog.setActiveAgents.mockClear();
  fetchAgents.mockResolvedValueOnce({ items: [{ agentId: "qa", updatedAt: "two" }] });
  await act(async () => notices.readAgentProfiles());
  expect(presetCatalog.setActiveAgents).toHaveBeenCalledExactlyOnceWith([{ agentId: "qa", updatedAt: "two" }]);
  fetchAgents.mockRejectedValueOnce(new Error("offline"));
  await act(async () => notices.readAgentProfiles());
  expect(presetCatalog.setActiveAgents).toHaveBeenCalledTimes(1);
  expect(notices.localNotices[0]).toMatchObject({ tone: "warning", content: expect.stringContaining("refreshed") });
});
