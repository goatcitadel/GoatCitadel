// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginChatSessionCreation,
  chatSessionCreationKey,
  resetChatSessionCreationForTests,
  type ChatSessionCreation,
} from "@goatcitadel/mission-control-shared/state/chat-session-creation";
import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { useFirstConversationStarter } from "./use-first-conversation-starter";

vi.mock("@goatcitadel/mission-control-shared/api/client-core", () => ({ getGatewayApiBaseUrl: () => "gateway" }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "workspace", activeCitadelId: "home" }),
}));

const key = chatSessionCreationKey("gateway", "workspace");
let root: ReturnType<typeof createRoot>;
let composer: HTMLTextAreaElement;
let start: ReturnType<typeof useFirstConversationStarter>;
let attempt: ChatSessionCreation;
const onDraftChange = vi.fn();
const onSend = vi.fn();
function Harness({ input }: { input: MissionThreadedRenderSurfaceInput }) {
  start = useFirstConversationStarter(input);
  return null;
}
function render(sessionId?: string, overrides = {}, error: string | null = null) {
  const input = {
    sessionRail: {
      selectedSessionId: sessionId,
      onCreateSession: () => {
        beginChatSessionCreation(key, attempt);
      },
    },
    hostStatus: { error },
    activeSessionSurfaceProps: sessionId
      ? {
          workspaceId: "workspace",
          selectedSessionId: sessionId,
          thread: { sessionId, turns: [] },
          draftHydrated: true,
          draft: "",
          pendingAttachments: [],
          composerRef: { current: composer },
          onDraftChange,
          onSend,
          ...overrides,
        }
      : null,
  } as unknown as MissionThreadedRenderSurfaceInput;
  act(() => root.render(<Harness input={input} />));
}
beforeEach(() => {
  vi.clearAllMocks();
  root = createRoot(document.createElement("div"));
  composer = document.createElement("textarea");
  document.body.append(composer);
  attempt = { mode: "chat", state: "pending", message: "Creating" };
  render();
});
afterEach(() => {
  act(() => root.unmount());
  composer.remove();
  resetChatSessionCreationForTests();
});

describe("first conversation starter", () => {
  it("waits for the confirmed conversation and hydrated composer, then inserts the editable prompt once", () => {
    start("Plan my week");
    render();
    Object.assign(attempt, { state: "confirmed", sessionId: "created" });
    render("created", { draftHydrated: false });
    render("created", { loading: true });
    expect(onDraftChange).not.toHaveBeenCalled();
    render("created");
    render("created");
    expect(onDraftChange).toHaveBeenCalledExactlyOnceWith("Plan my week");
    expect(document.activeElement).toBe(composer);
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([
    { draft: "already typed" },
    { draft: " " },
    { sending: true },
    { historicalReadOnly: true },
    { pendingAttachments: [{}] },
    { workspaceId: "other" },
    { thread: { sessionId: "created", turns: [{}] } },
  ])("leaves an occupied or ineligible composer alone (%o)", (state) => {
    start("Draft a reply");
    Object.assign(attempt, { state: "confirmed", sessionId: "created" });
    render("created", state);
    render("created");
    expect(onDraftChange).not.toHaveBeenCalled();
  });

  it("discards the prompt when someone changes conversations", () => {
    start("Draft a reply");
    render("other");
    Object.assign(attempt, { state: "confirmed", sessionId: "created" });
    render("created");
    expect(onDraftChange).not.toHaveBeenCalled();
  });

  it("does not adopt another pending creation", () => {
    beginChatSessionCreation(key, attempt);
    start("Draft a reply");
    Object.assign(attempt, { state: "confirmed", sessionId: "other" });
    render("other");
    expect(onDraftChange).not.toHaveBeenCalled();
  });

  it("drops a starter after a failed load even if the same session later opens", () => {
    start("Draft a reply");
    Object.assign(attempt, { state: "confirmed", sessionId: "created" });
    render("created", {}, "Unavailable");
    render("created");
    expect(onDraftChange).not.toHaveBeenCalled();
  });
});
