import { LIVE_VOICE_CONSULT_TOOL_NAME } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import {
  bindLiveVoiceConversation,
  consultSendRefusal,
  createLiveVoiceConsult,
  LIVE_VOICE_CONSULT_MAX_ANSWER_CHARS,
  LIVE_VOICE_CONSULT_MAX_REQUEST_CHARS,
} from "./live-voice-consult";
import { createVoiceTalkTurnWatcher } from "./voice-talk-turns";
import type { VoiceTalkTurnOutcome } from "./voice-talk-loop";

function toolCall(request: unknown, callId = "call-1", name = LIVE_VOICE_CONSULT_TOOL_NAME) {
  return {
    type: "response.output_item.done",
    item: { type: "function_call", name, call_id: callId, arguments: JSON.stringify({ request }) },
  };
}

function harness(runTurn: (request: string, signal: AbortSignal) => Promise<VoiceTalkTurnOutcome>) {
  const sent: Array<Record<string, unknown>> = [];
  const consult = createLiveVoiceConsult({ sendEvent: (event) => sent.push(event), runTurn });
  const outputs = () =>
    sent
      .filter((event) => event.type === "conversation.item.create")
      .map((event) => event.item as Record<string, unknown>);
  return { consult, sent, outputs };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("live voice consult", () => {
  it("consult creates a governed chat turn", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    const typed: string[] = [];
    // The composer's own send path; Chat then shows the turn, which the watcher follows.
    const send = async (text: string) => {
      typed.push(text);
      watcher.observe({ turnId: "t1", status: "running", userText: text });
      watcher.observe({
        turnId: "t1",
        status: "completed",
        userText: text,
        replyText: "Your next meeting is at **3 pm**.",
      });
    };
    const { consult, sent, outputs } = harness((request, signal) => watcher.sendTurn(send, request, signal));

    expect(consult.handleEvent(toolCall("When is my next meeting?"))).toBe(true);
    await tick();

    expect(typed).toEqual(["When is my next meeting?"]);
    expect(outputs()).toEqual([
      {
        type: "function_call_output",
        call_id: "call-1",
        output: JSON.stringify({ answer: "Your next meeting is at 3 pm." }),
      },
    ]);
    expect(sent.at(-1)).toEqual({ type: "response.create" });
  });

  it("says an approval is waiting, then reads the answer once it is decided", async () => {
    let decide: (outcome: VoiceTalkTurnOutcome) => void = () => undefined;
    const resolved = new Promise<VoiceTalkTurnOutcome>((resolve) => (decide = resolve));
    const { consult, sent, outputs } = harness(async () => ({
      kind: "approval",
      notice: "This needs your approval in Chat.",
      resolved,
    }));

    consult.handleEvent(toolCall("Send the report to Sam"));
    await tick();
    expect(JSON.parse(String(outputs()[0]?.output))).toEqual({
      status: "waiting_for_approval",
      notice: "This needs your approval in Chat.",
    });

    // The voice finishes saying the approval is waiting before the decision arrives.
    consult.handleEvent({ type: "response.created" });
    consult.handleEvent({ type: "response.done" });
    const answer = 'Sent the report to Sam. """Quoted text."""';
    decide({ kind: "reply", text: answer });
    await tick();
    expect(outputs()[1]).toEqual({
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: JSON.stringify({ goatcitadel_consult_update: { status: "completed", answer } }),
        },
      ],
    });
    expect(outputs().some((item) => item.role === "system")).toBe(false);
    expect(sent.at(-1)).toEqual({ type: "response.create" });
  });

  it("reports a failed send instead of inventing an answer", async () => {
    const { consult, outputs } = harness(async () => {
      throw new Error("Chat didn't send what you said.");
    });
    consult.handleEvent(toolCall("Book a table"));
    await tick();
    expect(JSON.parse(String(outputs()[0]?.output))).toEqual({ error: "Chat didn't send what you said." });
  });

  it("refuses a second request while the first is still running", async () => {
    const { consult, outputs } = harness(() => new Promise<VoiceTalkTurnOutcome>(() => undefined));
    consult.handleEvent(toolCall("First thing", "call-1"));
    consult.handleEvent(toolCall("Second thing", "call-2"));
    await tick();
    expect(outputs()).toHaveLength(1);
    expect(outputs()[0]).toMatchObject({ call_id: "call-2" });
    expect(JSON.parse(String(outputs()[0]?.output)).error).toMatch(/still working/i);
  });

  it("rejects an empty or oversized request without sending a turn", async () => {
    const asked: string[] = [];
    const { consult, outputs } = harness(async (request) => {
      asked.push(request);
      return { kind: "reply", text: "" };
    });
    consult.handleEvent(toolCall("   ", "call-1"));
    consult.handleEvent(toolCall("x".repeat(LIVE_VOICE_CONSULT_MAX_REQUEST_CHARS + 1), "call-2"));
    await tick();
    expect(asked).toEqual([]);
    expect(outputs().map((item) => JSON.parse(String(item.output)).error)).toEqual([
      expect.stringMatching(/no request/i),
      expect.stringMatching(/too long/i),
    ]);
  });

  it("ignores other events and other tools", () => {
    const { consult, sent } = harness(async () => ({ kind: "reply", text: "x" }));
    expect(consult.handleEvent({ type: "response.output_audio.delta" })).toBe(false);
    expect(consult.handleEvent(toolCall("hi", "call-1", "some_other_tool"))).toBe(false);
    expect(sent).toEqual([]);
  });

  it("sends nothing after live voice stops", async () => {
    let finish: (outcome: VoiceTalkTurnOutcome) => void = () => undefined;
    let aborted = false;
    const { consult, sent } = harness(
      (_request, signal) =>
        new Promise<VoiceTalkTurnOutcome>((resolve) => {
          signal.addEventListener("abort", () => (aborted = true));
          finish = resolve;
        }),
    );
    consult.handleEvent(toolCall("Long job"));
    consult.stop();
    finish({ kind: "reply", text: "Too late." });
    await tick();
    expect(aborted).toBe(true);
    expect(sent).toEqual([]);
  });

  it("holds the request to speak until the voice's current response is done", async () => {
    const { consult, sent, outputs } = harness(() => new Promise<VoiceTalkTurnOutcome>(() => undefined));
    consult.handleEvent({ type: "response.created" });
    consult.handleEvent(toolCall("   "));
    await tick();
    expect(outputs()).toHaveLength(1);
    expect(sent.some((event) => event.type === "response.create")).toBe(false);

    consult.handleEvent({ type: "response.done" });
    expect(sent.at(-1)).toEqual({ type: "response.create" });
    expect(sent.filter((event) => event.type === "response.create")).toHaveLength(1);
  });

  it("cuts a very long answer short and points to Chat", async () => {
    const { consult, outputs } = harness(async () => ({
      kind: "reply",
      text: "word ".repeat(LIVE_VOICE_CONSULT_MAX_ANSWER_CHARS),
    }));
    consult.handleEvent(toolCall("Summarise everything"));
    await tick();
    const answer = JSON.parse(String(outputs()[0]?.output)).answer as string;
    expect(answer.length).toBeLessThanOrEqual(LIVE_VOICE_CONSULT_MAX_ANSWER_CHARS + 80);
    expect(answer).toMatch(/full answer is in Chat/);
  });
});

describe("live voice conversation binding", () => {
  it("refuses requests while another conversation is selected", () => {
    const conversation = bindLiveVoiceConversation("chat-a");
    expect(conversation.refusal("chat-a")).toBeNull();
    expect(conversation.refusal("chat-b")).toMatch(/another conversation/i);
    expect(conversation.refusal(null)).toMatch(/another conversation/i);
  });

  it("belongs to the conversation its first request created", () => {
    const conversation = bindLiveVoiceConversation(null);
    expect(conversation.refusal(null)).toBeNull();
    conversation.adopt("chat-new");
    conversation.adopt("chat-later");
    expect(conversation.refusal("chat-new")).toBeNull();
    expect(conversation.refusal("chat-later")).toMatch(/another conversation/i);
  });

  it("started in a new chat, refuses an existing chat selected before the first request", () => {
    const conversation = bindLiveVoiceConversation(null);
    expect(conversation.refusal("chat-b")).toMatch(/another conversation/i);
  });

  it("ignores an empty selection when adopting", () => {
    const conversation = bindLiveVoiceConversation(null);
    conversation.adopt(null);
    conversation.adopt("chat-new");
    expect(conversation.refusal("chat-new")).toBeNull();
  });
});

describe("live voice consult send checks", () => {
  it("sends when Chat is idle", () => {
    expect(consultSendRefusal("What's on today?", undefined)).toBeNull();
    expect(consultSendRefusal("What's on today?", "completed")).toBeNull();
    expect(consultSendRefusal("What's on today?", "failed")).toBeNull();
  });

  it("waits while Chat is still answering, so the request is not taken as steering", () => {
    for (const status of ["queued", "running", "waiting_for_approval", "waiting_for_user_input"] as const) {
      expect(consultSendRefusal("What's on today?", status)).toMatch(/still answering/i);
    }
  });

  it("never sends a slash command", () => {
    expect(consultSendRefusal("/steer do something else", "completed")).toMatch(/command/i);
    expect(consultSendRefusal("  /btw hi", undefined)).toMatch(/command/i);
  });
});
