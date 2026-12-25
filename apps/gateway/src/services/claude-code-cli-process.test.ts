import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  CLAUDE_CLI_KILL_CLOSE_WAIT_MS,
  CLAUDE_CLI_MAX_LINE_BYTES,
  ClaudeCliError,
  buildClaudeCliArgs,
  buildClaudeCliEnv,
  resolveClaudeCliInvocation,
  runClaudeCli,
  type ClaudeCliSpawn,
} from "./claude-code-cli-process.js";

interface FakeChild {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  stdinChunks: Buffer[];
  exit(code: number | null): void;
}

function createFakeChild(pid = 4242): FakeChild {
  const emitter = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const stdinChunks: Buffer[] = [];
  stdin.on("data", (chunk: Buffer) => stdinChunks.push(chunk));
  Object.assign(emitter, { stdout, stderr, stdin, pid, exitCode: null, killed: false });
  emitter.kill = vi.fn(() => true) as ChildProcess["kill"];
  return {
    child: emitter,
    stdout,
    stderr,
    stdinChunks,
    exit(code) {
      Object.assign(emitter, { exitCode: code });
      stdout.end();
      stderr.end();
      setImmediate(() => emitter.emit("close", code, null));
    },
  };
}

function spawnReturning(fake: FakeChild) {
  const calls: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
  const spawn: ClaudeCliSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    return fake.child;
  };
  return { spawn, calls };
}

const invocation = { command: "C:\\Tools\\claude.exe", prefixArgs: [] };

async function collect(generator: AsyncGenerator<string, unknown>): Promise<{ lines: string[]; result: unknown }> {
  const lines: string[] = [];
  for (;;) {
    const next = await generator.next();
    if (next.done) return { lines, result: next.value };
    lines.push(next.value);
  }
}

describe("resolveClaudeCliInvocation", () => {
  const base = { env: {}, platform: "win32" as const, execPath: "C:\\node\\node.exe", fileExists: () => false };

  it("prefers the native .exe over the npm .cmd shim", () => {
    expect(
      resolveClaudeCliInvocation({
        ...base,
        candidates: ["C:\\npm\\claude.cmd", "C:\\Users\\op\\.local\\bin\\claude.exe"],
      }),
    ).toEqual({ command: "C:\\Users\\op\\.local\\bin\\claude.exe", prefixArgs: [] });
  });

  it("maps an npm .cmd shim to node plus the package cli.js", () => {
    const cliJs = "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
    expect(
      resolveClaudeCliInvocation({
        ...base,
        candidates: ["C:\\npm\\claude.cmd"],
        fileExists: (path) => path === cliJs,
      }),
    ).toEqual({ command: "C:\\node\\node.exe", prefixArgs: [cliJs] });
  });

  it("reports an unsupported shim when the .cmd has no resolvable package entry", () => {
    expect(resolveClaudeCliInvocation({ ...base, candidates: ["C:\\npm\\claude.cmd"] })).toEqual({
      error: "claude_cli_unsupported_shim",
    });
  });

  it("reports missing when nothing is found", () => {
    expect(resolveClaudeCliInvocation({ ...base, candidates: [] })).toEqual({ error: "claude_cli_missing" });
  });

  it("lets GOATCITADEL_CLAUDE_CLI_PATH win", () => {
    expect(
      resolveClaudeCliInvocation({
        ...base,
        env: { GOATCITADEL_CLAUDE_CLI_PATH: "D:\\claude\\claude.exe" },
        candidates: ["C:\\Users\\op\\.local\\bin\\claude.exe"],
        fileExists: (path) => path === "D:\\claude\\claude.exe",
      }),
    ).toEqual({ command: "D:\\claude\\claude.exe", prefixArgs: [] });
  });

  it("accepts an extensionless executable on POSIX hosts", () => {
    expect(resolveClaudeCliInvocation({ ...base, platform: "linux", candidates: ["/usr/local/bin/claude"] })).toEqual({
      command: "/usr/local/bin/claude",
      prefixArgs: [],
    });
  });
});

describe("buildClaudeCliArgs", () => {
  it("disables every CLI tool surface and never carries prompt text", () => {
    const args = buildClaudeCliArgs({ model: "claude-sonnet-5-5", systemPromptFile: "C:\\tmp\\sys.txt" });
    expect(args).toEqual(
      expect.arrayContaining([
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--include-hook-events",
        "--strict-mcp-config",
        "--safe-mode",
        "--disable-slash-commands",
        "--no-session-persistence",
      ]),
    );
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    // autoMemoryEnabled: a run dir inside a git repo otherwise loads that repo's Claude Code
    // auto-memory (MEMORY.md) into the model's context (live proof 2026-10-23).
    expect(JSON.parse(args[args.indexOf("--settings") + 1] ?? "null")).toEqual({
      disableAllHooks: true,
      autoMemoryEnabled: false,
    });
    expect(args[args.indexOf("--model") + 1]).toBe("claude-sonnet-5-5");
    expect(args[args.indexOf("--system-prompt-file") + 1]).toBe("C:\\tmp\\sys.txt");
  });

  it("omits the system prompt file flag when none is given", () => {
    expect(buildClaudeCliArgs({ model: "sonnet" })).not.toContain("--system-prompt-file");
  });

  it("rejects a model id that could smuggle flags or shell syntax", () => {
    expect(() => buildClaudeCliArgs({ model: "--dangerously-skip-permissions" })).toThrow(ClaudeCliError);
    expect(() => buildClaudeCliArgs({ model: "sonnet & calc" })).toThrow(/claude_cli_model_unavailable|model/i);
  });
});

describe("buildClaudeCliEnv", () => {
  it("drops Anthropic credentials and Gateway secrets but keeps what the CLI needs to find its login", () => {
    const env = buildClaudeCliEnv({
      Path: "C:\\Windows",
      USERPROFILE: "C:\\Users\\op",
      APPDATA: "C:\\Users\\op\\AppData\\Roaming",
      CLAUDE_CONFIG_DIR: "C:\\Users\\op\\.claude",
      ANTHROPIC_API_KEY: "sk-ant-should-not-leak",
      ANTHROPIC_AUTH_TOKEN: "tok",
      ANTHROPIC_BASE_URL: "https://evil.example",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x",
      OPENAI_API_KEY: "sk-openai",
      GOATCITADEL_GATEWAY_TOKEN: "gw",
    });
    expect(env).toEqual({
      Path: "C:\\Windows",
      USERPROFILE: "C:\\Users\\op",
      APPDATA: "C:\\Users\\op\\AppData\\Roaming",
      CLAUDE_CONFIG_DIR: "C:\\Users\\op\\.claude",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    });
  });

  it("always disables Claude Code auto-memory, whatever the host sets", () => {
    // --settings autoMemoryEnabled:false ranks below managed settings; the env switch is a second layer.
    expect(buildClaudeCliEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" }).CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(buildClaudeCliEnv({}).CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  });
});

describe("runClaudeCli", () => {
  function boundedOutputFixture() {
    const fake = createFakeChild();
    const { spawn } = spawnReturning(fake);
    const killTree = vi.fn(() => fake.exit(null));
    const observedBytes: number[] = [];
    const run = async () => {
      for await (const line of runClaudeCli({
        invocation,
        args: [],
        env: {},
        cwd: ".",
        stdinPayload: "",
        overallTimeoutMs: 5000,
        idleTimeoutMs: 5000,
        spawn,
        killTree,
      })) {
        observedBytes.push(Buffer.byteLength(line, "utf8"));
      }
    };
    // Start the fake ChildProcess listener, handle an early rejection, and keep
    // only byte counts so a red assertion cannot print the oversized frame.
    const outcome = run().then(
      () => "completed",
      (error: unknown) => (error instanceof ClaudeCliError ? error.reasonCode : "unexpected_error"),
    );
    return { fake, killTree, observedBytes, outcome };
  }

  function jsonOutputAtByteCap(): string {
    const prefix = '{"text":"é';
    const suffix = '"}';
    return prefix + "x".repeat(CLAUDE_CLI_MAX_LINE_BYTES - Buffer.byteLength(prefix + suffix, "utf8")) + suffix;
  }

  it("rejects a complete stdout frame that crosses the UTF-8 byte cap in its final fragment", async () => {
    const { fake, killTree, observedBytes, outcome } = boundedOutputFixture();
    await new Promise((resolve) => setImmediate(resolve));
    const line = jsonOutputAtByteCap();
    const prefix = line.slice(0, -2);
    const suffix = 'é"}';
    expect(Buffer.byteLength(prefix, "utf8")).toBe(CLAUDE_CLI_MAX_LINE_BYTES - 2);
    expect(Buffer.byteLength(prefix + suffix, "utf8")).toBe(CLAUDE_CLI_MAX_LINE_BYTES + 2);
    expect((prefix + suffix).length).toBe(CLAUDE_CLI_MAX_LINE_BYTES);
    fake.stdout.write(prefix);
    expect(killTree).not.toHaveBeenCalled();
    fake.stdout.write(suffix + "\n");
    if (!fake.stdout.writableEnded) fake.exit(0);

    expect({ result: await outcome, observedBytes, kills: killTree.mock.calls.length }).toEqual({
      result: "claude_cli_failed",
      observedBytes: [],
      kills: 1,
    });
    expect(killTree).toHaveBeenCalledWith(4242);
  });

  it.each(["lf", "split-crlf", "eof"] as const)(
    "accepts exactly the stdout UTF-8 byte cap with %s framing",
    async (framing) => {
      const { fake, killTree, observedBytes, outcome } = boundedOutputFixture();
      await new Promise((resolve) => setImmediate(resolve));
      const line = jsonOutputAtByteCap();
      expect(Buffer.byteLength(line, "utf8")).toBe(CLAUDE_CLI_MAX_LINE_BYTES);
      fake.stdout.write(line + (framing === "lf" ? "\n" : framing === "split-crlf" ? "\r" : ""));
      if (framing === "split-crlf" && !fake.stdout.writableEnded) fake.stdout.write("\n");
      if (!fake.stdout.writableEnded) fake.exit(0);

      expect({ result: await outcome, observedBytes, kills: killTree.mock.calls.length }).toEqual({
        result: "completed",
        observedBytes: [CLAUDE_CLI_MAX_LINE_BYTES],
        kills: 0,
      });
    },
  );

  it("spawns without a shell, writes the payload to stdin as UTF-8 and yields whole stdout lines", async () => {
    const fake = createFakeChild();
    const { spawn, calls } = spawnReturning(fake);
    const payload = '{"text":"héllo 🐐 世界"}\n';
    const generator = runClaudeCli({
      invocation,
      args: ["-p"],
      env: {},
      cwd: "C:\\scratch",
      stdinPayload: payload,
      overallTimeoutMs: 5000,
      idleTimeoutMs: 5000,
      spawn,
      killTree: vi.fn(),
    });
    const pending = collect(generator);
    await new Promise((resolve) => setImmediate(resolve));
    fake.stdout.write('{"a":');
    fake.stdout.write('1}\r\n{"b":2}\n');
    fake.stdout.write('{"c":3}');
    fake.exit(0);
    const { lines, result } = await pending;

    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    expect(result).toMatchObject({ exitCode: 0 });
    expect(calls[0]?.options.shell).toBe(false);
    expect(calls[0]?.options.windowsHide).toBe(true);
    expect(calls[0]?.args).toEqual(["-p"]);
    expect(Buffer.concat(fake.stdinChunks).toString("utf8")).toBe(payload);
  });

  it("keeps a bounded stderr tail", async () => {
    const fake = createFakeChild();
    const { spawn } = spawnReturning(fake);
    const pending = collect(
      runClaudeCli({
        invocation,
        args: [],
        env: {},
        cwd: ".",
        stdinPayload: "",
        overallTimeoutMs: 5000,
        idleTimeoutMs: 5000,
        spawn,
        killTree: vi.fn(),
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    fake.stderr.write("x".repeat(40_000) + "TAIL");
    fake.exit(1);
    const { result } = await pending;
    const tail = (result as { stderrTail: string }).stderrTail;
    expect(tail.length).toBeLessThanOrEqual(16 * 1024);
    expect(tail.endsWith("TAIL")).toBe(true);
  });

  it("fails a stdout line over 1 MiB and kills the process tree", async () => {
    const fake = createFakeChild();
    const { spawn } = spawnReturning(fake);
    const killTree = vi.fn(() => fake.exit(null));
    const pending = collect(
      runClaudeCli({
        invocation,
        args: [],
        env: {},
        cwd: ".",
        stdinPayload: "",
        overallTimeoutMs: 5000,
        idleTimeoutMs: 5000,
        spawn,
        killTree,
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    fake.stdout.write("y".repeat(1024 * 1024 + 10));
    await expect(pending).rejects.toMatchObject({ reasonCode: "claude_cli_failed" });
    expect(killTree).toHaveBeenCalledWith(4242);
  });

  it("kills the process tree once when the caller aborts", async () => {
    const fake = createFakeChild();
    const { spawn } = spawnReturning(fake);
    const killTree = vi.fn(() => fake.exit(null));
    const controller = new AbortController();
    const pending = collect(
      runClaudeCli({
        invocation,
        args: [],
        env: {},
        cwd: ".",
        stdinPayload: "",
        signal: controller.signal,
        overallTimeoutMs: 5000,
        idleTimeoutMs: 5000,
        spawn,
        killTree,
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(killTree).toHaveBeenCalledTimes(1);
  });

  it("does not spawn or kill when already aborted", async () => {
    const fake = createFakeChild();
    const { spawn, calls } = spawnReturning(fake);
    const killTree = vi.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(
      collect(
        runClaudeCli({
          invocation,
          args: [],
          env: {},
          cwd: ".",
          stdinPayload: "",
          signal: controller.signal,
          overallTimeoutMs: 5000,
          idleTimeoutMs: 5000,
          spawn,
          killTree,
        }),
      ),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect(killTree).not.toHaveBeenCalled();
  });

  it("does not kill after a normal exit even if the caller aborts later", async () => {
    const fake = createFakeChild();
    const { spawn } = spawnReturning(fake);
    const killTree = vi.fn();
    const controller = new AbortController();
    const pending = collect(
      runClaudeCli({
        invocation,
        args: [],
        env: {},
        cwd: ".",
        stdinPayload: "",
        signal: controller.signal,
        overallTimeoutMs: 5000,
        idleTimeoutMs: 5000,
        spawn,
        killTree,
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    fake.exit(0);
    await pending;
    controller.abort();
    expect(killTree).not.toHaveBeenCalled();
  });

  it("maps an idle stdout stall to claude_cli_timeout", async () => {
    const fake = createFakeChild();
    const { spawn } = spawnReturning(fake);
    const killTree = vi.fn(() => fake.exit(null));
    await expect(
      collect(
        runClaudeCli({
          invocation,
          args: [],
          env: {},
          cwd: ".",
          stdinPayload: "",
          overallTimeoutMs: 5000,
          idleTimeoutMs: 20,
          spawn,
          killTree,
        }),
      ),
    ).rejects.toMatchObject({ reasonCode: "claude_cli_timeout" });
    expect(killTree).toHaveBeenCalledWith(4242);
  });

  it("maps a spawn ENOENT to claude_cli_missing", async () => {
    const fake = createFakeChild();
    const { spawn } = spawnReturning(fake);
    const pending = collect(
      runClaudeCli({
        invocation,
        args: [],
        env: {},
        cwd: ".",
        stdinPayload: "",
        overallTimeoutMs: 5000,
        idleTimeoutMs: 5000,
        spawn,
        killTree: vi.fn(),
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    fake.child.emit("error", Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" }));
    // Node emits close after a spawn error once the stdio pipes are closed.
    fake.exit(null);
    await expect(pending).rejects.toMatchObject({ reasonCode: "claude_cli_missing" });
  });

  it("waits for a killed CLI to close before an early return() resolves", async () => {
    const fake = createFakeChild();
    const { spawn } = spawnReturning(fake);
    const order: string[] = [];
    fake.child.on("close", () => order.push("close"));
    const killTree = vi.fn(() => {
      setTimeout(() => fake.exit(null), 40);
    });
    const generator = runClaudeCli({
      invocation,
      args: [],
      env: {},
      cwd: ".",
      stdinPayload: "",
      overallTimeoutMs: 5000,
      idleTimeoutMs: 5000,
      spawn,
      killTree,
    });
    const first = generator.next();
    fake.stdout.write("one\n");
    expect(await first).toEqual({ done: false, value: "one" });
    await generator.return({ exitCode: null, stderrTail: "" });
    order.push("returned");
    expect(killTree).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["close", "returned"]);
  });

  it("stops waiting for close after the bound when the killed tree never closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fake = createFakeChild();
      const { spawn } = spawnReturning(fake);
      const killTree = vi.fn();
      const generator = runClaudeCli({
        invocation,
        args: [],
        env: {},
        cwd: ".",
        stdinPayload: "",
        overallTimeoutMs: 60_000,
        idleTimeoutMs: 60_000,
        spawn,
        killTree,
      });
      const first = generator.next();
      fake.stdout.write("one\n");
      expect(await first).toEqual({ done: false, value: "one" });
      let returned = false;
      const returning = generator.return({ exitCode: null, stderrTail: "" }).then(() => {
        returned = true;
      });
      await vi.advanceTimersByTimeAsync(CLAUDE_CLI_KILL_CLOSE_WAIT_MS - 1);
      expect(returned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await returning;
      expect(returned).toBe(true);
      expect(killTree).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ClaudeCliError", () => {
  it('is named "ClaudeCliError", which the tool-protocol retry exclusion matches on', () => {
    const error = new ClaudeCliError("claude_cli_bridge_mismatch", "mismatch");
    expect(error.name).toBe("ClaudeCliError");
    expect(error).toBeInstanceOf(Error);
  });

  it("never carries raw CLI stderr that may echo a credential", () => {
    const secret = "sk-ant-api03-" + "Q".repeat(40);
    const error = new ClaudeCliError("claude_cli_failed", "failed", { exitCode: 1, stderrTail: `auth used ${secret}` });
    expect(error.stderrTail).toBeDefined();
    expect(error.stderrTail).not.toContain(secret);
    expect(JSON.stringify({ ...error })).not.toContain(secret);
  });
});

it("names its reason on the call's usage record", () => {
  expect(new ClaudeCliError("claude_cli_timeout", "Stopped")).toMatchObject({ usageErrorCode: "claude_cli_timeout" });
});
