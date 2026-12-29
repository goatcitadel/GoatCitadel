import { describe, expect, it, vi } from "vitest";
import {
  buildPlainApprovedToolFailureText,
  describeFailureCause,
  describeToolForOperator,
  redactLocalHomePaths,
} from "./user-facing-failure-text.js";

const winHome = ["C:", "Users", "alice"].join("\\");

describe("redactLocalHomePaths", () => {
  it("replaces Windows and POSIX home prefixes so the username is not shown", () => {
    expect(redactLocalHomePaths(`scandir '${winHome}\\AppData\\Local\\workspace'`)).toBe(
      "scandir '~\\AppData\\Local\\workspace'",
    );
    expect(redactLocalHomePaths("open /home/bob/project/a.txt and /Users/carol/x")).toBe(
      "open ~/project/a.txt and ~/x",
    );
    expect(redactLocalHomePaths("cat: /c/Users/jane/x: No such file")).toBe("cat: ~/x: No such file");
  });

  it("redacts a whole profile name that contains a space", () => {
    const spaced = ["C:", "Users", "Jane Doe", "AppData", "x"].join("\\");
    expect(redactLocalHomePaths(`scandir '${spaced}'`)).toBe("scandir '~\\AppData\\x'");
  });

  it("redacts a spaced profile name that ends the text or a quoted path", () => {
    const home = ["C:", "Users", "Jane Doe"].join("\\");
    expect(redactLocalHomePaths(home)).toBe("~");
    expect(redactLocalHomePaths(`scandir '${home}'`)).toBe("scandir '~'");
  });

  it.each(["/Users/Jane Doe", "/home/Jane Doe", "/c/Users/Jane Doe"])("redacts all of %s", (home) => {
    expect(redactLocalHomePaths(`open '${home}/private.txt'`)).toBe("open '~/private.txt'");
    expect(redactLocalHomePaths(`scandir '${home}'`)).toBe("scandir '~'");
  });

  it("leaves text without a home path untouched", () => {
    expect(redactLocalHomePaths("scandir 'workspace/docs'")).toBe("scandir 'workspace/docs'");
  });
});

describe("buildPlainApprovedToolFailureText", () => {
  const raw = `execution error: ENOENT: no such file or directory, scandir '${winHome}\\AppData\\Local\\workspace'`;

  it("states a short cause, then the error itself without the profile name", () => {
    const text = buildPlainApprovedToolFailureText("fs.list", { message: raw, kind: "failed" });
    expect(text).toBe(
      "The approved action (Browse files) didn't work because the file or folder doesn't exist. The error was: ENOENT: no such file or directory, scandir '~\\AppData\\Local\\workspace'",
    );
    expect(text).not.toMatch(/fs\.list|alice|Users/u);
  });

  it("shows the error of a tool or cause it has no words for", () => {
    expect(buildPlainApprovedToolFailureText("vendor.thing", { message: "boom", kind: "failed" })).toBe(
      "The approved action (vendor.thing) didn't work. The error was: boom",
    );
  });

  it.each(["chat.tool_batch", "fs.stat", "file.read_range", "code.search", "code.search_files", "time.now"])(
    "names %s in plain words",
    (toolName) => {
      expect(describeToolForOperator(toolName)).toMatch(/^[A-Z][a-z ]+$/u);
    },
  );

  it("never shows a secret from the error, and keeps a long one short", () => {
    const key = ["sk", "ant", "api03", "x".repeat(40)].join("-");
    const text = buildPlainApprovedToolFailureText("fs.read", {
      message: `execution error: refused\nkey ${key} ${"y".repeat(2_000)}`,
      kind: "failed",
    });
    expect(text).not.toContain(key);
    expect(text).toContain("The error was: refused key");
    expect(text.length).toBeLessThan(600);
  });

  it("never shows a credential from the environment that looks like nothing in particular", () => {
    const value = ["opaque", "credential", "value", "7319"].join("-");
    vi.stubEnv("VENDOR_LOGIN", value);
    try {
      for (const toolName of ["shell.exec", "obsidian.append"]) {
        const text = buildPlainApprovedToolFailureText(toolName, {
          message: `execution error: script failed: ${value}`,
          kind: "failed",
        });
        expect(text).toContain("script failed");
        expect(text).not.toContain(value);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["a short password", "hunter2"],
    ["a passphrase with repeated spaces", "correct  horse battery"],
    ["a value of several lines", "first line\nsecond line"],
    ["a value with signs", "a+b(c$"],
    ["a very short password", "x7"],
    ["a password that is an everyday word", "token"],
  ])("never shows %s from a variable named as a credential", (_name, value) => {
    vi.stubEnv("VENDOR_PASSWORD", value);
    try {
      for (const toolName of ["shell.exec", "obsidian.append"]) {
        for (const shown of [value, value.replace(/\s+/gu, " ")]) {
          const text = buildPlainApprovedToolFailureText(toolName, {
            message: `execution error: login failed for ${shown}, try again`,
            kind: "failed",
          });
          expect(text).toContain("login failed for [REDACTED], try again");
        }
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["VENDOR_PASSWORD", "VENDOR_KEY"])("never shows what %s holds", (name) => {
    vi.stubEnv(name, "hunter2");
    try {
      const message = "execution error: login failed for hunter2, try again";
      expect(buildPlainApprovedToolFailureText("shell.exec", { message, kind: "failed" })).toContain(
        "login failed for [REDACTED], try again",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps ordinary words and numbers that a setting also holds", () => {
    vi.stubEnv("VENDOR_AUTH_MODE", "token");
    vi.stubEnv("VENDOR_TOKEN_LIMIT", "12");
    vi.stubEnv("VENDOR_PASSWORD", "no");
    try {
      const message = "execution error: not a token after 12 tries";
      expect(buildPlainApprovedToolFailureText("shell.exec", { message, kind: "failed" })).toContain(
        "not a token after 12 tries",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gives the note tools' own words for why nothing was added, and no other reason", () => {
    const say = (message: string) => buildPlainApprovedToolFailureText("obsidian.append", { message, kind: "failed" });
    expect(say("execution error: “Garden.md” can't be opened right now. Try again in a moment.")).toBe(
      "“Garden.md” can't be opened right now. Try again in a moment.",
    );
    expect(say(`execution error: GoatCitadel can't open the vault folder “${winHome}\\Notes”.`)).toBe(
      "GoatCitadel can't open the vault folder “~\\Notes”.",
    );
    expect(say("blocked: tool denied by policy")).toBe(
      "The approved action (Add to note) didn't work. The error was: tool denied by policy",
    );
  });

  it("keeps the manual reconciliation marking", () => {
    expect(buildPlainApprovedToolFailureText("channel.send", { message: "x", kind: "manual_reconciliation" })).toMatch(
      /manual reconciliation/u,
    );
  });

  it("maps common causes", () => {
    expect(describeFailureCause("EACCES: permission denied")).toBe("permission was denied");
    expect(describeFailureCause("weird")).toBeUndefined();
  });
});
