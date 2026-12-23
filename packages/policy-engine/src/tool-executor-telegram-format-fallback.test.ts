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

const FORMAT_REFUSAL = {
  status: 400,
  description: "Bad Request: can't parse entities: Can't find end of the entity starting at byte offset 12",
};

function telegramStorage(): Storage & AsyncStorage {
  return {
    integrationConnections: {
      get: vi.fn(() => ({
        connectionId: "tg",
        key: "telegram",
        config: { botToken: "tg-token", defaultChatId: "-1", parseMode: "Markdown" },
      })),
    },
    commsDeliveries: {
      createQueued: vi.fn(() => ({ deliveryId: "d-1", status: "queued", createdAt: "x", updatedAt: "x" })),
      markSent: vi.fn(),
      markFailed: vi.fn(),
    },
  } as unknown as Storage & AsyncStorage;
}

function readBody(body: unknown): Record<string, unknown> {
  if (body instanceof FormData) return Object.fromEntries(body.entries());
  return JSON.parse(String(body)) as Record<string, unknown>;
}

/** Telegram that refuses with each queued refusal in turn, then accepts. */
async function sendThroughTelegram(
  refusals: Array<{ status: number; description: string }>,
  args: Record<string, unknown> = {},
) {
  const bodies: Array<Record<string, unknown>> = [];
  const remaining = [...refusals];
  globalThis.fetch = vi.fn(async (_input: string | URL, init?: RequestInit) => {
    bodies.push(readBody(init?.body));
    const refusal = remaining.shift();
    return refusal
      ? new Response(JSON.stringify({ ok: false, description: refusal.description }), { status: refusal.status })
      : new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const result = await executeTool(
    {
      toolName: "telegram.send",
      args: { connectionId: "tg", message: "Set snake_case in the file", ...args },
      agentId: "agent",
      sessionId: "session",
    },
    config,
    telegramStorage(),
  );
  return { result, bodies };
}

describe("Telegram formatting fallback", () => {
  const priorFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = priorFetch;
  });

  it("resends the same message as plain text when Telegram cannot read its formatting", async () => {
    const { result, bodies } = await sendThroughTelegram([FORMAT_REFUSAL], { replyToMessageId: 42 });
    expect(result).toMatchObject({ status: "sent" });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ parse_mode: "Markdown" });
    expect(bodies[1]).not.toHaveProperty("parse_mode");
    expect(bodies[1]).toMatchObject({
      text: "Set snake_case in the file",
      reply_parameters: { message_id: 42 },
    });
  });

  it("resends an uploaded file with a plain caption when Telegram cannot read the caption's formatting", async () => {
    const { result, bodies } = await sendThroughTelegram([FORMAT_REFUSAL], {
      attachments: [
        { title: "notes.txt", mimeType: "text/plain", dataBase64: Buffer.from("notes").toString("base64") },
      ],
    });
    expect(result).toMatchObject({ status: "sent" });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ parse_mode: "Markdown" });
    expect(bodies[1]).not.toHaveProperty("parse_mode");
    expect(bodies[1]).toMatchObject({ caption: "Set snake_case in the file" });
    expect(bodies[1]?.document).toBeInstanceOf(Blob);
  });

  it("gives up after one plain-text attempt", async () => {
    const { result, bodies } = await sendThroughTelegram([FORMAT_REFUSAL, FORMAT_REFUSAL]);
    expect(result).toMatchObject({ status: "failed" });
    expect(JSON.stringify(result)).toContain("can't parse entities");
    expect(bodies).toHaveLength(2);
  });

  it("does not resend after a refusal that is not about formatting", async () => {
    const { result, bodies } = await sendThroughTelegram([{ status: 400, description: "Bad Request: chat not found" }]);
    expect(result).toMatchObject({ status: "failed" });
    expect(JSON.stringify(result)).toContain("chat not found");
    expect(bodies).toHaveLength(1);
  });

  it("does not resend after a server error, because the message may have been delivered", async () => {
    const { result, bodies } = await sendThroughTelegram([{ ...FORMAT_REFUSAL, status: 502 }]);
    expect(result).not.toMatchObject({ status: "sent" });
    expect(bodies).toHaveLength(1);
  });
});
