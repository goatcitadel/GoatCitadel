import { describe, expect, it } from "vitest";
import {
  createIncrementalDisplayTextState,
  normalizeAssistantDisplayText,
  normalizeAssistantDisplayTextIncremental,
} from "./assistant-display-text";

/**
 * The incremental engine must be byte-identical to the from-scratch
 * normalizer at EVERY prefix of the stream, for every chunking of the input.
 * These corpus entries cover each construct the pipeline treats specially,
 * with a bias toward things that span lines, chunks, or region boundaries.
 */
const CORPUS: Array<{ name: string; content: string }> = [
  { name: "empty", content: "" },
  { name: "plain prose", content: "Hello there.\nThis is a plain answer with two lines.\n\nAnd a new paragraph." },
  {
    name: "fenced code with prose",
    content: "Before.\n\n```ts\nconst x = 1;\n\n\n\nconst y = 2;\n```\n\nAfter with `inline`.\n",
  },
  { name: "tilde fence, longer close", content: "a\n~~~~\ncode ~~~ not close\n~~~~~\nb\n" },
  { name: "same-line fence close", content: "x\n```inline fence```\ny\n" },
  { name: "indented fence", content: "p\n   ```\nindented code\n   ```\nq\n" },
  { name: "unterminated fence", content: "text\n```py\nstill open\nmore code" },
  { name: "fence chars inside text", content: "not `` a fence\n````\nfour\n````\ndone" },
  { name: "html comment inline", content: "keep <!-- drop this --> rest" },
  { name: "alternate HTML comment close", content: "keep\n<!-- private\n--!>after\nnext\n" },
  { name: "abrupt comment endings", content: "a<!-->visible --!> tail\nb<!--->after --> end" },
  { name: "html comment spanning lines", content: "keep\n<!-- drop\nacross\nlines --> tail\nend" },
  {
    name: "HTML comment with backticks spanning lines",
    content: "keep <!-- drop `code`\nmore hidden\n--> after\nnext\n",
  },
  { name: "unclosed HTML comment with backticks", content: "keep <!-- drop `code`\nmore hidden\nnever closed" },
  { name: "unterminated html comment", content: "keep\n<!-- swallowed from here\nnever closed" },
  { name: "nested comment multi-pass", content: "a<!<!-- inner -->-- outer -->b\nafter" },
  { name: "comment inside fence preserved", content: "```\n<!-- kept verbatim -->\n```\n" },
  { name: "script block", content: "before\n<script>\nalert(1)\n</script>\nafter" },
  { name: "script block unclosed", content: "before\n<script>\nalert(1)\nstill inside" },
  { name: "script case-insensitive close", content: "a\n<SCRIPT foo=1>\nbody\n</ScRiPt >\nz" },
  { name: "svg block", content: 'x<svg width="1"><rect/></svg>y\nnext line' },
  { name: "block element breaks", content: "<div>para</div><p>two</p>\n<ul><li>item</li></ul>" },
  { name: "br tags", content: "one<br>two<br/>three" },
  { name: "plain tags stripped", content: 'a <span class="x">b</span> c <em>d</em>' },
  { name: "inline HTML code", content: "Use `<details>` then <b>bold</b>.\nNext `<!-- literal -->`.\n" },
  { name: "multi-backtick inline code", content: "Use ``<script>`example</script>`` safely.\nDone.\n" },
  { name: "multiline inline code", content: "Use `<details>\ncontinued` after.\nNext.\n" },
  { name: "escaped inline opener", content: "Keep \\`<details>\\` and `<span>`.\nNext.\n" },
  { name: "inline code entities", content: "Show `&lt;details&gt;` and &lt;b&gt;bold&lt;/b&gt;.\n" },
  { name: "HTML block enclosing code", content: "Before <script>`bad()`</script> after.\nNext.\n" },
  { name: "inline shield collision", content: "Literal \u0000goat-code:0\u0000 and `<br>`.\n" },
  { name: "dangling tag at line end", content: "text <div unfinished\nnext line fine" },
  { name: "entities", content: "1 &lt; 2 &amp;&amp; 3 &gt; 2 &nbsp; &quot;q&quot; &#65; &#x42; &bogus;" },
  { name: "json unicode escapes", content: "alpha \\u0041\\u0042 beta \\u00e9 end" },
  { name: "escape decoding into fence chars", content: "\\u0060\\u0060\\u0060\ncode?\n\\u0060\\u0060\\u0060\n" },
  { name: "newline runs", content: "a\n\n\n\nb\n\n\n\n\n\nc\n\n\n" },
  { name: "leading and trailing whitespace", content: "\n\n  padded  \n\n" },
  { name: "indentation preserved", content: "- list\n    nested   code-ish\n\tTabbed\n  double  spaces  inside" },
  { name: "html only fallback", content: "<div><span></span></div>" },
  { name: "comment only fallback", content: "<!-- just a comment -->" },
  {
    // Entity-encoded openers only materialize after decodeBasicHtmlEntities
    // inside stripHtmlNoise; blocker detection must see the decoded line or
    // the opener's line is finalized separately from its closer.
    name: "entity-encoded script block",
    content: "before\n&lt;script&gt;\nalert(1)\n&lt;/script&gt;\nafter\n",
  },
  {
    name: "entity-encoded comment spanning lines",
    content: "keep\n&lt;!-- drop\nacross\nlines --&gt; tail\nend\n",
  },
  {
    name: "numeric-entity-encoded style opener",
    content: "a\n&#60;style&#62;\nbody { display: none }\n&#60;/style&#62;\nb\n",
  },
  {
    name: "kitchen sink",
    content:
      "Intro &amp; setup\n\n```html\n<script>kept()</script>\n<!-- kept -->\n```\n\n" +
      "Real <script>\ndropped()\n</script> prose <b>bold</b><br>break\n" +
      "<!-- gone\nacross -->\n\n\n\nTail \\u0058 done.\n",
  },
];

function chunkings(content: string): number[][] {
  const sizes: number[][] = [];
  // Char-by-char: every prefix is exercised.
  sizes.push(Array.from({ length: content.length }, () => 1));
  // Fixed chunks that split tokens at awkward places.
  for (const size of [2, 3, 7]) {
    const plan: number[] = [];
    let remaining = content.length;
    while (remaining > 0) {
      plan.push(Math.min(size, remaining));
      remaining -= Math.min(size, remaining);
    }
    sizes.push(plan);
  }
  // Deterministic pseudo-random chunking.
  let seed = 1234;
  const random = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  const plan: number[] = [];
  let remaining = content.length;
  while (remaining > 0) {
    const size = Math.min(remaining, 1 + Math.floor(random() * 9));
    plan.push(size);
    remaining -= size;
  }
  sizes.push(plan);
  return sizes;
}

describe("normalizeAssistantDisplayTextIncremental", () => {
  it("keeps visible text after either HTML comment terminator", () => {
    expect(normalizeAssistantDisplayText("a<!-- private --!>b<!-- private -->c")).toBe("abc");
    expect(normalizeAssistantDisplayText("a<!-->visible --!> tail")).toBe("avisible --!> tail");
  });

  for (const sample of CORPUS) {
    it(`matches the from-scratch normalizer at every prefix: ${sample.name}`, () => {
      for (const plan of chunkings(sample.content)) {
        const state = createIncrementalDisplayTextState();
        let streamed = "";
        for (const size of plan) {
          streamed = sample.content.slice(0, streamed.length + size);
          const incremental = normalizeAssistantDisplayTextIncremental(state, streamed);
          const fromScratch = normalizeAssistantDisplayText(streamed);
          expect(incremental, `prefix length ${streamed.length}`).toBe(fromScratch);
        }
      }
    });
  }

  // A line indented four or more spaces reads as a list or paragraph
  // continuation only beside the line above it; finalized alone it would parse
  // as indented code and keep its math unconverted.
  it.each([
    ["ordered-list continuation", "1. Item\n    where $x$ is the input\n"],
    ["nested bullet", "- a\n    - $x$ nested\n"],
    ["lazy paragraph continuation", "Intro line\n    \\(y\\) lazy continuation\n"],
    ["indented code after a blank line", "Text\n\n    $x$ code\n"],
    // A line indented 1-3 spaces, or a column-0 lazy line, can still sit
    // inside a list item: cut there and the tail loses the list context.
    ["loose bullet continuation paragraph", "- a\n\n  b\n\n    where $x$ is\n"],
    ["loose ordered continuation paragraph", "1. Item\n\n   Detail para.\n\n    Where $x$ is the input\n"],
    ["lazy list line before a blank", "- a\nlazy\n\n    where $x$ is\n"],
  ])("matches the from-scratch normalizer under indented continuations: %s", (_name, content) => {
    const lineByLine = content.split(/(?<=\n)/).map((line) => line.length);
    const charByChar = Array.from({ length: content.length }, () => 1);
    for (const plan of [charByChar, lineByLine]) {
      const state = createIncrementalDisplayTextState();
      let streamed = "";
      for (const size of plan) {
        streamed = content.slice(0, streamed.length + size);
        expect(normalizeAssistantDisplayTextIncremental(state, streamed), `prefix length ${streamed.length}`).toBe(
          normalizeAssistantDisplayText(streamed),
        );
      }
    }
  });

  it("keeps math in indented code shielded on both paths", () => {
    const content = "Text\n\n    $x$ code\n";
    const state = createIncrementalDisplayTextState();
    normalizeAssistantDisplayTextIncremental(state, "Text\n\n");
    expect(normalizeAssistantDisplayText(content)).toContain("    $x$ code");
    expect(normalizeAssistantDisplayTextIncremental(state, content)).toBe(normalizeAssistantDisplayText(content));
  });

  it("self-heals on a non-append delta (edit / retry / shrink)", () => {
    const state = createIncrementalDisplayTextState();
    normalizeAssistantDisplayTextIncremental(state, "first answer\n\nwith <b>tags</b> and more\n");
    // Divergent replacement.
    expect(normalizeAssistantDisplayTextIncremental(state, "second try &amp; body")).toBe(
      normalizeAssistantDisplayText("second try &amp; body"),
    );
    // Shrink.
    expect(normalizeAssistantDisplayTextIncremental(state, "sec")).toBe(normalizeAssistantDisplayText("sec"));
  });

  it("does not rescan finalized prose on append", () => {
    const state = createIncrementalDisplayTextState();
    const first = "para one line one\npara one line two\n\npara two\n";
    normalizeAssistantDisplayTextIncremental(state, first);
    normalizeAssistantDisplayTextIncremental(state, `${first}tail grows`);
    // The second walk resumed at the end of the previously scanned lines,
    // not from index 0.
    expect(state.lastWalkStart).toBe(first.length);
    // And the finalized prefix was consumed, so the recomputed tail excludes it.
    // The last completed line stays in the tail: the next line may continue it.
    expect(state.consumedEnd).toBe(first.length - "para two\n".length);
  });

  it("detects a JSON escape split across pushes via the boundary window", () => {
    const state = createIncrementalDisplayTextState();
    // Escape-free stream keeps the fast path (no full-string rescan).
    normalizeAssistantDisplayTextIncremental(state, "plain ");
    expect(state.rawEscapeFree).toBe(true);
    // The escape token arrives split across two pushes: "\\u00" then "41".
    normalizeAssistantDisplayTextIncremental(state, "plain \\u00");
    expect(state.rawEscapeFree).toBe(true);
    const decodedResult = normalizeAssistantDisplayTextIncremental(state, "plain \\u0041 end");
    expect(state.rawEscapeFree).toBe(false);
    expect(decodedResult).toBe(normalizeAssistantDisplayText("plain \\u0041 end"));
    expect(decodedResult).toContain("plain A end");
  });

  it("keeps equivalence while finalization is blocked by an unclosed block element", () => {
    const state = createIncrementalDisplayTextState();
    // Cuts land only at a column-0 line after a blank one, so the parts are paragraphs.
    const parts = ["safe intro\n", "\n", "<script>\n", "inside\n", "</script>\n", "\n", "outro line\n", "more after\n"];
    let streamed = "";
    for (const part of parts) {
      streamed += part;
      expect(normalizeAssistantDisplayTextIncremental(state, streamed)).toBe(normalizeAssistantDisplayText(streamed));
    }
    // The safe intro was finalized before the blocker arrived.
    expect(state.consumedEnd).toBeGreaterThanOrEqual("safe intro\n".length);
  });

  it.each([
    ["raw script block", "intro\n\n<script>\nbody()\n</script>\n"],
    ["raw comment block", "intro\n\n<!-- note\nspanning -->\n"],
    ["entity-encoded script block", "intro\n\n&lt;script&gt;\nbody()\n&lt;/script&gt;\n"],
    ["entity-encoded comment block", "intro\n\n&lt;!-- note\nspanning --&gt;\n"],
    ["inline open+close on one line", "intro\n\n<script>x()</script> same line\n"],
    ["nested multi-pass comment", "intro\n\na<!<!-- inner -->-- outer -->b\n"],
    // RAW_HTML_BLOCK_RE tolerates whitespace (including newlines) between the
    // closing tag name and its `>`: the terminator arriving on a later line
    // must still resume finalization.
    ["raw closing tag split before >", "intro\n\n<script>\nbody()\n</script\n>\nrest\n"],
    ["encoded closing tag split before >", "intro\n\n&lt;script&gt;\nbody()\n&lt;/script\n&gt;\nrest\n"],
  ])("resumes prefix finalization after a closed blocker: %s", (_name, blocked) => {
    const state = createIncrementalDisplayTextState();
    const followUp = "\nlater prose line one\n\nlater prose line two\n";
    const full = blocked + followUp;
    // Stream in small chunks; equivalence must hold throughout.
    let streamed = "";
    while (streamed.length < full.length) {
      streamed = full.slice(0, streamed.length + 3);
      expect(normalizeAssistantDisplayTextIncremental(state, streamed)).toBe(normalizeAssistantDisplayText(streamed));
    }
    // The blocked region closed, so finalization resumed: the consumed prefix
    // advanced past the whole blocked construct instead of anchoring the
    // mutable tail at the opener for the rest of the stream. Only the last
    // paragraph stays in the tail, since the next line may continue it.
    expect(state.textBlocked).toBe(false);
    expect(state.consumedEnd).toBe(full.length - "later prose line two\n".length);
  });

  it("stays blocked (and correct) while a block element never closes", () => {
    const state = createIncrementalDisplayTextState();
    const full = "intro\n\n<script>\nnever closes\nmore inside\n";
    let streamed = "";
    while (streamed.length < full.length) {
      streamed = full.slice(0, streamed.length + 4);
      expect(normalizeAssistantDisplayTextIncremental(state, streamed)).toBe(normalizeAssistantDisplayText(streamed));
    }
    expect(state.textBlocked).toBe(true);
    // Only the pre-blocker prefix was consumed.
    expect(state.consumedEnd).toBe("intro\n\n".length);
  });

  // Each push must match from scratch, line by line, char by char and in 3-char chunks.
  function expectEquivalentStream(content: string) {
    const plans = [
      content.split(/(?<=\n)/).map((line) => line.length),
      Array.from({ length: content.length }, () => 1),
      chunkings(content)[2]!,
    ];
    for (const plan of plans) {
      const state = createIncrementalDisplayTextState();
      let streamed = "";
      for (const size of plan) {
        streamed = content.slice(0, streamed.length + size);
        expect(normalizeAssistantDisplayTextIncremental(state, streamed), `prefix ${JSON.stringify(streamed)}`).toBe(
          normalizeAssistantDisplayText(streamed),
        );
      }
    }
  }

  // A block that runs across blank lines keeps every later line inside it, and code lines indented four spaces are
  // not code there: a cut inside one would let the tail parse that line as code and leave its math unconverted.
  it.each([
    ["column-0 line inside an open $$ block", "$$\n\nfoo\n\n    \\(x\\) a\n"],
    ["column-0 line inside an open <? block", "<?\n\nfoo\n\n    \\(x\\) a\n"],
    ["entity-encoded <? block", "&lt;?\n\nfoo\n\n    \\(x\\) a\n"],
    ["$$ block opened in a list item", "- $$\n\nfoo\n\n    \\(x\\) a\n"],
    ["unclosed tag left as an HTML block", "<pre <\n\nfoo\n\n    \\(x\\) a\n"],
    ["$$ block after a closed comment", "intro\n\n<!-- c -->\n$$\n\nfoo\n\n    \\(x\\) a\n"],
  ])("matches the from-scratch normalizer inside a block spanning blank lines: %s", (_name, content) => {
    expectEquivalentStream(content);
  });

  it.each([
    ["indented code with a blank line inside", "Text\n\n    $x$ one\n\n    \\(y\\) two\n    $z$ three\nAfter $w$\n"],
    ["tab-indented code", "Text\n\n\t$x$ one\n  \t\\(y\\) two\n"],
    ["code after a list closed by a column-0 paragraph", "- a\n\nPara\n\n    $x$ code\n    \\(y\\) more\n"],
    ["list continuation, not code", "- a\n\n    $x$ continuation\n    \\(y\\) more\n"],
    ["footnote continuation, not code", "[^1]: note\n\n    $x$ continuation\n    \\(y\\) more\n"],
    ["blockquote then indented line", "> quote\n\n    $x$ code\n    \\(y\\) more\n"],
    ["tag that strips to an indented line in a list", "- a\n\n<b></b>    $x$ is\n"],
    ["tag that strips to a list marker", "Text\n\n<b></b>- $x$ item\n\n    \\(y\\) continuation\n"],
    ["br splitting a line into a list", "Text\n\nlead<br>- $x$ item\n\n    \\(y\\) continuation\n"],
    ["code line holding backticks", "Text\n\n    `a` $x$\n    \\(y\\) more\n"],
    ["code line opening a comment", "Text\n\n    <!-- $x$\n    \\(y\\) -->\n    $z$\n"],
    ["code then lazy paragraph", "Text\n\n    $x$ code\nPara $y$\n    \\(z\\) lazy\n"],
    ["ordered list after code", "Text\n\n    $x$ code\n\n1. item\n\n    \\(y\\) continuation\n"],
  ])("matches the from-scratch normalizer around indented code: %s", (_name, content) => {
    expectEquivalentStream(content);
  });

  it("matches the from-scratch normalizer over mixed block structure", () => {
    const fragments = [
      "",
      "",
      "Text $a$",
      "- a \\(b\\)",
      "1. b",
      "> q $c$",
      "[^1]: n",
      "    $x$ code",
      "\t\\(y\\) tab",
      "  \\(z\\) two",
      "$$",
      "<?",
      "&lt;?",
      "<b></b>    $w$",
      "lead<br>- $v$",
      "    `a` $x$",
      "<!-- c $x$",
      "--> e \\(f\\)",
      "<script>",
      "</script>",
      "```",
      "Para \\(p\\)",
    ];
    let seed = 99;
    const random = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    for (let doc = 0; doc < 300; doc += 1) {
      const lines = Array.from({ length: 2 + Math.floor(random() * 8) }, () => {
        return fragments[Math.floor(random() * fragments.length)]!;
      });
      const content = `${lines.join("\n")}\n`;
      const state = createIncrementalDisplayTextState();
      let streamed = "";
      for (const line of content.split(/(?<=\n)/)) {
        streamed += line;
        expect(normalizeAssistantDisplayTextIncremental(state, streamed), JSON.stringify(streamed)).toBe(
          normalizeAssistantDisplayText(streamed),
        );
      }
    }
  });

  it("reads a first line indented by spaces and a tab as code", () => {
    // The outer trim drops the indent; the math stays as written because the parser read the line as code.
    expect(normalizeAssistantDisplayText("  \t\\(y\\) code\n")).toBe("\\(y\\) code");
    expect(normalizeAssistantDisplayText("Text\n\n  \t\\(y\\) code\n")).toContain("  \t\\(y\\) code");
  });

  it("does not re-normalize a long indented code block on every chunk", () => {
    const lines = Array.from({ length: 500 }, (_, index) => `    const value${index} = compute($x$, ${index});\n`);
    const intro = "Here is the listing:\n\n";
    const longest = Math.max(...lines.map((line) => line.length));
    const state = createIncrementalDisplayTextState();
    let streamed = intro;
    normalizeAssistantDisplayTextIncremental(state, streamed);
    let largestTail = 0;
    for (const line of lines) {
      for (const part of [line.slice(0, 10), line.slice(10)]) {
        streamed += part;
        normalizeAssistantDisplayTextIncremental(state, streamed);
        largestTail = Math.max(largestTail, streamed.length - state.consumedEnd);
      }
    }
    // The mutable tail never holds more than the last completed line and the one still arriving.
    expect(largestTail).toBeLessThanOrEqual(2 * longest);
    expect(normalizeAssistantDisplayTextIncremental(state, streamed)).toBe(normalizeAssistantDisplayText(streamed));
  });
});
