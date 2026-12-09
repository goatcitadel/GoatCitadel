import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaVoiceService } from "./media-voice-service.js";

/** Settings whose reads and writes each take a turn of the event loop, the way a real store does. */
function createSlowSettings() {
  const values = new Map<string, unknown>();
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    values,
    get: vi.fn(async (key: string) => {
      await tick();
      return values.has(key) ? { value: values.get(key) } : undefined;
    }),
    set: vi.fn(async (key: string, value: unknown) => {
      await tick();
      values.set(key, value);
    }),
  };
}

function createService() {
  const rows = new Map<string, { state: string; payload_json: string }>();
  const systemSettings = createSlowSettings();
  const service = new MediaVoiceService({
    gatewaySql: {
      prepare: vi.fn(() => ({
        get: vi.fn((id: string) => rows.get(id)),
        all: vi.fn(() => [...rows.values()]),
        run: vi.fn((params: Record<string, unknown>) => {
          const id = String(params.talkSessionId);
          const payload = JSON.parse(String(params.payloadJson)) as { state: string };
          rows.set(id, { state: payload.state, payload_json: String(params.payloadJson) });
          return { changes: 1 };
        }),
      })),
    },
    storage: { systemSettings, chatAttachments: { get: vi.fn() } },
    backgroundTasks: new Set(),
    isClosing: () => false,
    publishRealtime: vi.fn(),
    recordDevDiagnostic: vi.fn(),
    readChatAttachmentContent: vi.fn(),
    getChatAttachment: vi.fn(),
  } as never);
  const activeTalk = () =>
    (systemSettings.values.get("voice_talk_status_v1") as { activeSessionId?: string } | undefined)?.activeSessionId;
  return { service, activeTalk };
}

describe("MediaVoiceService talk session claims", () => {
  const saved = {
    bin: process.env.GOATCITADEL_WHISPER_CPP_BIN,
    model: process.env.GOATCITADEL_WHISPER_CPP_MODEL_PATH,
  };
  let tempDir = "";

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-talk-claim-"));
    const bin = path.join(tempDir, "whisper.exe");
    const model = path.join(tempDir, "model.bin");
    await fs.writeFile(bin, "bin", "utf8");
    await fs.writeFile(model, "model", "utf8");
    process.env.GOATCITADEL_WHISPER_CPP_BIN = bin;
    process.env.GOATCITADEL_WHISPER_CPP_MODEL_PATH = model;
  });

  afterEach(async () => {
    for (const [name, value] of [
      ["GOATCITADEL_WHISPER_CPP_BIN", saved.bin],
      ["GOATCITADEL_WHISPER_CPP_MODEL_PATH", saved.model],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("starts only one of two talk sessions requested at the same moment", async () => {
    const { service, activeTalk } = createService();
    const results = await Promise.allSettled([service.startTalkSession(), service.startTalkSession()]);
    const started = results.filter((result) => result.status === "fulfilled");
    expect(started).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(activeTalk()).toBe((started[0] as PromiseFulfilledResult<{ talkSessionId: string }>).value.talkSessionId);
  });

  it("keeps a newer session active when an older stop overlaps its start", async () => {
    const { service, activeTalk } = createService();
    const first = await service.startTalkSession();
    const [, second] = await Promise.all([service.stopTalkSession(first.talkSessionId), service.startTalkSession()]);
    expect(activeTalk()).toBe(second.talkSessionId);
  });
});
