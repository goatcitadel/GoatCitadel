import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVoiceTalkTurnWatcher, VOICE_TALK_SEND_TIMEOUT_MS } from "./voice-talk-turns";

const earlier = { turnId: "t0", status: "completed", userText: "earlier", replyText: "old reply" } as const;

describe("voice talk turn watcher", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resolves with the reply once the spoken turn completes", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    watcher.observe(earlier);
    const outcome = watcher.sendTurn(async () => undefined, "what time is it", new AbortController().signal);
    watcher.observe({ turnId: "t1", status: "running", userText: "what time is it" });
    watcher.observe({ turnId: "t1", status: "completed", userText: "what time is it", replyText: "It is **noon**." });
    await expect(outcome).resolves.toEqual({ kind: "reply", text: "It is noon." });
  });

  it("ignores a turn the operator typed meanwhile", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    watcher.observe(earlier);
    const outcome = watcher.sendTurn(async () => undefined, "spoken words", new AbortController().signal);
    watcher.observe({ turnId: "t1", status: "completed", userText: "typed words", replyText: "not this" });
    watcher.observe({ turnId: "t2", status: "completed", userText: "spoken words", replyText: "This one." });
    await expect(outcome).resolves.toEqual({ kind: "reply", text: "This one." });
  });

  it("pauses for an approval and resumes with the rest of the turn", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    const outcome = watcher.sendTurn(async () => undefined, "send the email", new AbortController().signal);
    watcher.observe({ turnId: "t1", status: "waiting_for_approval", userText: "send the email" });
    const paused = await outcome;
    expect(paused).toMatchObject({ kind: "approval", notice: "This needs your approval in Chat." });
    if (paused.kind !== "approval") throw new Error("expected approval");
    watcher.observe({ turnId: "t1", status: "running", userText: "send the email" });
    watcher.observe({ turnId: "t1", status: "completed", userText: "send the email", replyText: "Sent." });
    await expect(paused.resolved).resolves.toEqual({ kind: "reply", text: "Sent." });
  });

  it("asks for an answer in Chat when the turn waits for the operator", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    const outcome = watcher.sendTurn(async () => undefined, "book it", new AbortController().signal);
    watcher.observe({ turnId: "t1", status: "waiting_for_user_input", userText: "book it" });
    await expect(outcome).resolves.toMatchObject({ kind: "approval", notice: "This needs your answer in Chat." });
  });

  it("says a failed turn failed and stays quiet for a cancelled one", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    const failed = watcher.sendTurn(async () => undefined, "one", new AbortController().signal);
    watcher.observe({ turnId: "t1", status: "failed", userText: "one" });
    await expect(failed).resolves.toEqual({ kind: "reply", text: "That message failed. The details are in Chat." });
    const cancelled = watcher.sendTurn(async () => undefined, "two", new AbortController().signal);
    watcher.observe({ turnId: "t2", status: "cancelled", userText: "two" });
    await expect(cancelled).resolves.toEqual({ kind: "reply", text: "" });
  });

  it("fails when Chat never starts the turn", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    watcher.observe(earlier);
    const outcome = watcher.sendTurn(async () => undefined, "hello", new AbortController().signal);
    const settled = expect(outcome).rejects.toThrow("Chat didn't send what you said");
    await vi.advanceTimersByTimeAsync(VOICE_TALK_SEND_TIMEOUT_MS);
    await settled;
  });

  it("stops waiting when the loop is stopped", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    const stop = new AbortController();
    const outcome = watcher.sendTurn(async () => undefined, "hello", stop.signal);
    stop.abort();
    await expect(outcome).rejects.toMatchObject({ name: "AbortError" });
  });

  it("passes on a send failure", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    const outcome = watcher.sendTurn(
      async () => {
        throw new Error("offline");
      },
      "hello",
      new AbortController().signal,
    );
    await expect(outcome).rejects.toThrow("offline");
  });
});
