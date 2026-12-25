import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  BACKGROUND_OUTPUT_FINISHED_LIMIT,
  captureBackgroundOutput,
  readBackgroundOutput,
} from "./background-output.js";

function child(pid: number) {
  return Object.assign(new EventEmitter(), { pid, stdout: new PassThrough(), stderr: new PassThrough() });
}
const start = (pid: number, sessionId = "chat") => {
  const process = child(pid);
  captureBackgroundOutput(process as unknown as ChildProcess, { command: "pnpm dev", sessionId });
  return process;
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("background output", () => {
  it("shows complete lines while running, then everything and the exit code", async () => {
    const process = start(301);
    process.stdout.write("ready\ntoken=par");
    process.stderr.write("warn\n");
    await settle();
    expect(readBackgroundOutput("chat", 301)).toMatchObject({
      running: true,
      stdout: { head: "ready\n" },
      stderr: { head: "warn\n" },
    });
    process.stdout.write("tial");
    await settle();
    process.emit("exit", 2, null);
    // A child of the command may still be printing, so its half line stays hidden.
    expect(readBackgroundOutput("chat", 301)).toMatchObject({
      running: false,
      exitCode: 2,
      stdout: { head: "ready\n" },
    });
    process.emit("close", 2, null);
    expect(readBackgroundOutput("chat", 301)?.stdout).toMatchObject({ head: "ready\ntoken=partial" });
  });

  it("belongs to the chat that started it", () => {
    start(302);
    expect(readBackgroundOutput("other", 302)).toBeUndefined();
    expect(readBackgroundOutput("chat", 9999)).toBeUndefined();
  });

  it("reads the newest process when a pid is reused", () => {
    start(303).emit("exit", 1, null);
    start(303);
    expect(readBackgroundOutput("chat", 303)?.running).toBe(true);
  });

  it("reports a program that could not start or was stopped", () => {
    start(304).emit("exit", null, "SIGTERM");
    expect(readBackgroundOutput("chat", 304)).toMatchObject({ running: false, signal: "SIGTERM" });
  });

  it("keeps only recent finished commands, and every running one", () => {
    const server = start(400);
    for (let index = 1; index <= BACKGROUND_OUTPUT_FINISHED_LIMIT + 1; index += 1)
      start(400 + index).emit("exit", 0, null);
    expect(readBackgroundOutput("chat", 401)).toBeUndefined();
    expect(readBackgroundOutput("chat", 402)).toBeDefined();
    expect(readBackgroundOutput("chat", 400)?.running).toBe(true);
    // It started first but finished last, so its output is still there.
    server.emit("exit", 1, null);
    expect(readBackgroundOutput("chat", 400)).toMatchObject({ running: false, exitCode: 1 });
  });
});
