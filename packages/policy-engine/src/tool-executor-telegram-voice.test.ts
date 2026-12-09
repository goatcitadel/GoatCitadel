import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolPolicyConfig } from "@goatcitadel/contracts";
import type { AsyncStorage, Storage } from "@goatcitadel/storage";

vi.mock("./browser-tools.js", () => ({
  isBrowserToolName: () => false,
  executeBrowserTool: vi.fn(),
}));

import { executeTool } from "./tool-executor.js";

const config: ToolPolicyConfig = {
  profiles: { danger: ["*"] },
  tools: { profile: "danger", approvalMode: "bypass", allow: [], deny: [] },
  agents: {},
  sandbox: {
    writeJailRoots: [process.cwd()],
    readOnlyRoots: [process.cwd()],
    networkAllowlist: ["api.telegram.org"],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
};

function telegramStorage(): Storage & AsyncStorage {
  return {
    integrationConnections: {
      get: vi.fn(() => ({
        connectionId: "tg",
        key: "telegram",
        config: { botToken: "tg-token", defaultChatId: "-1" },
      })),
    },
    commsDeliveries: {
      createQueued: vi.fn(() => ({ deliveryId: "d-1", status: "queued", createdAt: "x", updatedAt: "x" })),
      markSent: vi.fn(),
      markFailed: vi.fn(),
    },
  } as unknown as Storage & AsyncStorage;
}

async function sendWith(attachment: Record<string, unknown>) {
  const calls: Array<{ method: string; form: FormData }> = [];
  globalThis.fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const method = String(input).split("/").pop() ?? "";
    calls.push({ method, form: init?.body as FormData });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const result = await executeTool(
    {
      toolName: "telegram.send",
      args: { connectionId: "tg", message: "Dinner is at seven.", attachments: [attachment] },
      agentId: "agent",
      sessionId: "session",
    },
    config,
    telegramStorage(),
  );
  return { result, calls };
}

describe("Telegram voice replies", () => {
  const priorFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = priorFetch;
  });

  it("sends an ogg reply as a Telegram voice note", async () => {
    const { result, calls } = await sendWith({
      title: "voice-reply.ogg",
      mimeType: "audio/ogg",
      dataBase64: Buffer.from("OggS opus page OpusHead").toString("base64"),
    });
    expect(result).toMatchObject({ status: "sent" });
    const voice = calls.find((call) => call.method === "sendVoice");
    expect(voice).toBeDefined();
    expect(voice!.form.get("voice")).toBeInstanceOf(Blob);
    expect(calls.some((call) => call.method === "sendDocument")).toBe(false);
  });

  it("sends Ogg audio that is not Opus as a file", async () => {
    const { calls } = await sendWith({
      title: "song.ogg",
      mimeType: "audio/ogg",
      dataBase64: Buffer.from("OggS vorbis page vorbis").toString("base64"),
    });
    expect(calls.some((call) => call.method === "sendDocument")).toBe(true);
    expect(calls.some((call) => call.method === "sendVoice")).toBe(false);
  });

  it("still sends other audio as a file", async () => {
    const { calls } = await sendWith({
      title: "song.mp3",
      mimeType: "audio/mpeg",
      dataBase64: Buffer.from("ID3").toString("base64"),
    });
    expect(calls.some((call) => call.method === "sendDocument")).toBe(true);
    expect(calls.some((call) => call.method === "sendVoice")).toBe(false);
  });
});
