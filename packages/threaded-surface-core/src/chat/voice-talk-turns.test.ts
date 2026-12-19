import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVoiceTalkTurnWatcher, VOICE_TALK_REPLY_GRACE_MS, VOICE_TALK_SEND_TIMEOUT_MS } from "./voice-talk-turns";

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

  it("waits for the reply when Chat marks the turn complete before the reply text arrives", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    watcher.observe(earlier);
    let settled: unknown;
    const outcome = watcher.sendTurn(async () => undefined, "what time is it", new AbortController().signal);
    void outcome.then((value) => (settled = value));
    watcher.observe({ turnId: "t1", status: "completed", userText: "what time is it" });
    watcher.observe({ turnId: "t1", status: "completed", userText: "what time is it", replyText: "" });
    await vi.advanceTimersByTimeAsync(VOICE_TALK_REPLY_GRACE_MS - 1);
    expect(settled).toBeUndefined();
    watcher.observe({ turnId: "t1", status: "completed", userText: "what time is it", replyText: "It is noon." });
    await expect(outcome).resolves.toEqual({ kind: "reply", text: "It is noon." });
  });

  it("stays quiet when a completed turn never gets reply text", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    watcher.observe(earlier);
    const outcome = watcher.sendTurn(async () => undefined, "do the thing", new AbortController().signal);
    watcher.observe({ turnId: "t1", status: "partial", userText: "do the thing" });
    await vi.advanceTimersByTimeAsync(VOICE_TALK_REPLY_GRACE_MS);
    await expect(outcome).resolves.toEqual({ kind: "reply", text: "" });
  });

  it("stops waiting for reply text when the loop is stopped", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    watcher.observe(earlier);
    const controller = new AbortController();
    const outcome = watcher.sendTurn(async () => undefined, "hello", controller.signal);
    void outcome.catch(() => undefined);
    watcher.observe({ turnId: "t1", status: "completed", userText: "hello" });
    await vi.advanceTimersByTimeAsync(0);
    const timersWhileWaiting = vi.getTimerCount();
    expect(timersWhileWaiting).toBeGreaterThan(0);
    controller.abort();
    await expect(outcome).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a turn the operator typed meanwhile", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    watcher.observe(earlier);
    const outcome = watcher.sendTurn(async () => undefined, "spoken words", new AbortController().signal);
    watcher.observe({ turnId: "t1", status: "completed", userText: "typed words", replyText: "not this" });
    watcher.observe({ turnId: "t2", status: "completed", userText: "spoken words", replyText: "This one." });
    await expect(outcome).resolves.toEqual({ kind: "reply", text: "This one." });
  });

  it("reports the spoken turn once, when it first appears", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    watcher.observe(earlier);
    const arrived: string[] = [];
    const outcome = watcher.sendTurn(
      async () => undefined,
      "what time is it",
      new AbortController().signal,
      (id) => arrived.push(id),
    );
    watcher.observe({ turnId: "t1", status: "running", userText: "what time is it" });
    watcher.observe({ turnId: "t1", status: "completed", userText: "what time is it", replyText: "Noon." });
    await outcome;
    expect(arrived).toEqual(["t1"]);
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

  it("reports a second approval after Chat resumes the turn", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    const outcome = watcher.sendTurn(async () => undefined, "send the email", new AbortController().signal);
    const approval = { turnId: "t1", status: "waiting_for_approval", userText: "send the email" } as const;
    watcher.observe(approval);
    const firstPause = await outcome;
    if (firstPause.kind !== "approval") throw new Error("expected first approval");
    watcher.observe(approval);
    watcher.observe({ ...approval, status: "running" });
    watcher.observe(approval);
    const secondPause = await firstPause.resolved;
    if (secondPause.kind !== "approval") throw new Error("expected second approval");
    watcher.observe({ ...approval, status: "completed", replyText: "Sent." });
    await expect(secondPause.resolved).resolves.toEqual({ kind: "reply", text: "Sent." });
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
    const settled = expect(outcome).rejects.toThrow("Check the queue and conversation before trying again");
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

  it.each(["timeout", "stop", "send failure"] as const)(
    "drops the arrival waiter after %s even if Chat publishes a late turn",
    async (reason) => {
      const watcher = createVoiceTalkTurnWatcher();
      const controller = new AbortController();
      const arrived = vi.fn();
      let fail!: (error: Error) => void;
      const send = () => new Promise<void>((_resolve, reject) => (fail = reject));
      const outcome = watcher.sendTurn(send, "hello", controller.signal, arrived);
      if (reason === "timeout") {
        const settled = expect(outcome).rejects.toThrow("Chat hasn't confirmed your message");
        await vi.advanceTimersByTimeAsync(VOICE_TALK_SEND_TIMEOUT_MS);
        await settled;
      } else if (reason === "stop") {
        controller.abort();
        await expect(outcome).rejects.toMatchObject({ name: "AbortError" });
      } else {
        fail(new Error("offline"));
        await expect(outcome).rejects.toThrow("offline");
      }
      watcher.observe({ turnId: "late", status: "running", userText: "hello" });
      await Promise.resolve();
      expect(arrived).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("clears the reply grace and removes its waiter when the send fails", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, "addEventListener");
    let fail!: (error: Error) => void;
    const send = () => new Promise<void>((_resolve, reject) => (fail = reject));
    const outcome = watcher.sendTurn(send, "hello", controller.signal);
    watcher.observe({ turnId: "t1", status: "completed", userText: "hello" });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    fail(new Error("stream dropped"));
    await expect(outcome).rejects.toThrow("stream dropped");
    expect(vi.getTimerCount()).toBe(0);
    addListener.mockClear();
    watcher.observe({ turnId: "t1", status: "waiting_for_approval", userText: "hello" });
    expect(addListener).not.toHaveBeenCalled();
    addListener.mockRestore();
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

  it("pauses for an approval while Chat's send is still open", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    // An approval-gated turn keeps the send open until the operator decides.
    const send = vi.fn(() => new Promise<void>(() => undefined));
    const outcome = watcher.sendTurn(send, "send the email", new AbortController().signal);
    await Promise.resolve();
    watcher.observe({ turnId: "t1", status: "running", userText: "send the email" });
    watcher.observe({ turnId: "t1", status: "waiting_for_approval", userText: "send the email" });
    await expect(outcome).resolves.toMatchObject({ kind: "approval" });
  });

  it("passes on a send that fails after the turn arrived", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    let fail!: (error: Error) => void;
    const send = vi.fn(() => new Promise<void>((_resolve, reject) => (fail = reject)));
    const outcome = watcher.sendTurn(send, "hello", new AbortController().signal);
    watcher.observe({ turnId: "t1", status: "running", userText: "hello" });
    await Promise.resolve();
    fail(new Error("stream dropped"));
    await expect(outcome).rejects.toThrow("stream dropped");
  });

  it("recognises spoken words that Chat sent with selected conversation context", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    const outcome = watcher.sendTurn(async () => undefined, "summarise this", new AbortController().signal);
    const wrapped = "[Selected conversation context]\nearlier notes\n\n[New message]\nsummarise this";
    watcher.observe({ turnId: "t1", status: "completed", userText: wrapped, replyText: "Done." });
    await expect(outcome).resolves.toEqual({ kind: "reply", text: "Done." });
  });

  it("ends an approval pause when Chat's send fails during it", async () => {
    const watcher = createVoiceTalkTurnWatcher();
    let fail!: (error: Error) => void;
    const send = vi.fn(() => new Promise<void>((_resolve, reject) => (fail = reject)));
    const outcome = watcher.sendTurn(send, "send the email", new AbortController().signal);
    watcher.observe({ turnId: "t1", status: "waiting_for_approval", userText: "send the email" });
    const paused = await outcome;
    if (paused.kind !== "approval") throw new Error("expected approval");
    fail(new Error("stream dropped"));
    await expect(paused.resolved).rejects.toThrow("stream dropped");
  });
});
