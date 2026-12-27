import { describe, expect, it } from "vitest";
import { showHiddenCharacters, withoutHiddenCharacters } from "./hidden-characters.js";

describe("characters nobody can see", () => {
  it.each([
    ["a control character", "\u0000", "[U+0000]"],
    ["a soft hyphen", "\u00ad", "[U+00AD]"],
    ["a space without width", "\u200b", "[U+200B]"],
    ["a joiner between Latin letters", "\u200d", "[U+200D]"],
    ["a direction mark", "\u200f", "[U+200F]"],
    ["a character that turns text around", "\u202e", "[U+202E]"],
    ["a word joiner", "\u2060", "[U+2060]"],
    ["an isolate", "\u2066", "[U+2066]"],
    ["a blank Hangul letter", "\u3164", "[U+3164]"],
    ["a variation selector after a Latin letter", "\ufe01", "[U+FE01]"],
    ["a byte order mark", "\ufeff", "[U+FEFF]"],
    ["a tag character", "\u{e0049}", "[U+E0049]"],
  ])("shows %s by its code, or leaves it out", (_name, character, code) => {
    expect(showHiddenCharacters(`Plant${character}them`)).toBe(`Plant${code}them`);
    expect(withoutHiddenCharacters(`Plant${character}them`)).toBe("Plantthem");
  });

  it("counts several in a row as hidden, also after a character that could have one", () => {
    expect(showHiddenCharacters("\u{1f600}\ufe01\u{e0101}\ufe02 ok")).toBe("\u{1f600}[U+FE01][U+E0101][U+FE02] ok");
    expect(withoutHiddenCharacters("\u0645\u200c\u200d\u200c\u062e")).toBe("\u0645\u062e");
  });

  it.each([
    ["line breaks and tabs", "Beans\t1\r\nPeas\n"],
    ["accents", "Zo\u00eb, Zoe\u0308"],
    ["a red heart, a keycap and a trade mark", "\u2764\ufe0f 1\ufe0f\u20e3 \u2122\ufe0f \u2139\ufe0f"],
    [
      "emoji made of several",
      "\u{1f469}\u200d\u{1f4bb} \u{1f469}\u{1f3fd}\u200d\u{1f33e} \u{1f3f3}\ufe0f\u200d\u{1f308}",
    ],
    ["Persian", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"],
    ["Hindi", "\u0915\u094d\u200d\u0937"],
    ["a Japanese name with its own form of a character", "\u845b\u{e0100}\u57ce"],
    ["Mongolian", "\u1820\u180b"],
    ["Hebrew", "\u05e9\u05dc\u05d5\u05dd"],
  ])("leaves %s alone", (_name, text) => {
    expect(showHiddenCharacters(text)).toBe(text);
    expect(withoutHiddenCharacters(text)).toBe(text);
  });
});
