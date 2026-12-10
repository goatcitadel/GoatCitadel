import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractVoiceReplyTags, hideVoiceReplyTags, VOICE_REPLY_TAGGED_HINT } from "./voice-reply-tags.js";

describe("extractVoiceReplyTags", () => {
  it("leaves an untagged reply alone", () => {
    expect(extractVoiceReplyTags("Here is the plan.")).toEqual({ text: "Here is the plan.", tagged: false });
  });

  it("strips tts markers from the delivered text", () => {
    expect(extractVoiceReplyTags("[[tts]] Dinner is at seven.")).toEqual({
      text: "Dinner is at seven.",
      tagged: true,
    });
    expect(extractVoiceReplyTags("Dinner is at seven. [[ TTS ]]")).toEqual({
      text: "Dinner is at seven.",
      tagged: true,
    });
    expect(extractVoiceReplyTags("Dinner [[tts]] is at seven.").text).toBe("Dinner is at seven.");
  });

  it("speaks a tts text block without showing it", () => {
    expect(
      extractVoiceReplyTags("Table below.\n\n| a | b |\n\n[[tts:text]]Two rows, both green.[[/tts:text]]"),
    ).toEqual({ text: "Table below.\n\n| a | b |", tagged: true, spoken: "Two rows, both green." });
  });

  it("ignores markers inside code", () => {
    const fenced = "Use it like this:\n\n```\n[[tts]] hello\n```";
    expect(extractVoiceReplyTags(fenced)).toEqual({ text: fenced, tagged: false });
    const inline = "Write `[[tts]]` to have a reply read aloud.";
    expect(extractVoiceReplyTags(inline)).toEqual({ text: inline, tagged: false });
  });

  it("keeps both tag forms inside equal-length backtick runs", () => {
    const inline = "Use ``[[tts]] and `[[tts:text]]literal[[/tts:text]]`` here.";
    expect(extractVoiceReplyTags(inline)).toEqual({ text: inline, tagged: false });
    expect(hideVoiceReplyTags(inline + " [[tts]]")).toBe(inline);
    expect(hideVoiceReplyTags("Start ``unclosed ``` [[tts]]")).toBe("Start ``unclosed ```");
  });

  it("ignores markers inside tilde fences and indented code blocks", () => {
    const tilde = "Example:\n\n~~~text\n[[tts:text]]Keep this literal.[[/tts:text]]\n~~~";
    expect(extractVoiceReplyTags(tilde)).toEqual({ text: tilde, tagged: false });
    const indented = "Example:\n\n    [[tts:text]]Keep this literal.[[/tts:text]]\n    [[tts]]\n\nDone.";
    expect(extractVoiceReplyTags(indented)).toEqual({ text: indented, tagged: false });
    const tabbed = "\t[[tts]] literal";
    expect(extractVoiceReplyTags(tabbed)).toEqual({ text: tabbed, tagged: false });
    expect(hideVoiceReplyTags(tilde)).toBe(tilde);
  });

  it("keeps spoken words hidden between escaped backticks", () => {
    const escaped = "\\`";
    const reply = "Use " + escaped + "[[tts:text]]Hidden words.[[/tts:text]]" + escaped + " literally.";
    expect(hideVoiceReplyTags(reply)).toBe("Use " + escaped + escaped + " literally.");
    expect(extractVoiceReplyTags(reply).spoken).toBe("Hidden words.");
    const slashPair = "\\\\";
    const inline = "Use " + slashPair + "`[[tts]]` as code.";
    expect(extractVoiceReplyTags(inline)).toEqual({ text: inline, tagged: false });
    const afterEscape = "Use " + escaped + "`[[tts]]` as code.";
    expect(extractVoiceReplyTags(afterEscape)).toEqual({ text: afterEscape, tagged: false });
  });

  it("respects CRLF in indented blocks and between paragraphs", () => {
    const indented = "Example:\r\n\r\n    [[tts]] literal";
    expect(extractVoiceReplyTags(indented)).toEqual({ text: indented, tagged: false });
    const paragraphs = "Use `[[tts]] first\r\n\r\nThen a ` delimiter.";
    expect(extractVoiceReplyTags(paragraphs)).toEqual({
      text: "Use `first\r\n\r\nThen a ` delimiter.",
      tagged: true,
    });
  });

  it("reads a real marker after triple-backtick inline code at the start of a line", () => {
    const inline = "```[[tts]] example```";
    expect(extractVoiceReplyTags(inline + " [[tts]]")).toEqual({ text: inline, tagged: true });
    expect(hideVoiceReplyTags("Before.\n  " + inline + " [[tts]]")).toBe("Before.\n  " + inline);
    const fenced = "```md\r\n[[tts]] literal\r\n```";
    expect(extractVoiceReplyTags(fenced + "\r\n[[tts]]").text).toBe(fenced);
  });

  it("preserves literal tags in Markdown containers and mixed indentation", () => {
    const quote = "> ~~~\n> [[tts]]\n> ~~~";
    const list = "- Example\n\n      [[tts:text]]literal[[/tts:text]]";
    const tab = " \t[[tts]] literal";
    for (const code of [quote, list, tab]) {
      expect(extractVoiceReplyTags(code)).toEqual({ text: code, tagged: false });
      expect(hideVoiceReplyTags(code + "\n\n[[tts]]")).toBe(code);
    }
  });

  it.each(["\n", "\r\n", "\r"])("cleans up blank lines using %j without changing line endings", (lineBreak) => {
    const gap = lineBreak.repeat(2);
    const reply = `Before${gap}[[tts]]${gap}After`;
    expect(extractVoiceReplyTags(reply).text).toBe(`Before${gap}After`);
  });

  it("preserves both tag forms inside code in a Markdown image description", () => {
    const image = "![`[[tts]]` and ``[[tts:text]]literal[[/tts:text]]``](image.png)";
    expect(extractVoiceReplyTags(image)).toEqual({ text: image, tagged: false });
    expect(hideVoiceReplyTags(image + " [[tts]]")).toBe(image);
  });

  it("keeps unrelated blank lines when collapsing a tag-created gap", () => {
    const preserved = "<pre>a\n\n\nb</pre>";
    expect(extractVoiceReplyTags(preserved + "\n[[tts]]").text).toBe(preserved);
    const reply = preserved + "\n\nBefore\n\n[[tts]]\n\nAfter";
    expect(hideVoiceReplyTags(reply)).toBe(preserved + "\n\nBefore\n\nAfter");
  });

  it("preserves a literal private-use tag-gap character", () => {
    expect(hideVoiceReplyTags("Before\uE002 [[tts]]after")).toBe("Before\uE002 after");
  });

  it("keeps completed inline HTML, links, and reference definitions intact in a preview", () => {
    const prefix = '<b>hello</b> and [link](https://example.test/).\n\n[ref]: /url "title"\n\nSee [ref]. ';
    expect(hideVoiceReplyTags(prefix + "[[tts]]", { streaming: true })).toBe(prefix);
  });

  it("preserves repeated inline code spans on the streaming tail", () => {
    const code = "See " + "`[[tts]]` ".repeat(200) + "here.";
    expect(hideVoiceReplyTags(code, { streaming: true })).toBe(code);
  });

  it("keeps leading code indentation when removing surrounding tag whitespace", () => {
    const indented = "    example";
    const fenced = "  ```\n  example\n  ```";
    for (const code of [indented, fenced]) {
      expect(extractVoiceReplyTags(code + "\n\n[[tts]]").text).toBe(code);
      expect(hideVoiceReplyTags(code + "\n\n[[tts]]")).toBe(code);
    }
  });

  it("keeps a longer fence open past a shorter inner fence", () => {
    const nested = "Example:\n````\n```\n[[tts:text]]literal[[/tts:text]]\n````";
    expect(extractVoiceReplyTags(nested)).toEqual({ text: nested, tagged: false });
    expect(extractVoiceReplyTags("````md\n```\n````\n\nDone. [[tts]]").text).toBe("````md\n```\n````\n\nDone.");
    const sameLine = "Write ```[[tts]]``` to mark a reply.";
    expect(extractVoiceReplyTags(sameLine)).toEqual({ text: sameLine, tagged: false });
  });

  it("still reads a tag in a paragraph that follows indented code", () => {
    expect(extractVoiceReplyTags("Run:\n\n    make\n\nThat builds it. [[tts]]")).toEqual({
      text: "Run:\n\n    make\n\nThat builds it.",
      tagged: true,
    });
  });

  it("preserves literal private-use slots and protects code in the same reply", () => {
    const literal = "\uE0000\uE001";
    const visible = literal + " Use `[[tts]]`.";
    expect(extractVoiceReplyTags(visible + " [[tts]]")).toEqual({ text: visible, tagged: true });
    expect(hideVoiceReplyTags(visible + " [[tts]]")).toBe(visible);
  });

  it("keeps code indentation and Markdown line breaks in a tagged reply", () => {
    const reply = "Line one  \nLine two\n\n```py\ndef f():\n    return 1\n```\n[[tts]]";
    expect(extractVoiceReplyTags(reply).text).toBe("Line one  \nLine two\n\n```py\ndef f():\n    return 1\n```");
  });

  it("reads a spoken block that contains code", () => {
    expect(extractVoiceReplyTags("[[tts:text]]Run `ls` now.[[/tts:text]] Done.")).toEqual({
      text: "Done.",
      tagged: true,
      spoken: "Run `ls` now.",
    });
  });

  it("reads every spoken block, in order", () => {
    expect(extractVoiceReplyTags("Hi.[[tts:text]]One.[[/tts:text]] [[tts:text]]Two.[[/tts:text]]")).toEqual({
      text: "Hi.",
      tagged: true,
      spoken: "One. Two.",
    });
  });

  it("shows the spoken words when nothing else is left to show", () => {
    expect(extractVoiceReplyTags("[[tts:text]]Pasta tonight.[[/tts:text]]")).toEqual({
      text: "Pasta tonight.",
      tagged: true,
      spoken: "Pasta tonight.",
    });
  });

  it("treats a spoken block the model never closed as spoken to the end", () => {
    expect(extractVoiceReplyTags("Pasta tonight. [[tts:text]]We're having pasta.")).toEqual({
      text: "Pasta tonight.",
      tagged: true,
      spoken: "We're having pasta.",
    });
  });
});

describe("VOICE_REPLY_TAGGED_HINT", () => {
  it("tells the model both forms", () => {
    expect(VOICE_REPLY_TAGGED_HINT).toContain("[[tts]]");
    expect(VOICE_REPLY_TAGGED_HINT).toContain("[[tts:text]]");
  });
});

describe("hideVoiceReplyTags", () => {
  it("returns an untagged reply unchanged", () => {
    const reply = "Use `[[tts]]` to mark a reply. See [[Home]].";
    expect(hideVoiceReplyTags(reply)).toBe(reply);
  });

  it("shows the reply without its tags or hidden words", () => {
    expect(hideVoiceReplyTags("[[tts]] Pasta tonight. [[tts:text]]We're having pasta.[[/tts:text]]")).toBe(
      "Pasta tonight.",
    );
  });

  it("keeps a spoken-only reply hidden when streaming finishes", () => {
    const reply = "[[tts:text]]Hidden words.[[/tts:text]]";
    expect(hideVoiceReplyTags(reply, { streaming: true })).toBe("");
    expect(hideVoiceReplyTags(reply)).toBe("");
    expect(extractVoiceReplyTags(reply).spoken).toBe("Hidden words.");
  });

  it("hides a tag still arriving at the end of a streaming reply", () => {
    expect(hideVoiceReplyTags("Pasta tonight. [[tt", { streaming: true })).toBe("Pasta tonight. ");
    expect(hideVoiceReplyTags("Pasta tonight. [[tts:text]]We're hav", { streaming: true })).toBe("Pasta tonight. ");
    expect(hideVoiceReplyTags("Pasta tonight. [[tt")).toBe("Pasta tonight. [[tt");
  });

  it("renders ordinary inline code at the streaming tail even after a voice tag", () => {
    expect(hideVoiceReplyTags("[[tts]] Use `code`", { streaming: true })).toBe("Use `code`");
    expect(hideVoiceReplyTags("[[tts]] Use `arr[0]`", { streaming: true })).toBe("Use `arr[0]`");
    expect(hideVoiceReplyTags("[[tts]] Use `[[Home]]`", { streaming: true })).toBe("Use `[[Home]]`");
  });

  it("holds unfinished inline code until the closing run is known", () => {
    expect(hideVoiceReplyTags("Use `[[tts]] hello", { streaming: true })).toBe("Use `");
    expect(hideVoiceReplyTags("Use `[[tts]] hello`", { streaming: true })).toBe("Use `");
    expect(hideVoiceReplyTags("Use `[[tts]] hello`.", { streaming: true })).toBe("Use `[[tts]] hello`.");
    expect(hideVoiceReplyTags("Use `[[tts]] hello`")).toBe("Use `[[tts]] hello`");
  });

  it.each([
    "```[[tts]] example``` [[tts]]",
    "Before.\n  ```[[tts]] example``` [[tts]]",
    "Before.\n  ```md\n[[tts]] literal\n```\n[[tts]]",
    "Use \\`[[tts:text]]Hidden[[/tts:text]]\\`.",
    "Use \\``[[tts]]` as code.",
    "Use `[[tts]] first\r\n\r\nThen a ` delimiter.",
    "Use `[[tts]] hello`.",
    "Use ``[[tts:text]]hidden[[/tts:text]] `like this``.",
    "Use `[[tts]] hello`` pending`.",
    "Use `[[tts]] hello\n\nAnother paragraph.",
    "A stray [[/tts:text]] followed by [[tts]] a marker.",
    "A stray [[/tts:text]][[tts]] remains visible.",
    "> ~~~\n> [[tts]]\n> ~~~\n\n[[tts]]",
    "> ``\n> [[tts:text]]",
    "``[[tts]]\n  ```example```",
    "# `\n```",
    "\\\\`\n> ```example```",
    "    ```[[tts]] literal\n\n[[tts]]",
    "Use ``literal `[[tts]]` inside``.",
    "<https://example.com/`[[tts]]`x>",
    "Use <custom+scheme:path/`[[tts]]`x> here.",
    "[x](`[[tts]]`x)",
    "[x](<relative/`[[tts]]`x>)",
    '[x](foo "`[[tts]]`x")',
    "[x](foo(bar/`[[tts]]`x)y)",
    "![x](`[[tts]]`x)",
    "![nested [x](go)](<relative/`[[tts]]`x>)",
    '[x]: /url "`[[tts]]`x"',
    '[x]: /url "`[[tts]]`x"\n\n[x]',
    '[x]: /url "`[[tts]]`x"invalid',
    "Use [x].\n\n[x]: /url '`[[tts]]`x'",
    "[x](foo](`[[tts]]`x))",
    "![x](foo](`[[tts]]`x))",
    "[x](foo](`[[tts]]`x)) then [[tts]]",
    'See <span title="`[[tts]]`x">word</span>',
    "See <span title='`[[tts:text]]literal[[/tts:text]]`x'>word</span>",
    "Look <!-- `[[tts]]`comment --> here.",
    "![`[[tts]]` and ``[[tts:text]]literal[[/tts:text]]``](image.png) [[tts]]",
    "See [[Home]] and arr[[0]] here.",
    "[[tts]] Pasta tonight. Then [[tts]] more\n\n[[tts:text]]We're having pasta.[[/tts:text]] Done.",
    "Code:\n\n```\nx = [[1]]\n    y\n```\n[[tts]]",
  ])("only ever grows while %j streams in", (reply) => {
    let shown = "";
    for (let end = 1; end <= reply.length; end += 1) {
      const next = hideVoiceReplyTags(reply.slice(0, end), { streaming: true });
      expect(next.startsWith(shown), `at ${end}: ${JSON.stringify(shown)} -> ${JSON.stringify(next)}`).toBe(true);
      shown = next;
    }
  });
});

/** Every module and package the contracts barrel loads at runtime, following its relative imports and re-exports. */
function collectBarrelRuntimeGraph(): { modules: Set<string>; packages: Set<string> } {
  const modules = new Set<string>();
  const packages = new Set<string>();
  const pending = ["index.ts"];
  // Type-only imports and re-exports are erased, so only value imports count.
  const valueImport = /^\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\sfrom\s*)?["']([^"']+)["']/gmu;
  while (pending.length > 0) {
    const moduleName = pending.pop()!;
    if (modules.has(moduleName)) continue;
    modules.add(moduleName);
    const source = readFileSync(new URL(`./${moduleName}`, import.meta.url), "utf8");
    for (const [, specifier = ""] of source.matchAll(valueImport)) {
      if (specifier.startsWith("./")) pending.push(specifier.slice(2).replace(/\.js$/u, ".ts"));
      else packages.add(specifier);
    }
  }
  return { modules, packages };
}

describe("contracts barrel", () => {
  // The barrel reaches Mission Control's startup JavaScript; the Markdown parser behind
  // spoken-reply tags (about 15 KB gzipped) must load only through the subpath.
  it("keeps voice-reply-tags and its Markdown parser out of the barrel", async () => {
    const { modules, packages } = collectBarrelRuntimeGraph();
    expect(modules.size).toBeGreaterThan(50);
    expect(modules.has("voice-reply-tags.ts")).toBe(false);
    expect([...packages].filter((name) => /^(?:mdast-util-from-markdown|micromark)/u.test(name))).toEqual([]);
    const barrel: Record<string, unknown> = await import("./index.js");
    expect(barrel.hideVoiceReplyTags).toBeUndefined();
    expect(barrel.extractVoiceReplyTags).toBeUndefined();
    expect(barrel.VOICE_REPLY_TAGGED_HINT).toBeUndefined();
  }, 15_000); // A cold transform of the full barrel can pass the 5 s default on Windows CI.
});
