import { describe, expect, it } from "vitest";
import { kokoroSpeechText } from "./kokoro-speech-text.js";

describe("kokoroSpeechText", () => {
  it.each([
    ["It came to $1,234.56.", "It came to 1,234 dollars and 56 cents."],
    ["It costs $1.", "It costs 1 dollar."],
    ["It costs $0.99.", "It costs 99 cents."],
    ["That is £3.50 or €20.", "That is 3 pounds and 50 pence or 20 euros."],
    ["They raised $5 million.", "They raised 5 million dollars."],
    ["They raised $1.5M.", "They raised 1.5 million dollars."],
    ["A $10k budget", "A 10 thousand dollar budget"],
    ["From $5-$10 each", "From 5 dollars to 10 dollars each"],
    ["Tokens cost $0.0025 each", "Tokens cost 0.0025 dollars each"],
    ["It costs $5, which is fine.", "It costs 5 dollars, which is fine."],
    ["About $10,000, or $1, really", "About 10,000 dollars, or 1 dollar, really"],
    ["It is US$500 or CA$650.", "It is 500 dollars or CA$650."],
  ])("says money the way people do: %s", (text, spoken) => {
    expect(kokoroSpeechText(text)).toBe(spoken);
  });

  it.each([
    ["Dr. Nguyen and Mrs. Lee", "Doctor Nguyen and Missus Lee"],
    ["He lives in St. Louis.", "He lives in Saint Louis."],
    ["Turn on Main St. Then stop.", "Turn on Main St. Then stop."],
    ["At 123 Main Dr. Turn left.", "At 123 Main Dr. Turn left."],
    ["At 5 PM Dr. Lee calls.", "At 5 PM Doctor Lee calls."],
    ["Mac vs. PC", "Mac versus PC"],
    ["Use a tool, e.g. a hammer, i.e. not your hand.", "Use a tool, for example a hammer, that is not your hand."],
    ["Pens, paper, etc. are ready.", "Pens, paper, etcetera are ready."],
  ])("spells out short forms: %s", (text, spoken) => {
    expect(kokoroSpeechText(text)).toBe(spoken);
  });

  it.each([
    ["Read 5-10 files", "Read 5 to 10 files"],
    ["Pages 12–18", "Pages 12 to 18"],
    ["Call 555-0123.", "Call 555-0123."],
    ["Call (212) 555-7890 or 555-1234", "Call (212) 555-7890 or 555-1234"],
    ["Read 500-1000 words", "Read 500 to 1000 words"],
    ["2048 users and 2000 requests", "2048 users and 2000 requests"],
    ["Version 1-2-3", "Version 1-2-3"],
    ["Calculate 5-10 = -5.", "Calculate 5 minus 10 = -5."],
    ["So 1,000 - 250.5 = 749.5 left", "So 1,000 minus 250.5 = 749.5 left"],
    ["Then $100 - $25 = $75", "Then 100 dollars minus 25 dollars = 75 dollars"],
    ["Scores: 1-3 = low, 4-6 = 2 points", "Scores: 1 to 3 = low, 4 to 6 = 2 points"],
    ["Due 2026-12-25.", "Due December 25, 20 26."],
    ["Written in 1999.", "Written in 19 99."],
    ["Since 1905 and 2000 and 2005", "Since 19 oh 5 and 2000 and 2005"],
    ["In 1900 and 2026", "In 19 hundred and 20 26"],
    ["2048 tokens and 1920x1080", "2048 tokens and 1920x1080"],
    ["Order 12,026 or 3.2026", "Order 12,026 or 3.2026"],
    ["Item #42 in C#", "Item number 42 in C#"],
    ["About 20 MB, 1 GB and 1.5TB", "About 20 megabytes, 1 gigabyte and 1.5 terabytes"],
    ["It needs 2048 MB", "It needs 2048 megabytes"],
  ])("says numbers the way people do: %s", (text, spoken) => {
    expect(kokoroSpeechText(text)).toBe(spoken);
  });

  it.each([
    ["Done 🎉 well done 👍🏽", "Done well done"],
    ["Great🎉job 👨‍👩‍👧, all", "Great job, all"],
    ["It is built in .NET .", "It is built in .NET."],
    ["Open Settings › Advanced › Voice.", "Open Settings, Advanced, Voice."],
    ["Chat → Messaging", "Chat, Messaging"],
    ["It’s “fine”", "It's “fine”"],
  ])("leaves out what nobody would say: %s", (text, spoken) => {
    expect(kokoroSpeechText(text)).toBe(spoken);
  });

  it.each(["🎉", "👍🏽 🎉.", "…", " "])("is empty when there is nothing to say: %s", (text) => {
    expect(kokoroSpeechText(text)).toBe("");
  });

  it("keeps ordinary writing as it is", () => {
    const text = "GoatCitadel moved the review to 4:30 PM. Shall I email Siobhan about the 12.5% change?";
    expect(kokoroSpeechText(text)).toBe(text);
  });
});
