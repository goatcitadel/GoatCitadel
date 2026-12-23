import { describe, expect, it } from "vitest";
import { mayReferToPastConversation } from "./chat-past-conversation-cue.js";

describe("past conversation cue", () => {
  it.each([
    "What did we decide about Aurora last week?",
    "Use the same format we agreed on for the client report",
    "As I said yesterday, the launch moved to Friday",
    "Do you remember the name of that plumber?",
    "Carry on with the budget we talked about",
    "remind me what the wifi password hint was",
    "Find our chats about the roof",
    "search  previous conversations for the roof",
    "like last time",
  ])("offers past-chat search for: %s", (text) => {
    expect(mayReferToPastConversation(text)).toBe(true);
  });

  it("stays fast on a long run of spaces that never matches", () => {
    const startedAt = performance.now();
    expect(mayReferToPastConversation(`find${" ".repeat(5_000)}x`)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it.each([
    "Help me decide how to roll out Aurora.",
    "Remind me to call the dentist tomorrow",
    "Write a haiku about rain",
    "What is 17% of 240?",
    "",
  ])("does not for: %s", (text) => {
    expect(mayReferToPastConversation(text)).toBe(false);
  });
});
