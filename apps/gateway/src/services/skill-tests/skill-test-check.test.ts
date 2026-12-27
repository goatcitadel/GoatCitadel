import { describe, expect, it } from "vitest";
import { findMissingMentions } from "./skill-test-check.js";

const chars = (...codePoints: number[]) => String.fromCodePoint(...codePoints);

describe("what an answer must mention", () => {
  it("names each thing the answer leaves out, the way the test words it", () => {
    expect(
      findMissingMentions("Breaking changes are listed first.", ["breaking changes", "Upgrade Steps", "issue #12"]),
    ).toEqual(["Upgrade Steps", "issue #12"]);
    expect(findMissingMentions("Upgrade steps, then breaking changes.", ["breaking changes", "upgrade steps"])).toEqual(
      [],
    );
  });

  it("ignores case, line breaks and repeated spaces", () => {
    expect(findMissingMentions("BREAKING\n   changes", ["breaking changes"])).toEqual([]);
    expect(findMissingMentions("breaking changes", ["  Breaking   Changes  "])).toEqual([]);
    expect(findMissingMentions(`10${chars(0xa0)}km and 5${chars(0x202f)}kg`, ["10 km", "5 kg"])).toEqual([]);
  });

  it("treats letters written in another Unicode form as the same", () => {
    const composed = `caf${chars(0xe9)}`;
    const decomposed = `cafe${chars(0x301)}`;
    expect(findMissingMentions(`The ${composed} opens at 8.`, [decomposed])).toEqual([]);
    expect(findMissingMentions(`The ${decomposed} opens at 8.`, [composed])).toEqual([]);
    expect(findMissingMentions(`${chars(0xff36, 0xff11)} is out`, ["v1"])).toEqual([]);
  });

  it("treats curly and straight quotes as the same", () => {
    const answer = `Don${chars(0x2019)}t skip ${chars(0x201c)}Upgrade steps${chars(0x201d)}.`;
    expect(findMissingMentions(answer, ["don't skip", '"upgrade steps"'])).toEqual([]);
    expect(findMissingMentions(`don't skip "upgrade steps"`, [answer.slice(0, -1)])).toEqual([]);
  });

  it("treats every dash as the same", () => {
    const answer = `2019${chars(0x2013)}2024, up${chars(0x2011)}to${chars(0x2010)}date, ${chars(0x2212)}5 degrees, ${chars(0x2014)}force`;
    expect(findMissingMentions(answer, ["2019-2024", "up-to-date", "-5 degrees", "--force"])).toEqual([]);
  });

  it("looks past Markdown marks, inside a phrase too", () => {
    const answer = "Run `pnpm install`, then read the **breaking** changes, __upgrade__ steps and *the* _whole_ list.";
    expect(
      findMissingMentions(answer, ["run pnpm install", "breaking changes", "upgrade steps", "the whole list"]),
    ).toEqual([]);
    expect(findMissingMentions("read the breaking changes", ["the **breaking** changes"])).toEqual([]);
  });

  it("keeps the underscores of a name", () => {
    expect(findMissingMentions("Set max_tokens to 10.", ["max_tokens"])).toEqual([]);
    expect(findMissingMentions("Set maxtokens to 10.", ["max_tokens"])).toEqual(["max_tokens"]);
    expect(findMissingMentions("Open `src/__init__.py`.", ["__init__.py"])).toEqual([]);
  });

  it.each([
    ["_id", "Provide a name for the user."],
    ["_redirects", "Set up your redirects in the dashboard."],
    ["__init__.py", "Open the init.py file."],
    ["SELECT *", "Select only the columns you need."],
    ["--force", "This is a brute-force approach."],
    ["--check", "Run the type-check before you push."],
    ["--", "A well-known problem."],
    ["****", "No stars here."],
  ])("doesn't take other words for %s", (item, answer) => {
    expect(findMissingMentions(answer, [item])).toEqual([item]);
  });

  it.each([
    ["_id", "Every document has an `_id`."],
    ["SELECT *", "Avoid `SELECT *`, and count with `COUNT(*)`."],
    ["--force", "Push it with **--force** then."],
    ["--force", "The flag--force--is gone."],
    ["`max_tokens`", "Set max_tokens to 10."],
  ])("finds %s where the answer has it", (item, answer) => {
    expect(findMissingMentions(answer, [item])).toEqual([]);
  });

  it.each([
    ["max_tokens", "Set max\\_tokens to 10."],
    ["C#", "Use C\\# for it."],
    ["[TODO]", "Look for \\[TODO\\] in it."],
    ["C:\\_temp", "Clean C:\\_temp first."],
    ["changelog entry", "Add a [changelog](https://a.b/c) entry."],
    ["https://a.b/c", "Add a [changelog](https://a.b/c) entry."],
    ["Rust article", "Read the [Rust](https://a.b/Rust_(language)) article."],
    ["the max_tokens setting", "Change the [**max\\_tokens**](https://a.b/c) setting."],
    ["*.md files", "Only `*.md` files, never `*.txt`."],
    ["the __init__ file", "Open the **`__init__`** file."],
    ["the breaking changes", "Don`t skip the **breaking** changes."],
    ["please upgrade right now", "***Please** upgrade* **right *now***"],
    ["run npm ci then restart", "Run\n```\nnpm ci\n```\nthen restart."],
    ["请立即升级", "请**立即**升级。"],
  ])("reads the answer the way it is shown: %s", (item, answer) => {
    expect(findMissingMentions(answer, [item])).toEqual([]);
  });

  it.each([
    ["iade", "İade süresi 14 gündür."],
    ["iptal", "İptal için yazın."],
    ["ışık", "Işık yanıyor."],
    ["İade", "Ürün iade edilir."],
    ["IT team", "Ask the it team."],
    ["it team", "Ask the IT team."],
  ])("ignores case in a language with two letters I: %s", (item, answer) => {
    expect(findMissingMentions(answer, [item])).toEqual([]);
  });

  it("keeps two words apart that differ by such a letter", () => {
    expect(findMissingMentions("İlik nakli.", ["ılık"])).toEqual(["ılık"]);
  });

  it("ignores characters nobody can see", () => {
    expect(findMissingMentions(`up${chars(0xad)}grade ste${chars(0x200b)}ps`, ["upgrade steps"])).toEqual([]);
  });

  it("looks for an item made only of marks as it was typed", () => {
    expect(findMissingMentions("No stars here.", ["***"])).toEqual(["***"]);
    expect(findMissingMentions("Rated *** by guests.", ["***"])).toEqual([]);
  });

  it("reads a very long answer without stalling", () => {
    const answer = [
      `a${"_".repeat(200_000)}b ${"*".repeat(200_000)} ${"`_ ".repeat(100_000)}`,
      ...["[", "[a](", "[a](()", "[a", "*a ", "- ", "\\"].map((part) => part.repeat(50_000)),
      ...Array.from({ length: 1_000 }, (_, length) => "`".repeat(length)),
    ].join(" ");
    const startedAt = performance.now();
    expect(findMissingMentions(answer, ["never there"])).toEqual(["never there"]);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });
});
