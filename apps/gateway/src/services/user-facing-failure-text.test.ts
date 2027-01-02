import { SECRET_ENV_KEY_PATTERN } from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  buildPlainApprovedToolFailureText,
  describeFailureCause,
  describeToolForOperator,
  redactLocalHomePaths,
} from "./user-facing-failure-text.js";

const winHome = ["C:", "Users", "alice"].join("\\");

/** The longest credential decides how much text is dropped at a cut, so the machine's own must not count. */
function hideMachineCredentials(): void {
  for (const name of Object.keys(process.env)) {
    if (SECRET_ENV_KEY_PATTERN.test(name) || /KEY$/iu.test(name)) vi.stubEnv(name, undefined);
  }
}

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

  it.each(["Bearer", "Basic", "Authorization", "password"])(
    "hides what follows a word that a credential variable also holds: %s",
    (word) => {
      const opaque = ["8fT2qLx9", "Zr4vB7mN"].join("");
      const lines = [`Authorization: Bearer ${opaque}`, `Authorization: Basic ${opaque}`, `password=${opaque}`];
      for (const value of [undefined, word]) {
        vi.stubEnv("VENDOR_TOKEN", value);
        try {
          for (const line of lines) {
            const text = buildPlainApprovedToolFailureText("shell.exec", {
              message: `execution error: refused ${line}`,
              kind: "failed",
            });
            expect(text).toContain("refused");
            expect(text).not.toContain(opaque);
          }
        } finally {
          vi.unstubAllEnvs();
        }
      }
    },
  );

  it("never shows the part of a credential that was left where command output was cut", () => {
    hideMachineCredentials();
    const value = ["opaque", "credential", "value", "7319"].join("-");
    vi.stubEnv("VENDOR_TOKEN", value);
    try {
      const say = (output: string) =>
        buildPlainApprovedToolFailureText("shell.exec", {
          message: `execution error: ${output}\n…[shell output truncated: 90 bytes omitted]…\n${value.slice(9)} end`,
          kind: "failed",
        });
      const reason = "the deploy script stopped at step four";
      const split = say(`${reason} for no clear reason ${value.slice(0, 20)}`);
      expect(split).toContain(reason);
      expect(split).not.toContain("opaque");
      expect(split).not.toContain(value.slice(9));
      expect(say(`${reason} with ${value} and gave up, see the log for more`)).toContain(`${reason} with [REDACTED]`);
      expect(say(value.slice(0, 20))).toBe("The approved action (Run command) didn't work. The error was: …");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never shows part of a cut credential that holds another credential", () => {
    hideMachineCredentials();
    const [start, inner] = ["abcde", "Q7!2"];
    const value = `${start}${inner}${inner}Z`;
    vi.stubEnv("VENDOR_TOKEN", value);
    vi.stubEnv("VENDOR_PASSWORD", inner);
    try {
      const text = buildPlainApprovedToolFailureText("shell.exec", {
        message: `execution error: the deploy script stopped ${value.slice(0, -1)}\n…[shell output truncated: 9 bytes omitted]…\n`,
        kind: "failed",
      });
      expect(text).toContain("the deploy script");
      expect(text).not.toContain(start);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a long error of the note tools short", () => {
    const text = buildPlainApprovedToolFailureText("obsidian.append", {
      message: `execution error: The note can't be saved. ${"y".repeat(2_000)}`,
      kind: "failed",
    });
    expect(text).toMatch(/^The note can't be saved\. y+…$/u);
    expect(text.length).toBeLessThanOrEqual(401);
  });

  it("redacts both fragments of a credential in a truncated note error", () => {
    const value = ["opaque", "credential", "value", "7319"].join("-");
    vi.stubEnv("VENDOR_TOKEN", value);
    try {
      const reason = "The note can't be saved.";
      const text = buildPlainApprovedToolFailureText("obsidian.append", {
        message: `execution error: ${reason} Please check the operation details ${value.slice(0, 20)}\n…[shell output truncated: 90 bytes omitted]…\n${value.slice(9)}`,
        kind: "failed",
      });
      expect(text).toContain(reason);
      expect(text).not.toContain(value.slice(0, 6));
      expect(text).not.toContain(value.slice(9));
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
