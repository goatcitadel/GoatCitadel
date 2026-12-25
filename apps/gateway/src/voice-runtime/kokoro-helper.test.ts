import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KokoroHelper, type KokoroHelperOptions } from "./kokoro-helper.js";

/** Stands in for the real helper: "slow" waits to be cancelled, "crash" ends the process, "hang" never answers. */
const FAKE = `
process.once("disconnect", () => process.exit(0));
process.send({ type: "ready" });
let slow;
process.on("message", (message) => {
  if (message.type === "cancel") {
    if (slow === message.id) process.send({ type: "cancelled", id: message.id });
    return;
  }
  const { id, text } = message;
  if (text === "crash") process.exit(3);
  if (text === "hang") return;
  if (text === "slow") { slow = id; return void process.send({ type: "progress", id }); }
  if (text === "bad") return void process.send({ type: "failed", id, message: "no sound" });
  const said = text === "env" ? Object.keys(process.env).join(",") : [text, message.speakerId, message.lang, process.pid].join("|");
  process.send({ type: "audio", id, wav: Buffer.from(said) });
});`;

let folder: string;
let helper: KokoroHelper;

function create(options: KokoroHelperOptions = {}) {
  helper = new KokoroHelper({ command: () => [path.join(folder, "fake.cjs")], ...options });
  return helper;
}
const say = async (text: string, signal?: AbortSignal) =>
  (await helper.speak({ text, voiceId: "bf_emma", signal })).toString();
const pid = (said: string) => Number(said.split("|")[3]);
const alive = (id: number) => {
  try {
    process.kill(id, 0);
    return true;
  } catch {
    return false;
  }
};

beforeAll(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-kokoro-helper-"));
  await fs.writeFile(path.join(folder, "fake.cjs"), FAKE);
});
afterEach(async () => {
  await helper.stop();
  vi.unstubAllEnvs();
});
afterAll(async () => await fs.rm(folder, { recursive: true, force: true }));

describe("KokoroHelper", () => {
  it("speaks in order through one process that stays open", async () => {
    create();
    const said = await Promise.all([say("one"), say("two"), say("three")]);
    expect(said.map((line) => line.split("|").slice(0, 3))).toEqual([
      ["one", "21", "en-gb-x-rp"],
      ["two", "21", "en-gb-x-rp"],
      ["three", "21", "en-gb-x-rp"],
    ]);
    expect(new Set(said.map(pid)).size).toBe(1);
  });

  it("drops an unwanted request that is waiting, and stops one being spoken", async () => {
    create();
    const slow = new AbortController();
    const queued = new AbortController();
    const speaking = say("slow", slow.signal);
    const waiting = say("never", queued.signal);
    const wanted = say("wanted");
    queued.abort();
    await expect(waiting).rejects.toThrow("aborted");
    slow.abort();
    await expect(speaking).rejects.toThrow("aborted");
    expect(await wanted).toContain("wanted|");
    await expect(say("late", AbortSignal.abort())).rejects.toThrow("aborted");
  });

  it("starts again after a crash, without losing the requests behind it", async () => {
    create();
    const first = pid(await say("one"));
    const crashed = say("crash");
    const next = say("two");
    await expect(crashed).rejects.toThrow("ended unexpectedly");
    expect(pid(await next)).not.toBe(first);
  });

  it("gives up on a helper that stops answering", async () => {
    create({ stallMs: 400 });
    const first = pid(await say("one"));
    await expect(say("hang")).rejects.toThrow("stopped responding");
    await vi.waitFor(() => expect(alive(first)).toBe(false), 5_000);
  });

  it("reports a request the engine couldn't speak, and keeps going", async () => {
    create();
    await expect(say("bad")).rejects.toThrow("no sound");
    expect(await say("one")).toContain("one|");
  });

  it("closes after a while without use", async () => {
    create({ idleMs: 150 });
    const first = pid(await say("one"));
    await vi.waitFor(() => expect(alive(first)).toBe(false), 5_000);
    expect(pid(await say("two"))).not.toBe(first);
  });

  it("ends the process, and what it was saying, when stopped", async () => {
    create();
    const first = pid(await say("one"));
    const speaking = say("slow");
    const waiting = say("two");
    const ended = Promise.allSettled([speaking, waiting]);
    await helper.stop();
    expect((await ended).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(alive(first)).toBe(false);
  });

  it("keeps the Gateway's secrets to itself", async () => {
    vi.stubEnv("OPENAI_API_KEY", "secret");
    vi.stubEnv("GOATCITADEL_AUTH_TOKEN", "secret");
    create();
    expect(await say("env")).not.toMatch(/OPENAI|GOATCITADEL/);
  });

  it("carries on after the system refused to start a process", async () => {
    const command = vi.fn(() => [path.join(folder, "fake.cjs")]);
    const refuse = () => {
      throw new Error("spawn UNKNOWN");
    };
    command.mockImplementationOnce(refuse).mockImplementationOnce(refuse);
    create({ command }).warm();
    await expect(say("one")).rejects.toThrow("spawn UNKNOWN");
    expect(await say("two")).toContain("two");
  });

  it("reports a helper that can't start", async () => {
    create({ command: () => [path.join(folder, "missing.cjs")] });
    await expect(say("one")).rejects.toThrow("ended unexpectedly");
  });
});
