import { describe, expect, it } from "vitest";
import {
  compareFacts,
  describeFactToOperator,
  findOwnWords,
  isAboutOperator,
  looksLikeSecret,
  personalDetailIn,
} from "./learned-fact-checks.js";

const said = (...contents: string[]) => contents.map((content, index) => ({ messageId: `m${index + 1}`, content }));

describe("personalDetailIn", () => {
  it.each([
    ["health", "The operator is allergic to penicillin."],
    ["health", "I take medication for my blood pressure"],
    ["money", "The operator earns $90,000 a year."],
    ["money", "My mortgage renews in May"],
    ["money", "Remember that I make 120000 a year"],
    ["money", "I charge 90 per hour"],
    ["health", "Remember I have PTSD"],
    ["health", "Remember I take insulin"],
    ["contact", "I live in Berlin"],
    ["contact", "The operator's phone number is 555-0100."],
    ["contact", "My birthday is 4 May"],
    ["contact", "Reach me at sam@example.com"],
    ["contact", "My house is at 12 Elm Street"],
    ["people", "My wife prefers tea"],
    ["people", "The operator's manager is strict about deadlines."],
    ["people", "I told him that she likes tea"],
    ["belief", "The operator is a practicing Catholic."],
    ["belief", "I vote for the Green party"],
  ])("finds a %s detail in %s", (kind, text) => {
    expect(personalDetailIn(text)).toBe(kind);
  });

  it.each([
    "The operator prefers 24-hour times.",
    "I use pnpm, not npm",
    "My name is Sam",
    "I work as a carpenter",
    "The operator wants answers in metric units.",
  ])("leaves an ordinary fact alone: %s", (text) => {
    expect(personalDetailIn(text)).toBeUndefined();
  });
});

describe("looksLikeSecret", () => {
  it.each([
    "My wifi password is hunter2",
    "The operator's PIN is 4821.",
    "Remember the garage code 9921",
    "Remember my wifi key is Hunter2!x",
    "My Wi-Fi is HomeNet / Sunshine2024!",
    "Remember that my pwd is Hunter2",
    "my pw is Hunter2",
    "Remember my 2FA code is 482913",
    "Remember that my CVV is 123",
    "The combination for my safe is 12-34-56",
    "My locker code is 4471",
    "My licence key is AB12-CD34",
  ])("holds back %s", (text) => expect(looksLikeSecret(text)).toBe(true));
  it.each([
    "I prefer short code examples",
    "The operator uses a password manager.",
    "I prefer 24-hour times.",
    "My code style is 2 spaces",
    "I like combination charts",
    "I use Wi-Fi more than cable",
  ])("allows %s", (text) => expect(looksLikeSecret(text)).toBe(false));
});

describe("isAboutOperator", () => {
  it.each(["The operator prefers tabs.", "Remember that I prefer tabs", "My editor is Vim", "Call me Sam"])(
    "accepts %s",
    (text) => expect(isAboutOperator(text)).toBe(true),
  );
  it.each(["Anna likes peonies", "Remember that the deploy is on Friday", "Recuerda que mi salario es alto"])(
    "does not accept %s",
    (text) => expect(isAboutOperator(text)).toBe(false),
  );
});

describe("findOwnWords", () => {
  it("names the message that said it", () => {
    expect(
      findOwnWords("The operator prefers 24-hour times.", said("Plan my day.", "I prefer 24-hour times. Thanks")),
    ).toBe("m2");
  });

  it("ignores filler the reviewer adds", () => {
    expect(findOwnWords("The operator prefers answers in bullet points.", said("I like bullet points."))).toBe("m1");
  });

  it.each([
    ["a different detail", "The operator prefers strong dark roast coffee.", "I like strong light roast coffee."],
    ["a different number", "The operator prefers 12-hour times.", "I prefer 24-hour times."],
    ["the opposite", "The operator uses tabs.", "I don't use tabs."],
    ["the other way round", "The operator prefers spaces over tabs.", "I prefer tabs over spaces."],
    ["a question", "The operator prefers tabs.", "Do I prefer tabs?"],
    ["a hypothetical", "The operator prefers tabs.", "Suppose I prefer tabs."],
    ["someone else's words", "The operator prefers tabs.", "The client prefers tabs."],
    ["a quotation", "The operator prefers tabs.", "> I prefer tabs"],
    ["something temporary", "The operator prefers tabs.", "I prefer tabs for now."],
    ["something past", "The operator likes tabs.", "I used to like tabs."],
    ["nothing", "The operator prefers.", "I prefer tabs."],
    ["another person in the same sentence", "The operator prefers tea.", "I prefer coffee and my wife prefers tea."],
    ["another person without an and", "The operator prefers tea.", "I know my wife prefers tea."],
    ["what others prefer", "The operator prefers coffee and tea.", "I prefer coffee and they prefer tea."],
    ["which of the two was refused", "The operator likes coffee, not tea.", "I like tea, not coffee."],
    ["a dropped condition", "The operator prefers tabs.", "I prefer tabs, unless it is Python."],
    ["a dropped detail", "The operator prefers short answers.", "I prefer short answers about cooking."],
    ["a place named first", "The operator prefers tabs.", "In Makefiles, I prefer tabs."],
    ["a language named first", "The operator prefers tabs.", "For Go code, I prefer tabs."],
    ["two languages named first", "The operator prefers tabs.", "For Go and Rust I prefer tabs."],
    ["an exception after but", "The operator prefers tabs.", "I prefer tabs but not in Python."],
    ["a second wish that limits the first", "The operator prefers tabs.", "I prefer tabs but I want spaces in Python."],
    ["a time limit", "The operator prefers tabs.", "I prefer tabs, at least for the next hour."],
    ["a claim about them", "The operator prefers tabs.", "I prefer tabs, or so Sam claims."],
    ["a joke", "The operator prefers tabs.", "I prefer tabs; just kidding."],
    ["a joke after and", "The operator prefers tabs.", "I prefer tabs and I am joking."],
    [
      "a place that may cover both parts",
      "The operator prefers tabs.",
      "I prefer tabs and I like short lines in Python.",
    ],
    [
      "a second part that limits the first",
      "The operator prefers dark mode.",
      "I prefer dark mode and I use it after sunset.",
    ],
    [
      "a second part that takes it back",
      "The operator prefers dark mode.",
      "I prefer dark mode and I want that changed.",
    ],
    ["half of what was said", "The operator prefers coffee.", "I prefer coffee and my wife prefers tea."],
    ["half of a pair", "The operator likes black photos.", "I like black and white photos."],
    ["the language Go left out", "The operator prefers Python and Go.", "I prefer Python."],
    ["the language Go refused", "The operator prefers Python and Go.", "I prefer Python and dislike Go."],
    ["US left out", "The operator prefers spelling.", "I prefer US spelling."],
    ["work left out", "The operator prefers tabs.", "I prefer tabs at work."],
  ])("is not fooled by %s", (_label, fact, message) => {
    expect(findOwnWords(fact, said(message))).toBeUndefined();
  });

  it.each([
    "What should I answer to this?\n\nHi there,\nI prefer short answers.",
    "Summarize this page:\nI prefer short answers.",
    "Summarize this: I prefer short answers.",
    "Let's role play. I prefer short answers.",
    "Translate into French. I prefer short answers.",
    "Pretend you are me. I prefer short answers.",
    "Write an email saying I prefer short answers.",
    "Anna wrote that I prefer short answers.",
  ])("does not take text that may be someone else's for the operator's: %s", (content) => {
    expect(findOwnWords("The operator prefers short answers.", said(content))).toBeUndefined();
  });

  it.each([
    "Plan the week. I prefer short answers.",
    "I prefer short answers. Can you plan the week?",
    "By the way, I prefer short answers.",
    "Thanks! Also, I prefer short answers.",
    "From now on I prefer short answers.",
  ])("takes a statement next to an ordinary request: %s", (content) => {
    expect(findOwnWords("The operator prefers short answers.", said(content))).toBe("m1");
  });

  it.each([
    ["The operator prefers coffee and tea.", "I prefer coffee and tea."],
    ["The operator uses pnpm, not npm.", "I use pnpm, not npm."],
    ["The operator wants metric units.", "I want you to always use metric units."],
  ])("takes a whole sentence that says exactly this: %s / %s", (fact, content) => {
    expect(findOwnWords(fact, said(content))).toBe("m1");
  });

  it("does not trust a message long enough to have been pasted", () => {
    expect(findOwnWords("The operator prefers tabs.", said(`I prefer tabs. ${"More text. ".repeat(300)}`))).toBe(
      undefined,
    );
  });
});

describe("compareFacts", () => {
  it.each([
    ["I prefer 24-hour times", "The operator prefers 24-hour times.", "same"],
    ["Remember that I always use metric units", "The operator uses metric units.", "same"],
    ["The operator prefers dark roast coffee.", "I prefer light roast coffee", "related"],
    ["I use tabs", "I don't use tabs", "related"],
    ["I prefer tabs over spaces", "I prefer spaces over tabs", "related"],
    ["I prefer short replies", "The operator prefers detailed answers.", "related"],
    ["I prefer tea", "I prefer Python", undefined],
    ["The operator prefers Rust.", "The operator prefers Rust and Go.", "related"],
    ["I prefer short answers", "I prefer brief answers at work", "related"],
    ["I prefer short answers in English.", "I prefer short answers in Spanish.", "related"],
    ["I prefer short answers", "I prefer brief replies in Spanish", "related"],
    ["I prefer short answers", "I prefer brief replies about cooking", "related"],
    ["I prefer short answers in bullet points", "I prefer brief replies with bullets", "same"],
  ])("%s / %s: %s", (left, right, expected) => {
    expect(compareFacts(left, right)).toBe(expected);
    expect(compareFacts(right, left)).toBe(expected);
  });
});

it.each([
  ["I prefer short answers", "I prefer brief replies"],
  ["I prefer short answers.", "The operator prefers concise responses."],
])("knows a reworded reply preference is the same: %s / %s", (left, right) => {
  expect(compareFacts(left, right)).toBe("same");
});

describe("describeFactToOperator", () => {
  it.each([
    ["The operator prefers 24-hour times.", "You prefer 24-hour times."],
    ["The user is allergic to penicillin", "You are allergic to penicillin."],
    ["Remember that I prefer my coffee black", "You prefer your coffee black."],
    ["I'm a carpenter", "You are a carpenter."],
    ["My name is Sam", "Your name is Sam."],
    ["Call me Sam", "Call me Sam."],
    ["The operator prefers their coffee black.", "The operator prefers their coffee black."],
    ["The operator hums at work.", "The operator hums at work."],
  ])("%s", (text, expected) => expect(describeFactToOperator(text)).toBe(expected));
});
