import { describe, expect, it, vi } from "vitest";
import type { VoiceTalkSessionRecord } from "@goatcitadel/contracts";
import { MediaVoiceService } from "./media-voice-service.js";

interface Row {
  state: string;
  payload_json: string;
}

/** A voice_sessions table that honours the `AND state = 'running'` guard the way SQL does. */
function createHarness(record: VoiceTalkSessionRecord | undefined) {
  const rows = new Map<string, Row>();
  if (record) rows.set(record.talkSessionId, { state: record.state, payload_json: JSON.stringify(record) });
  const hooks = { afterRead: () => {} };
  const publishRealtime = vi.fn();
  const service = new MediaVoiceService({
    gatewaySql: {
      prepare: vi.fn((sql: string) => ({
        get: vi.fn((id: string) => {
          const row = rows.get(id);
          hooks.afterRead();
          return row;
        }),
        all: vi.fn(() => [...rows.values()]),
        run: vi.fn((params: Record<string, unknown>) => {
          const id = String(params.talkSessionId);
          const row = rows.get(id);
          if (!row || (sql.includes("state = 'running'") && row.state !== "running")) return { changes: 0 };
          rows.set(id, { ...row, payload_json: String(params.payloadJson) });
          return { changes: 1 };
        }),
      })),
    },
    storage: { systemSettings: { get: vi.fn(), set: vi.fn() }, chatAttachments: { get: vi.fn() } },
    backgroundTasks: new Set(),
    isClosing: () => false,
    publishRealtime,
    recordDevDiagnostic: vi.fn(),
    readChatAttachmentContent: vi.fn(),
    getChatAttachment: vi.fn(),
  } as never);
  const stored = (id: string) => JSON.parse(rows.get(id)?.payload_json ?? "null") as VoiceTalkSessionRecord | null;
  const stopConcurrently = (id: string) => {
    const row = rows.get(id)!;
    const payload = JSON.parse(row.payload_json) as VoiceTalkSessionRecord;
    rows.set(id, {
      state: "stopped",
      payload_json: JSON.stringify({ ...payload, state: "stopped", stoppedAt: "now" }),
    });
  };
  return { service, publishRealtime, stored, hooks, stopConcurrently };
}

const running: VoiceTalkSessionRecord = {
  talkSessionId: "talk-1",
  mode: "push_to_talk",
  state: "running",
  createdAt: "2026-12-08T10:00:00.000Z",
  startedAt: "2026-12-08T10:00:00.000Z",
};

describe("MediaVoiceService talk loop state", () => {
  it("records what the talk loop is doing on the talk session row", async () => {
    const { service, publishRealtime, stored } = createHarness(running);

    await expect(service.updateTalkSessionLoopState("talk-1", "listening")).resolves.toMatchObject({
      state: "running",
      loopState: "listening",
    });
    expect(stored("talk-1")?.loopState).toBe("listening");
    expect(stored("talk-1")?.lastTranscriptAt).toBeUndefined();
    expect(publishRealtime).toHaveBeenCalledWith(
      "system",
      "voice",
      expect.objectContaining({ type: "voice_talk_state", talkSessionId: "talk-1", loopState: "listening" }),
    );
  });

  it("stamps the transcript time when the words are sent to Chat", async () => {
    const { service, stored } = createHarness(running);
    await service.updateTalkSessionLoopState("talk-1", "thinking");
    expect(stored("talk-1")?.lastTranscriptAt).toEqual(expect.any(String));
  });

  it("refuses to change a stopped talk session", async () => {
    const { service } = createHarness({ ...running, state: "stopped", stoppedAt: "2026-12-08T10:05:00.000Z" });
    await expect(service.updateTalkSessionLoopState("talk-1", "listening")).rejects.toThrow(/stopped/);
  });

  it("does not bring back a session stopped while the state was being written", async () => {
    const { service, stored, hooks, stopConcurrently, publishRealtime } = createHarness(running);
    hooks.afterRead = () => stopConcurrently("talk-1");

    await expect(service.updateTalkSessionLoopState("talk-1", "speaking")).rejects.toThrow(/stopped/);
    expect(stored("talk-1")).toMatchObject({ state: "stopped", stoppedAt: "now" });
    expect(stored("talk-1")?.loopState).toBeUndefined();
    expect(publishRealtime).not.toHaveBeenCalled();
  });

  it("refuses an unknown talk session", async () => {
    const { service } = createHarness(undefined);
    await expect(service.updateTalkSessionLoopState("missing", "listening")).rejects.toThrow(/Unknown talk session/);
  });
});
