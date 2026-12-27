import { afterEach, describe, expect, it, vi } from "vitest";
import { holdsSecret } from "./skill-test-secrets.js";

afterEach(() => void vi.unstubAllEnvs());

describe("a test's text", () => {
  it.each([
    ["USERPROFILE", "C:\\Users\\somebody", "Summarize C:\\Users\\somebody\\notes.md"],
    ["ALLUSERSPROFILE", "C:\\ProgramData", "What is C:\\ProgramData for?"],
    ["TERM", "xterm-256color", "What does xterm-256color mean?"],
    ["OLLAMA_HOST", "http://127.0.0.1:11434", "Open http://127.0.0.1:11434/x"],
    ["ACME_TOKEN_FILE", "/run/acme/value", "Read /run/acme/value"],
  ])("may name what the setting %s says, which is no secret", (name, value, text) => {
    vi.stubEnv(name, value);
    expect(holdsSecret(text)).toBe(false);
  });

  it.each([
    ["ACME_API_KEY", "seven-garden-lanterns"],
    ["ACME_PASSPHRASE", "seven-garden-lanterns"],
    ["ACME", "q7w8e9r0t1y2u3i4o5p6"],
  ])("holds the secret in the setting %s", (name, value) => {
    vi.stubEnv(name, value);
    expect(holdsSecret(`Log in with ${value}`)).toBe(true);
  });

  it.each([
    "How do I send a Bearer token?",
    "Explain bearer authentication.",
    "bearer auth",
    "Which header carries bearer credentials",
    "a sign-in based on bearer tokens, please",
    "bearer token-based sign-in",
    "Write to the bearer of this letter",
  ])("only names what a key is for: %s", (text) => {
    expect(holdsSecret(text)).toBe(false);
  });

  it.each([
    "Send Bearer authz9f8e7d6c5b4a3",
    "Send Bearer token-9f8e7d6c5b4a3",
    "Send Bearer token.9f8e7d6c5b4a3",
    "Send Bearer tokens/9f8e7d6c5b4a3",
    "Send Bearer offline9f8e7d6c5b4a3",
    "Send Bearer 9f8e7d6c5b4a3",
  ])("holds a key: %s", (text) => {
    expect(holdsSecret(text)).toBe(true);
  });
});
