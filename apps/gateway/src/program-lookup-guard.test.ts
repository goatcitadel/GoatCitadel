import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const LOOKUP_KEY = "NoDefaultCurrentDirectoryInExePath";

/** The source file of every program this package starts: its main file, its commands and its scripts. */
function listPrograms(): string[] {
  const { main, bin, scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    main: string;
    bin: Record<string, string>;
    scripts: Record<string, string>;
  };
  const built = [main, ...Object.values(bin)].map((file) => file.replace(/^(?:\.\/)?dist\/(.+)\.js$/, "$1.ts"));
  const started = Object.values(scripts).flatMap((script) =>
    Array.from(script.matchAll(/\bsrc\/([\w/-]+\.ts)\b/g), (match) => match[1]!),
  );
  return [...new Set([...built, ...started])].sort();
}

function firstStatement(source: string): string | undefined {
  return source
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("//") && !/^\/\*.*\*\/$/.test(line));
}

describe("program lookup guard", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("covers the Gateway, its supervisor, the terminal programs and the commands", () => {
    expect(listPrograms()).toEqual(
      expect.arrayContaining([
        "admin-cli.ts",
        "cron-cli.ts",
        "dev-supervisor.ts",
        "doctor/cli.ts",
        "main.ts",
        "onboarding-tui.ts",
        "tui/main.ts",
        "voice-runtime-cli.ts",
      ]),
    );
  });

  it.each(listPrograms())("is the first thing %s loads", (program) => {
    const source = readFileSync(new URL(program, import.meta.url), "utf8");
    const folder = program.includes("/") ? "../" : "./";
    expect(firstStatement(source)).toBe(`import "${folder}program-lookup-guard.js";`);
  });

  it("applies the setting when it loads", async () => {
    vi.stubEnv(LOOKUP_KEY, undefined);
    vi.resetModules();
    await import("./program-lookup-guard.js");
    expect(process.env[LOOKUP_KEY]).toBe(process.platform === "win32" ? "goatcitadel" : undefined);
  });
});
