import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const LOOKUP_KEY = "NoDefaultCurrentDirectoryInExePath";

describe("program lookup guard", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is the first thing the worker loads", () => {
    const [firstLine] = readFileSync(new URL("./main.ts", import.meta.url), "utf8").split(/\r?\n/, 1);
    expect(firstLine).toBe('import "./program-lookup-guard.js";');
  });

  it("applies the setting when it loads", async () => {
    vi.stubEnv(LOOKUP_KEY, undefined);
    await import("./program-lookup-guard.js");
    expect(process.env[LOOKUP_KEY]).toBe(process.platform === "win32" ? "goatcitadel" : undefined);
  });
});
