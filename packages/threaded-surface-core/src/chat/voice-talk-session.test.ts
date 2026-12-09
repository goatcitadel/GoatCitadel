import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchVoiceStatus: vi.fn(),
  fetchVoiceTalkSessions: vi.fn(),
  stopVoiceTalkSession: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({ fetchVoiceStatus: api.fetchVoiceStatus }));
vi.mock("@goatcitadel/mission-control-shared/api/voice", () => ({
  fetchVoiceTalkSessions: api.fetchVoiceTalkSessions,
  stopVoiceTalkSession: api.stopVoiceTalkSession,
}));

import { claimVoiceTalkSession, isVoiceTalkSessionStopped } from "./voice-talk-session";

const now = Date.parse("2026-12-08T12:00:00.000Z");
const ago = (ms: number) => new Date(now - ms).toISOString();

describe("claimVoiceTalkSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.stopVoiceTalkSession.mockResolvedValue({});
  });

  it("is free when no talk session is running", async () => {
    api.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: null } });
    await expect(claimVoiceTalkSession(now)).resolves.toBe("free");
    expect(api.stopVoiceTalkSession).not.toHaveBeenCalled();
  });

  it("leaves a session another page checked in on recently", async () => {
    api.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: "t1" } });
    api.fetchVoiceTalkSessions.mockResolvedValue([{ talkSessionId: "t1", loopUpdatedAt: ago(30_000) }]);
    await expect(claimVoiceTalkSession(now)).resolves.toBe("in_use");
    expect(api.stopVoiceTalkSession).not.toHaveBeenCalled();
  });

  it("ends a session that has gone quiet", async () => {
    api.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: "t1" } });
    api.fetchVoiceTalkSessions.mockResolvedValue([{ talkSessionId: "t1", loopUpdatedAt: ago(61_000) }]);
    await expect(claimVoiceTalkSession(now)).resolves.toBe("free");
    expect(api.stopVoiceTalkSession).toHaveBeenCalledWith("t1", { ifLoopUpdatedAt: ago(61_000) });
  });

  it("asks the Gateway to stop a quiet session that never recorded a state only if it still has none", async () => {
    api.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: "t1" } });
    api.fetchVoiceTalkSessions.mockResolvedValue([{ talkSessionId: "t1", startedAt: ago(120_000) }]);
    await expect(claimVoiceTalkSession(now)).resolves.toBe("free");
    expect(api.stopVoiceTalkSession).toHaveBeenCalledWith("t1", { ifLoopUpdatedAt: null });
  });

  it("leaves a quiet-looking session alone when its page checks in before the stop lands", async () => {
    api.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: "t1" } });
    api.fetchVoiceTalkSessions.mockResolvedValue([{ talkSessionId: "t1", loopUpdatedAt: ago(61_000) }]);
    api.stopVoiceTalkSession.mockRejectedValue(Object.assign(new Error("still heard from"), { status: 409 }));
    await expect(claimVoiceTalkSession(now)).resolves.toBe("in_use");
  });

  it("falls back to the start time for a session that never recorded a state", async () => {
    api.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: "t1" } });
    api.fetchVoiceTalkSessions.mockResolvedValue([{ talkSessionId: "t1", startedAt: ago(5_000) }]);
    await expect(claimVoiceTalkSession(now)).resolves.toBe("in_use");
  });

  it("does not stop a session when the history cannot be read", async () => {
    api.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: "t1" } });
    api.fetchVoiceTalkSessions.mockRejectedValue(new Error("offline"));
    await expect(claimVoiceTalkSession(now)).resolves.toBe("unknown");
    expect(api.stopVoiceTalkSession).not.toHaveBeenCalled();
  });

  it("does not stop a running session missing from the history", async () => {
    api.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: "t1" } });
    api.fetchVoiceTalkSessions.mockResolvedValue([{ talkSessionId: "t0", loopUpdatedAt: ago(600_000) }]);
    await expect(claimVoiceTalkSession(now)).resolves.toBe("unknown");
    expect(api.stopVoiceTalkSession).not.toHaveBeenCalled();
  });
});

describe("isVoiceTalkSessionStopped", () => {
  it("recognises the Gateway's conflict answer only", () => {
    expect(isVoiceTalkSessionStopped({ status: 409 })).toBe(true);
    expect(isVoiceTalkSessionStopped({ status: 500 })).toBe(false);
    expect(isVoiceTalkSessionStopped(new Error("network"))).toBe(false);
    expect(isVoiceTalkSessionStopped(null)).toBe(false);
  });
});
