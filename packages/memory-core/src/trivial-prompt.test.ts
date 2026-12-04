import { describe, expect, it } from "vitest";
import { isTrivialRecallPrompt } from "./trivial-prompt.js";

describe("isTrivialRecallPrompt", () => {
  it.each(["", "ok", "Thanks :)", "done???", "/help", "lgtm", "  Thank you!!! ", "go ahead.", "hi!"])(
    "trivial prompts skip recall: %s",
    (prompt) => expect(isTrivialRecallPrompt(prompt)).toBe(true),
  );

  it.each(["k8s", "note", "what's my dog called", "okay so what about the dog", "yolo"])("non-trivial: %s", (prompt) =>
    expect(isTrivialRecallPrompt(prompt)).toBe(false),
  );

  it("treats a missing prompt as trivial", () => {
    expect(isTrivialRecallPrompt(undefined)).toBe(true);
  });
});
