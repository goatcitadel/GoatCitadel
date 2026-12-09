import { describe, expect, it, vi } from "vitest";
import type { VoiceTalkSessionRecord } from "@goatcitadel/contracts";
import { MediaVoiceService } from "./media-voice-service.js";

function createHarness(record: VoiceTalkSessionRecord | undefined) {
  const rows = new Map<string, { payload_json: string }>();
  if (record) rows.set(record.talkSessionId, { payload_json: JSON.stringify(record) });
  const publishRealtime = vi.fn();
  const service = new MediaVoiceService({
    gatewaySql: {
      prepare: vi.fn(() => ({
        get: vi.fn((id: string) => rows.get(id)),
        all: vi.fn(() => [...rows.values()]),
        run: vi.fn((params: Record<string, unknown>) => {
          rows.set(String(params.talkSessionId), { payload_json: String(params.payloadJson) });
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
  return { service, publishRealtime, stored };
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

  it("refuses an unknown talk session", async () => {
    const { service } = createHarness(undefined);
    await expect(service.updateTalkSessionLoopState("missing", "listening")).rejects.toThrow(/Unknown talk session/);
  });
});
