import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GIT_REPOSITORY_ENV_KEYS,
  SECRET_ENV_KEY_PATTERN,
  buildScrubbedSpawnEnv,
  inheritedSpawnEnv,
  stopProgramLookupInWorkingFolder,
  windowsCommandProcessor,
} from "./spawn-env.js";

const LOOKUP_KEY = "NoDefaultCurrentDirectoryInExePath";

describe("SECRET_ENV_KEY_PATTERN", () => {
  it("matches secret-shaped key names case-insensitively", () => {
    for (const key of [
      "FAKE_API_KEY",
      "fake_api_key",
      "ApiKey",
      "GOATCITADEL_AUTH_TOKEN",
      "Goatcitadel_Auth_Token",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "PG_CONNECTION_STRING",
      "GOATCITADEL_POSTGRES_PASSWORD",
      "TLS_PRIVATE_KEY",
      "RELEASE_SIGNING_KEY",
      "SSH_KEY_PASSPHRASE",
      "DATABASE_URL",
      "NPM_CONFIG__AUTH",
    ]) {
      expect(SECRET_ENV_KEY_PATTERN.test(key), key).toBe(true);
    }
  });

  it("does not match platform and toolchain key names", () => {
    for (const key of [
      "PATH",
      "Path",
      "PATHEXT",
      "SYSTEMROOT",
      "ComSpec",
      "HOME",
      "TEMP",
      "TMP",
      "APPDATA",
      "LOCALAPPDATA",
      "USERPROFILE",
      "PNPM_HOME",
      "NODE_ENV",
      "TZ",
      "LANG",
      "HTTP_PROXY",
      "GOATCITADEL_BASE_URL",
      "GOATCITADEL_CODE_MODE",
    ]) {
      expect(SECRET_ENV_KEY_PATTERN.test(key), key).toBe(false);
    }
  });

  it("keeps git author identity while still matching real auth keys", () => {
    for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE", "BOOK_AUTHOR"]) {
      expect(SECRET_ENV_KEY_PATTERN.test(key), key).toBe(false);
    }
    for (const key of ["AUTHORIZATION", "GOATCITADEL_AUTH_TOKEN", "OAUTH_CLIENT_ID", "AUTH", "GIT_AUTH_HEADER"]) {
      expect(SECRET_ENV_KEY_PATTERN.test(key), key).toBe(true);
    }
  });
});

describe("buildScrubbedSpawnEnv", () => {
  it("drops keys matching the secret pattern case-insensitively", () => {
    const env = buildScrubbedSpawnEnv({
      FAKE_API_KEY: "canary",
      fake_api_key_lower: "canary",
      Goatcitadel_Auth_Token: "canary",
      AWS_ACCESS_KEY_ID: "canary",
      PG_CONNECTION_STRING: "canary",
      SAFE_VALUE: "kept",
    });
    expect(env).toEqual({ SAFE_VALUE: "kept" });
  });

  it("retains non-secret platform and toolchain keys", () => {
    const base = {
      PATH: "/usr/bin",
      PATHEXT: ".EXE",
      SYSTEMROOT: String.raw`C:\Windows`,
      HOME: "/home/u",
      TEMP: "/tmp",
      GOATCITADEL_BASE_URL: "http://127.0.0.1:3000",
    };
    expect(buildScrubbedSpawnEnv(base)).toEqual(base);
  });

  it("preserves the original casing of retained keys", () => {
    const env = buildScrubbedSpawnEnv({ ComSpec: String.raw`C:\Windows\system32\cmd.exe`, Path: "C:\\bin" });
    expect(Object.keys(env).sort()).toEqual(["ComSpec", "Path"]);
  });

  it("selects the Windows installation drive and rejects arbitrary interpreter directories", () => {
    expect(windowsCommandProcessor("D:\\WINDOWS")).toBe("D:\\Windows\\System32\\cmd.exe");
    expect(() => windowsCommandProcessor("D:\\tools")).toThrow("system root");
    expect(() => windowsCommandProcessor("..\\Windows")).toThrow("system root");
  });

  it.runIf(process.platform === "win32")("pins the interpreter for nested child shells", () => {
    const env = buildScrubbedSpawnEnv({ cOmSpEc: "C:\\untrusted\\cmd.exe" });
    expect(env.cOmSpEc).toBe(windowsCommandProcessor());
  });

  it("rescues passthrough keys case-insensitively while other secret keys stay dropped", () => {
    const env = buildScrubbedSpawnEnv(
      { FAKE_API_KEY: "canary", OTHER_SECRET: "hidden" },
      { passthroughKeys: ["fake_api_key"] },
    );
    expect(env).toEqual({ FAKE_API_KEY: "canary" });
  });

  it("merges extraEnv last without pattern filtering", () => {
    const env = buildScrubbedSpawnEnv(
      { SAFE_VALUE: "base" },
      { extraEnv: { SAFE_VALUE: "overridden", INJECTED_TOKEN: "explicit-caller-intent" } },
    );
    expect(env).toEqual({ SAFE_VALUE: "overridden", INJECTED_TOKEN: "explicit-caller-intent" });
  });

  it("omits undefined values and does not mutate the base env", () => {
    const base: NodeJS.ProcessEnv = { DEFINED: "yes", MISSING: undefined };
    const env = buildScrubbedSpawnEnv(base);
    expect(env).toEqual({ DEFINED: "yes" });
    expect(base).toEqual({ DEFINED: "yes", MISSING: undefined });
    env.DEFINED = "changed";
    expect(base.DEFINED).toBe("yes");
  });

  it("honors a caller-supplied dropPattern override", () => {
    const env = buildScrubbedSpawnEnv(
      { CUSTOM_BLOCKED: "no", FAKE_API_KEY: "yes-under-override" },
      { dropPattern: /CUSTOM_BLOCKED/i },
    );
    expect(env).toEqual({ FAKE_API_KEY: "yes-under-override" });
  });

  it("always removes dropKeys case-insensitively, even over passthrough", () => {
    const env = buildScrubbedSpawnEnv(
      { GIT_DIR: "/elsewhere/.git", git_work_tree: "/elsewhere", GIT_AUTHOR_NAME: "kept", PATH: "/usr/bin" },
      { dropKeys: GIT_REPOSITORY_ENV_KEYS, passthroughKeys: ["GIT_DIR"] },
    );
    expect(env).toEqual({ GIT_AUTHOR_NAME: "kept", PATH: "/usr/bin" });
  });

  it("keeps the git config carriers out of GIT_REPOSITORY_ENV_KEYS", () => {
    expect(GIT_REPOSITORY_ENV_KEYS).toContain("GIT_DIR");
    expect(GIT_REPOSITORY_ENV_KEYS).not.toContain("GIT_CONFIG_PARAMETERS");
    expect(GIT_REPOSITORY_ENV_KEYS).not.toContain("GIT_CONFIG_COUNT");
  });

  it("drops every matching key even when the dropPattern override is global", () => {
    // A /g pattern carries lastIndex across .test() calls; the scrubber must
    // neutralize that or alternate matching keys leak through.
    const env = buildScrubbedSpawnEnv(
      { BLOCKED_ONE: "a", BLOCKED_TWO: "b", BLOCKED_THREE: "c", KEPT: "d" },
      { dropPattern: /BLOCKED/g },
    );
    expect(env).toEqual({ KEPT: "d" });
  });
});

describe("stopProgramLookupInWorkingFolder", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
  });

  function settingAfterCallOn(value: NodeJS.Platform, before?: string): string | undefined {
    Object.defineProperty(process, "platform", { ...platform, value });
    vi.stubEnv(LOOKUP_KEY, before);
    stopProgramLookupInWorkingFolder();
    return process.env[LOOKUP_KEY];
  }

  it("sets our own value on Windows", () => {
    expect(settingAfterCallOn("win32")).toBe("goatcitadel");
  });

  it.each(["1", "", "goatcitadel"])("keeps the value %j that is already there", (before) => {
    expect(settingAfterCallOn("win32", before)).toBe(before);
  });

  it.each(["linux", "darwin"] as const)("sets nothing on %s", (value) => {
    expect(settingAfterCallOn(value)).toBeUndefined();
  });
});

describe.each([
  ["buildScrubbedSpawnEnv", buildScrubbedSpawnEnv],
  ["inheritedSpawnEnv", inheritedSpawnEnv],
])("the program lookup setting in %s", (_name, build) => {
  it("is dropped when it is ours, however its name is written", () => {
    expect(build({ [LOOKUP_KEY]: "goatcitadel", PATH: "/usr/bin" })).toEqual({ PATH: "/usr/bin" });
    expect(build({ [LOOKUP_KEY.toUpperCase()]: "goatcitadel" })).toEqual({});
  });

  it.each(["1", "", "GoatCitadel"])("is kept when the person set it to %j", (value) => {
    expect(build({ [LOOKUP_KEY]: value })).toEqual({ [LOOKUP_KEY]: value });
  });

  it("leaves another variable with the same value alone", () => {
    expect(build({ USERNAME: "goatcitadel" })).toEqual({ USERNAME: "goatcitadel" });
  });
});

describe("inheritedSpawnEnv", () => {
  it("passes everything else on and leaves the given environment as it is", () => {
    const base = { [LOOKUP_KEY]: "goatcitadel", FAKE_API_KEY: "kept", PATH: "/usr/bin" };
    expect(inheritedSpawnEnv(base)).toEqual({ FAKE_API_KEY: "kept", PATH: "/usr/bin" });
    expect(base[LOOKUP_KEY]).toBe("goatcitadel");
  });
});
