import { describe, expect, it } from "vitest";
import { matchesSearch, rankSearch, type SearchText } from "./search-match";

const entry = (label: string, terms = "", id = label): SearchText => ({ id, label, terms });
const labels = (query: string, entries: SearchText[]) => rankSearch(query, entries).map((found) => found.label);

describe("matchesSearch", () => {
  it.each([
    ["dark mode", "Use dark theme mode"],
    ["change model", "Choose default model"],
    ["models", "Choose default model"],
    ["allow without asking", "Approval prompts"],
    ["how do i restore a backup", "Restore a backup"],
    ["back up", "Backup records"],
    ["text-to-speech", "text to speech"],
    ["settings voice", "Voice"],
    ["go to inbox", "Inbox"],
    ["MICROPHONE", "Voice"],
    ["turn on code mode", "Code Mode"],
    ["how do i change the theme", "change theme color"],
    ["log in", "gateway sign-in password"],
    ["back u", "Back up now"],
    ["don't ask", "Approval prompts"],
    ["don’t ask", "Approval prompts"],
    ["set up telegram", "Add Telegram setup"],
  ])("finds %s in %s", (query, text) => expect(matchesSearch(query, text)).toBe(true));

  it.each([
    ["telegram budget", "Add Telegram channel"],
    ["set up", "Settings"],
    ["night", "Use light theme"],
    ["change", "Add Telegram set up"],
    ["odel", "Choose default model"],
    ["", "Anything"],
    ["???", "Anything"],
  ])("does not find %j in %s", (query, text) => expect(matchesSearch(query, text)).toBe(false));

  it("keeps filler words when nothing else is typed", () => {
    expect(matchesSearch("how", "How rules combine")).toBe(true);
    expect(matchesSearch("how", "Voice")).toBe(false);
  });
});

describe("rankSearch", () => {
  it("puts names above other terms, and a name that means the same above a term", () => {
    expect(
      labels("change", [
        entry("Similar", "switch"),
        entry("Term", "change"),
        entry("Choose a thing"),
        entry("Change it"),
      ]),
    ).toEqual(["Change it", "Choose a thing", "Term", "Similar"]);
  });
  it("puts an exact name first and otherwise keeps the given order", () => {
    expect(labels("budget", [entry("Budget limit"), entry("Daily budget"), entry("Budgets")])).toEqual([
      "Budgets",
      "Budget limit",
      "Daily budget",
    ]);
  });
  it("still finds part of a phrase, after every word match", () => {
    expect(labels("outing", [entry("Notifications", "notification routing"), entry("Outing")])).toEqual([
      "Outing",
      "Notifications",
    ]);
  });
  it("shows two names for one place once, by the name that fits best", () => {
    const place = [entry("Errands and files", "browser errands", "errands"), entry("Browser errands", "", "errands")];
    expect(labels("browser errands", place)).toEqual(["Browser errands"]);
    expect(labels("files", place)).toEqual(["Errands and files"]);
  });
  it("counts another name for a page as its name", () => {
    const inbox = { ...entry("Inbox"), aliases: "approvals" };
    expect(labels("approvals", [entry("Prompts", "approvals"), inbox])).toEqual(["Inbox", "Prompts"]);
  });
});
