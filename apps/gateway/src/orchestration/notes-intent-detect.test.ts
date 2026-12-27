import { describe, expect, it } from "vitest";
import { hasNotesIntent } from "./notes-intent-detect.js";
import { hasPrivateDataReference, resolveAutomaticSearchText } from "./private-data-detect.js";

/** Far above the time a slow computer needs, and far below what a pattern that starts over at each word would take. */
const QUICK_MS = 5_000;

describe("notes detection", () => {
  it.each([
    "What did I write about the garden?",
    "Do I have a note on the latest therapy session?",
    "Do we already have a meeting note about Dana?",
    "Have I ever noted anything on Dana's offer?",
    "Where's the page where I wrote down the wifi code?",
    "Search my notes for tulips.",
    "Search my journal for headaches",
    "What do my last meeting notes say about the budget?",
    "What is in the latest meeting notes?",
    "What was in last week's meeting notes?",
    "Which notes mention today's budget?",
    "Go through the stack of notes on Falcon",
    "Show me the latest note",
    "Add this to my note Garden.",
    "Put the list in the vault, please.",
    "Look in my vault for the wifi code.",
    "Search my Obsidian for the latest on Falcon",
    "What does the vault say about the latest offer?",
    "Search the vault for the latest salary offer",
    "Is there anything on tulips in Obsidian?",
    "Anything about tulips in Obsidian?",
    "Find the latest update on Falcon in Obsidian",
    "Put today's summary in Obsidian",
    "Remember today's wifi code in Obsidian",
    "Please note today's weight in Obsidian",
    "What's on today's page in Obsidian?",
    "Read [[Garden Plan]] and sum it up.",
    "Add milk to the note Shopping",
    "Append these three points to the Garden note.",
    "Save it in a new note called Pond.",
    "What does today's note say?",
    "What does today\u2019s note say?",
    "Add 'call Dana about the salary offer' to today's note",
    "Put this in today's diary",
    // What goes into the note is as private as what is in it, also when its words look like a question for the web.
    "Add to my note: the latest price of oil rose",
    "Put in the vault: the latest news about Falcon worries me",
    "Add this to my errands note:\nCheck the weather in Paris\nBuy milk",
    'Add "eggs, the latest iPhone price" to my shopping note',
    "Add the line \u201cRain today. Check the weather in Paris!\u201d to my errands note",
    "Add 'check Dana's latest price list' to my errands note",
    "Add to my note - check the weather in Paris",
    "Add these to my errands note\n- check the weather in Paris\n- buy milk",
    // A list, or "to my", can stand between the verb and the place.
    "Add today's tasks, eggs and milk to Obsidian",
    "Add this to my groceries in Obsidian: check the latest price of milk",
    "Look for my offer from Dana in Obsidian, the latest one",
    'Add "Rain today. Check the weather in Paris!" to Obsidian',
  ])("offers the note tools for a request about someone's notes and keeps its words off the web: %s", (content) => {
    expect(hasNotesIntent(content)).toBe(true);
    expect(hasPrivateDataReference(content)).toBe(true);
    expect(resolveAutomaticSearchText(content)).toBeUndefined();
  });

  it.each([
    "Write a blog post about spring gardening.",
    "What did you write about tulips?",
    "Please note that the meeting moved to Friday.",
    "Note: the file is large.",
    "Read the release notes of Node 26.",
    "What's the weather today?",
    "Write an email to Sam about the budget.",
    "Open my downloads folder.",
  ])("leaves other messages alone: %s", (content) => {
    expect(hasNotesIntent(content)).toBe(false);
  });

  it.each([
    `my ${"word ".repeat(40_000)}${"a".repeat(200_000)} add ${"the ".repeat(40_000)}`,
    "add ".repeat(60_000),
    "[[".repeat(120_000),
  ])("answers quickly for a long message", (content) => {
    const startedAt = performance.now();
    expect(hasNotesIntent(content)).toBe(false);
    expect(hasPrivateDataReference(content)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(QUICK_MS);
  });

  it.each([
    `${"a, ".repeat(60_000)}add to my note: milk`,
    `${"add \u201c".repeat(60_000)} to my note`,
    `${"my list - ".repeat(30_000)} add to my note: milk`,
  ])("finds the text for a note quickly in a long message", (content) => {
    const startedAt = performance.now();
    expect(resolveAutomaticSearchText(content)).toBeUndefined();
    expect(performance.now() - startedAt).toBeLessThan(QUICK_MS);
  });
});
