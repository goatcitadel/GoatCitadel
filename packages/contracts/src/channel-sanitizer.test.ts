import { describe, expect, it } from "vitest";
import { sanitizeChannelOutboundMessage } from "./channel-sanitizer.js";

describe("sanitizeChannelOutboundMessage", () => {
  it("removes angle and bracket internal markup blocks", () => {
    const result = sanitizeChannelOutboundMessage(
      'Visible <thinking data-kind="x">secret</thinking> [tool_call id=1]hidden[/tool_call] done',
    );

    expect(result.message).toBe("Visible   done");
    expect(result.removedBlockCount).toBe(2);
  });

  it.each(["<THINK>outer<think>inner</think>hidden</THINK>", "[THINK]outer[think]inner[/think]hidden[/THINK]"])(
    "removes nested internal markup without shifting Unicode offsets",
    (block) => {
      const prefix = "İ".repeat(10);
      expect(sanitizeChannelOutboundMessage(prefix + block + "visible")).toMatchObject({
        message: prefix + "visible",
        removedBlockCount: 1,
      });
    },
  );

  it("keeps the message within a limit smaller than the truncation marker", () => {
    expect(sanitizeChannelOutboundMessage("abcdefghijklmnopqrstuvwxyz", { maxLength: 10 })).toMatchObject({
      message: "abcdefghij",
      truncated: true,
    });
  });

  it.each([
    "<THINK>outer<think>inner</think>hidden</THINK>",
    "[THINK]outer[think]inner[/think]hidden[/THINK]",
    "<think>[analysis]private[/analysis]tail</think>",
    "<think><!--internal </think> -->private</think>",
    "<think><!-- example </think> -->private</think>",
    "[analysis]<!--thinking [/analysis] -->private[/analysis]",
  ])("preserves Unicode text on both sides of a nested private block", (block) => {
    expect(sanitizeChannelOutboundMessage("İstanbul " + block + "visible")).toMatchObject({
      message: "İstanbul visible",
      removedBlockCount: 1,
    });
  });

  it.each([
    "<think>outer<THINK>private</THINK>tail",
    "[analysis]outer[analysis id=1]private[/analysis]tail",
    "<tool_result>private",
    "[internal_trace]private",
    "<thinking>[tool_call]private[/tool_call]tail",
    "<think>[analysis]private</think>tail",
    "<think><analysis>private</think>tail",
    "[think][analysis]private[/think]tail",
    "[analysis id=1](private)",
    "<think><!--internal private</think>tail",
    "<think><!--internal </think> -->tail",
    "<!--internal <think>private -->hidden</think>tail",
    "<think <think>private</think>tail",
    "<!--internal private",
  ])("withholds the rest of an unclosed private block %s", (block) => {
    expect(sanitizeChannelOutboundMessage("Public. " + block)).toMatchObject({
      message: "Public.",
      removedBlockCount: 1,
    });
  });

  it("keeps ordinary text and counts a trailing unfinished block after a complete one", () => {
    const text = "İ <thinkable> [analysis_notes] <!-- public note";
    expect(sanitizeChannelOutboundMessage(text)).toMatchObject({ message: text, removedBlockCount: 0 });
    expect(sanitizeChannelOutboundMessage("<think>first</think>ok <think>second")).toMatchObject({
      message: "ok",
      removedBlockCount: 2,
    });
  });

  it.each(["analysis notes", "analysis", "THINK", "tool_result", "internal_reasoning"])(
    "preserves Markdown links with the label %s",
    (label) => {
      const text = `See [${label}](https://example.test/report) for details.`;
      expect(sanitizeChannelOutboundMessage(text)).toMatchObject({ message: text, removedBlockCount: 0 });
    },
  );

  it.each([
    "<anal<think>x</think>ysis>private</analysis>",
    "[anal[think]x[/think]ysis]private[/analysis]",
    "<TH[tool_call]x[/tool_call]INK data-id=1>private</think>",
    "[tool_<think>x</think>result id=1]private[/tool_result]",
    "<a<think>x</think>nal[think]x[/think]ysis>private</analysis>",
    "<th<think>x</think>ink>private</think>",
    "<!--in<think>x</think>ternal private -->",
    "<!--" + " ".repeat(64) + "in<think>x</think>ternal private -->",
    "<<think>x</think>!--" + " ".repeat(64) + "thinking private -->",
    "<an<th<think>x</think>ink>private</think>alysis>private</analysis>",
  ])("strips a private opener assembled across removed spans in %s", (block) => {
    expect(sanitizeChannelOutboundMessage("Public. " + block + "Done.").message).toBe("Public. Done.");
  });

  it("keeps public joins and text that only resembles a private tag", () => {
    const text =
      "to<think>x</think>gether <anal<think>x</think>yst> [think[analysis]x[/analysis]ing notes](https://example.test)";
    expect(sanitizeChannelOutboundMessage(text).message).toBe(
      "together <analyst> [thinking notes](https://example.test)",
    );
  });

  it("removes internal html comments without stripping ordinary comments", () => {
    const result = sanitizeChannelOutboundMessage("Visible <!--thinking secret -->done <!-- public note -->");

    expect(result.message).toBe("Visible done <!-- public note -->");
    expect(result.removedBlockCount).toBe(1);
  });

  it("recognizes the alternate HTML comment ending while keeping enclosing private tags intact", () => {
    const message = "A <!--internal private --!>B <think><!-- example </think> --!>secret</think>C <!-- ordinary --!>";
    expect(sanitizeChannelOutboundMessage(message)).toMatchObject({
      message: "A B C <!-- ordinary --!>",
      removedBlockCount: 2,
    });
  });

  it("treats an explicit matching close as private even when the block begins with a URL in parentheses", () => {
    const message =
      "See [analysis](https://example.test/report) [analysis](https://example.test)private[/analysis]done.";
    expect(sanitizeChannelOutboundMessage(message).message).toBe("See [analysis](https://example.test/report) done.");
  });

  it("handles many joined markers without rescanning the public prefix", () => {
    const piece = "abc<an<think>x</think>alysis>private</analysis>";
    expect(sanitizeChannelOutboundMessage(piece.repeat(4_000)).message).toBe("abc".repeat(4_000));
  });

  it("scans repeated internal comment openings without regex backtracking", () => {
    const noisyPrefix = "<!--internal ".repeat(2_000);
    const result = sanitizeChannelOutboundMessage(`Visible ${noisyPrefix}secret -->done`);

    expect(result.message).toBe("Visible done");
    expect(result.removedBlockCount).toBe(1);
  });

  it("redacts labeled secrets without swallowing following text", () => {
    const result = sanitizeChannelOutboundMessage(
      'Visible api-key="abcDEF123._~+/" token: qwerty1234, password=plainsecret done',
    );

    expect(result.message).toBe('Visible api-key="[REDACTED]" token: [REDACTED], password=[REDACTED] done');
    expect(result.redactedSecretCount).toBe(3);
  });

  it("redacts bearer tokens and url credentials with bounded scanning", () => {
    const noisyAuthorizationPrefix = "Authorization: ".repeat(2_000);
    const noisyUrlPrefix = "https://".repeat(2_000);

    const bearerResult = sanitizeChannelOutboundMessage(`${noisyAuthorizationPrefix}Bearer abcDEF-._~+/== done`);
    const credentialResult = sanitizeChannelOutboundMessage(`${noisyUrlPrefix}user:p@example.test/path`);

    expect(bearerResult.message).toBe("Authorization: [REDACTED]");
    expect(bearerResult.message).not.toContain("abcDEF");
    expect(bearerResult.redactedSecretCount).toBe(1);
    expect(credentialResult.message).toContain("[REDACTED]@example.test/path");
    expect(credentialResult.redactedSecretCount).toBe(1);
  });

  it("redacts containing keys and quoted keys inside messages", () => {
    const result = sanitizeChannelOutboundMessage(
      'stripe_api_key="abcDEF123._~+/" "git_token": qwerty1234, \'my_password\'=plainsecret done',
    );

    expect(result.message).toBe('stripe_api_key="[REDACTED]" "git_token": [REDACTED], \'my_password\'=[REDACTED] done');
    expect(result.redactedSecretCount).toBe(3);
  });

  it("redacts sk-proj project keys", () => {
    const result = sanitizeChannelOutboundMessage("Here is my key: sk-proj-1234567890abcdefghijklmnopqrstuvwxyz");
    expect(result.message).toBe("Here is my key: [REDACTED]");
    expect(result.redactedSecretCount).toBe(1);
  });

  it("trims spaces before line breaks without rescanning long space and tab runs", () => {
    // Regression guard: a whitespace run with no line break after it was
    // rescanned from every position (2.3 s for 40k characters). Removing a
    // hidden reasoning block is enough to start the cleanup pass.
    const hostile = `<think>x</think>a${" \t".repeat(20_000)}a`;
    const startedAt = performance.now();
    expect(sanitizeChannelOutboundMessage(hostile).message).toBe(`a${" \t".repeat(20_000)}a`);
    expect(performance.now() - startedAt).toBeLessThan(250);

    expect(sanitizeChannelOutboundMessage("<think>x</think>one \t \nTwo\t\n\n\n\nthree  ").message).toBe(
      "one\nTwo\n\nthree",
    );
  });
});
