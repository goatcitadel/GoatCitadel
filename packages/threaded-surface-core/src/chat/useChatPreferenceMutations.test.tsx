import { act, create } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatSessionPrefsRecord, ChatSessionRecord } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/client";
import { useChatPreferenceMutations } from "./useChatPreferenceMutations";

const api = vi.hoisted(() => ({ fetchChatSessionPrefs: vi.fn(), updateChatSessionPrefs: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", async (original) => ({
  ...(await original<object>()),
  ...api,
}));

const prefs = (revision: number) => ({ sessionId: "chat-1", revision, mode: "chat" }) as ChatSessionPrefsRecord;
const setUiError = vi.fn();
const setDraft = vi.fn();
let patch: ReturnType<typeof useChatPreferenceMutations>["handlePrefPatch"];
const input = {
  lastLocalPrefMutationAtRef: { current: 0 },
  prefMutationSequenceRef: { current: 0 },
  prefsRef: { current: prefs(4) as ChatSessionPrefsRecord | null },
  selectedSession: { sessionId: "chat-1" } as ChatSessionRecord,
  setPrefs: vi.fn(),
  preferenceConflictDraft: null,
  setPreferenceConflictDraft: setDraft,
  refreshChatSessionAggregate: vi.fn(async () => undefined),
  setUiError,
};
function Host() {
  patch = useChatPreferenceMutations(input).handlePrefPatch;
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  input.prefsRef.current = prefs(4);
  await act(async () => void create(<Host />));
});

const refusal = "This agent's model can't run.";
const refuse = () =>
  api.updateChatSessionPrefs.mockRejectedValue(
    new ApiRequestError(refusal, { kind: "http", method: "PATCH", path: "/prefs", status: 409 }),
  );

it("gives the Gateway's reason when it refuses a choice and nothing else changed", async () => {
  refuse();
  api.fetchChatSessionPrefs.mockResolvedValue(prefs(4));
  await patch({ agentId: "writer" });
  expect(setUiError).toHaveBeenCalledExactlyOnceWith(refusal);
  expect(setDraft).not.toHaveBeenCalled();
  expect(input.prefsRef.current).toEqual(prefs(4));
});

it("keeps the choice to try again when the chat really did change elsewhere", async () => {
  refuse();
  api.fetchChatSessionPrefs.mockResolvedValue(prefs(5));
  await patch({ agentId: "writer" });
  expect(setUiError).toHaveBeenCalledWith(expect.stringContaining("changed elsewhere"));
  expect(setDraft).toHaveBeenCalledWith({ sessionId: "chat-1", patch: { agentId: "writer" } });
});
