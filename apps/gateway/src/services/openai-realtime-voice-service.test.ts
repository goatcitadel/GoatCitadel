import { LIVE_VOICE_CONSULT_TOOL_NAME } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { OpenAIRealtimeVoiceService } from "./openai-realtime-voice-service.js";

function sessionSentFor(surface: "chat" | "google-meet") {
  const bodies: Record<string, unknown>[] = [];
  const service = new OpenAIRealtimeVoiceService({
    fetcher: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ value: "ek_test", expires_at: 1_900_000_000 }), { status: 200 });
    },
  });
  return service
    .createClientSecret({ apiKey: "sk-test", safetyIdentifier: "operator", surface })
    .then(() => bodies[0]?.session as Record<string, unknown>);
}

describe("OpenAIRealtimeVoiceService consult tool", () => {
  it("gives a Chat live voice session the one tool that asks GoatCitadel", async () => {
    const session = await sessionSentFor("chat");
    const tools = session.tools as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      type: "function",
      name: LIVE_VOICE_CONSULT_TOOL_NAME,
      parameters: { type: "object", required: ["request"] },
    });
    expect(session.tool_choice).toBe("auto");
    expect(String(session.instructions)).toContain(LIVE_VOICE_CONSULT_TOOL_NAME);
  });

  it("leaves a Google Meet voice session without tools", async () => {
    const session = await sessionSentFor("google-meet");
    expect(session.tools).toBeUndefined();
    expect(session.tool_choice).toBeUndefined();
  });
});
