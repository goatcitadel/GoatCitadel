import { describe, expect, it, vi } from "vitest";
import type { VoiceTalkSessionRecord } from "@goatcitadel/contracts";
import { MediaVoiceService, VoiceTalkStopRefusedError } from "./media-voice-service.js";

interface Row {
  state: string;
  payload_json: string;
}

/** A voice_sessions table that honours the `AND state = 'running'` guard the way SQL does. */
function createHarness(record: VoiceTalkSessionRecord | undefined, activeSessionId?: string) {
  const rows = new Map<string, Row>();
  if (record) rows.set(record.talkSessionId, { state: record.state, payload_json: JSON.stringify(record) });
  const hooks = { afterRead: () => {} };
  const publishRealtime = vi.fn();
  const systemSettings = {
    get: vi.fn(async () => (activeSessionId ? { value: { activeSessionId, state: "running" } } : undefined)),
    set: vi.fn(),
  };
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
          if (sql.includes("payload_json = @expectedPayloadJson") && row.payload_json !== params.expectedPayloadJson) {
            return { changes: 0 };
          }
          const state = sql.includes("SET state = 'stopped'") ? "stopped" : row.state;
          rows.set(id, { state, payload_json: String(params.payloadJson) });
          return { changes: 1 };
        }),
      })),
    },
    storage: { systemSettings, chatAttachments: { get: vi.fn() } },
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
  const heartbeatConcurrently = (id: string, loopUpdatedAt: string) => {
    const row = rows.get(id)!;
    const payload = JSON.parse(row.payload_json) as VoiceTalkSessionRecord;
    rows.set(id, { ...row, payload_json: JSON.stringify({ ...payload, loopState: "listening", loopUpdatedAt }) });
  };
  return { service, publishRealtime, stored, hooks, stopConcurrently, heartbeatConcurrently, systemSettings };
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

describe("MediaVoiceService stopping talk", () => {
  it("clears the active talk status when it names the stopped session", async () => {
    const { service, systemSettings } = createHarness(running, "talk-1");
    await service.stopTalkSession("talk-1");
    expect(systemSettings.set).toHaveBeenCalledWith(
      "voice_talk_status_v1",
      expect.objectContaining({ activeSessionId: undefined, state: "stopped" }),
    );
  });

  it("leaves a newer session's active status alone", async () => {
    const { service, systemSettings, stored } = createHarness(running, "talk-2");
    await service.stopTalkSession("talk-1");
    expect(stored("talk-1")?.state).toBe("stopped");
    expect(systemSettings.set).not.toHaveBeenCalled();
  });

  it("treats a repeated stop as done", async () => {
    const { service, systemSettings, publishRealtime } = createHarness(
      { ...running, state: "stopped", stoppedAt: "2026-12-08T10:05:00.000Z" },
      "talk-2",
    );
    await expect(service.stopTalkSession("talk-1")).resolves.toMatchObject({ state: "stopped" });
    expect(systemSettings.set).not.toHaveBeenCalled();
    expect(publishRealtime).not.toHaveBeenCalled();
  });

  it("finishes clearing the active status when a stop is retried after the status write failed", async () => {
    const { service, systemSettings, publishRealtime } = createHarness(
      { ...running, state: "stopped", stoppedAt: "2026-12-08T10:05:00.000Z" },
      "talk-1",
    );
    await expect(service.stopTalkSession("talk-1")).resolves.toMatchObject({ state: "stopped" });
    expect(systemSettings.set).toHaveBeenCalledWith(
      "voice_talk_status_v1",
      expect.objectContaining({ activeSessionId: undefined, state: "stopped" }),
    );
    expect(publishRealtime).not.toHaveBeenCalled();
  });
});

describe("MediaVoiceService stopping talk only if it is still quiet", () => {
  const heard = { ...running, loopState: "listening" as const, loopUpdatedAt: "2026-12-08T10:01:00.000Z" };

  it("stops the session when its heartbeat is the one the caller saw", async () => {
    const { service, stored, publishRealtime } = createHarness(heard, "talk-1");
    await expect(
      service.stopTalkSession("talk-1", { ifLoopUpdatedAt: "2026-12-08T10:01:00.000Z" }),
    ).resolves.toMatchObject({ state: "stopped" });
    expect(stored("talk-1")?.state).toBe("stopped");
    expect(publishRealtime).toHaveBeenCalledWith(
      "system",
      "voice",
      expect.objectContaining({ type: "voice_talk_stopped" }),
    );
  });

  it("refuses to stop a session whose page has checked in since the caller looked", async () => {
    const { service, stored, systemSettings, publishRealtime } = createHarness(
      { ...heard, loopUpdatedAt: "2026-12-08T10:02:30.000Z" },
      "talk-1",
    );
    const stop = service.stopTalkSession("talk-1", { ifLoopUpdatedAt: "2026-12-08T10:01:00.000Z" });
    await expect(stop).rejects.toBeInstanceOf(VoiceTalkStopRefusedError);
    expect(stored("talk-1")?.state).toBe("running");
    expect(systemSettings.set).not.toHaveBeenCalled();
    expect(publishRealtime).not.toHaveBeenCalled();
  });

  it("refuses when the caller saw no heartbeat but the page has since recorded one", async () => {
    const { service, stored } = createHarness(heard, "talk-1");
    await expect(service.stopTalkSession("talk-1", { ifLoopUpdatedAt: null })).rejects.toBeInstanceOf(
      VoiceTalkStopRefusedError,
    );
    expect(stored("talk-1")?.state).toBe("running");
  });

  it("stops a session that never recorded a heartbeat when the caller saw none", async () => {
    const { service, stored } = createHarness(running, "talk-1");
    await expect(service.stopTalkSession("talk-1", { ifLoopUpdatedAt: null })).resolves.toMatchObject({
      state: "stopped",
    });
    expect(stored("talk-1")?.state).toBe("stopped");
  });

  it("refuses when the page checks in between the read and the stop write", async () => {
    const { service, stored, hooks, heartbeatConcurrently, systemSettings, publishRealtime } = createHarness(
      heard,
      "talk-1",
    );
    hooks.afterRead = () => heartbeatConcurrently("talk-1", "2026-12-08T10:02:30.000Z");
    await expect(
      service.stopTalkSession("talk-1", { ifLoopUpdatedAt: "2026-12-08T10:01:00.000Z" }),
    ).rejects.toBeInstanceOf(VoiceTalkStopRefusedError);
    expect(stored("talk-1")).toMatchObject({ state: "running", loopUpdatedAt: "2026-12-08T10:02:30.000Z" });
    expect(systemSettings.set).not.toHaveBeenCalled();
    expect(publishRealtime).not.toHaveBeenCalled();
  });

  it("treats a conditional stop of an already-stopped session as done", async () => {
    const { service } = createHarness({ ...heard, state: "stopped", stoppedAt: "2026-12-08T10:05:00.000Z" });
    await expect(
      service.stopTalkSession("talk-1", { ifLoopUpdatedAt: "2026-12-08T09:00:00.000Z" }),
    ).resolves.toMatchObject({ state: "stopped" });
  });

  it("keeps the operator's own stop unconditional", async () => {
    const { service, stored } = createHarness({ ...heard, loopUpdatedAt: "2026-12-08T10:02:30.000Z" }, "talk-1");
    await expect(service.stopTalkSession("talk-1")).resolves.toMatchObject({ state: "stopped" });
    expect(stored("talk-1")?.state).toBe("stopped");
  });
});
