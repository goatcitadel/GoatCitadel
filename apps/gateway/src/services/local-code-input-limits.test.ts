import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { CONVERSATION_SUMMARY_HEADER } from "./chat-compaction.js";
import { localCodeContract, verifyLocalCode } from "./local-code-check.js";

const type =
  "type Envelope = { total: number; hold: number | null; used: number; cutoff?: number; maxPrompt?: number; rate?: number };";
const budget =
  "Return additional input, clamped to zero. Start with total minus hold output minus used input. All token counts are safe integers.";
const ceiling =
  "Take the optional cutoff from the caller. We must stay strictly below it, even when output space remains.";
const signature = "export function space(x: Envelope): number";
const question =
  "Use only local arithmetic. Preserve the earlier rules. Return only one fenced TypeScript function with signature " +
  signature +
  ".";
function read(rule = ceiling, extra = "", compacted = false) {
  const text = [type, budget, rule].join(" ");
  const content = question + " " + extra;
  const req: ChatCompletionRequest = {
    providerId: "llamacpp",
    model: "Qwen4-35B-A3B",
    messages: [
      compacted
        ? {
            role: "system",
            content:
              CONVERSATION_SUMMARY_HEADER +
              "\n<<conversation-summary token>>\n- context [operator_context; 0-8]: " +
              text,
          }
        : { role: "user", content: text },
      { role: "assistant", content: ceiling },
      { role: "user", content },
    ],
  };
  return localCodeContract(req, content)!;
}
const block = (body: string) => "\x60\x60\x60typescript\n" + signature + " {\n" + body + "\n}\n\x60\x60\x60";
const direct = block(
  [
    "if (x.hold === null) return 0;",
    "let left = x.total - x.hold - x.used;",
    "if (x.cutoff !== undefined) left = Math.min(left, x.cutoff - 1 - x.hold - x.used);",
    "if (x.maxPrompt !== undefined) left = Math.min(left, x.maxPrompt - x.used);",
    "return Math.max(0, left);",
  ].join("\n"),
);
const corrected = direct.replace("x.cutoff - 1 - x.hold", "x.cutoff - 1");
const local = direct
  .replace("if (x.hold === null) return 0;", "const hold = x.hold ?? 10;")
  .replaceAll("- x.hold", "- hold");
const fixedLocal = local.replace("x.cutoff - 1 - hold", "x.cutoff - 1");

describe("independent strict input and overall capacity bounds", () => {
  it.each([
    [direct, corrected, false],
    [local, fixedLocal, true],
  ] as const)(
    "preserves the window charge, strict decrement and inclusive limit (%#)",
    async (wrong, right, compacted) => {
      const propose = vi.fn();
      const result = await verifyLocalCode(read(ceiling, "", compacted), wrong, propose);
      expect(propose).not.toHaveBeenCalled();
      expect(result.answer).toBe(right);
      expect(result.receipt).toMatchObject({
        correction: "applied",
        staticInputLimit: true,
        initialInputLimit: "mismatched",
        inputLimit: "matched",
        unresolved: 0,
        diagnostics: [],
      });
    },
  );
  it("repairs one review after a typing failure and rechecks the example", async () => {
    const propose = vi.fn(async () => local);
    const invalid = direct.replace("if (x.hold === null) return 0;", "");
    const result = await verifyLocalCode(
      read(ceiling, "For example total 40, hold 5, used 7 and cutoff 19 should leave 11."),
      invalid,
      propose,
    );
    expect(propose).toHaveBeenCalledTimes(1);
    expect(result.answer).toBe(fixedLocal);
    expect(result.receipt.initialDiagnostics?.length).toBeGreaterThan(0);
    expect(result.receipt).toMatchObject({
      correction: "applied",
      inputLimit: "matched",
      staticInputLimit: true,
      example: "matched",
      diagnostics: [],
    });
  });
  it("does not accept a rewrite that breaks strictness, drops the window, or evades static checks", async () => {
    for (const reply of [
      corrected.replace("cutoff - 1", "cutoff"),
      corrected.replace("Math.min(left, x.cutoff - 1 - x.used)", "x.cutoff - 1 - x.used"),
      corrected.replace("Math.max(0, left)", "[Math.max(0, left)].at(0) ?? 0"),
    ]) {
      const result = await verifyLocalCode(read(), corrected, async () => reply);
      expect(result.answer).toBe(corrected);
      expect(result.receipt.correction).toBe("rejected");
    }
  });
  it("declines a partial fix that still misses a looser ceiling or conflicts with the supplied result", async () => {
    const single = direct.replace("Math.min(left, x.cutoff - 1 - x.hold - x.used)", "x.cutoff - 1 - x.hold - x.used");
    for (const [draft, example] of [
      [single, ""],
      [direct, "For example total 40, hold 5, used 7 and cutoff 19 should leave 3."],
    ] as const) {
      const propose = vi.fn(async () => draft);
      const result = await verifyLocalCode(read(ceiling, example), draft, propose);
      expect(result.answer).toBe(draft);
      expect(result.receipt.staticInputLimit).toBeUndefined();
      expect(result.receipt.correction).toBe("rejected");
      expect(JSON.stringify(propose.mock.calls)).toContain("independent boundary check");
    }
  });
  it("ignores inclusive, conflicting and assistant-only limits", () => {
    for (const rule of [
      "",
      "Keep input at or below cutoff.",
      ceiling + " Use cutoff as an inclusive cap instead.",
      ceiling + " Keep input strictly below maxPrompt.",
      "Keep input strictly below missing.",
    ]) {
      expect(read(rule).limits).toBeUndefined();
    }
  });
  const scaled = direct
    .replace(
      "let left",
      "const scaled = Math.ceil(x.used * (x.rate === undefined ? 1 : Math.min(1, x.rate)));\nlet left",
    )
    .replaceAll("- x.used", "- scaled");
  const scaleRule = read(
    "Keep input strictly below cutoff. Clamp rate below 1 up to 1.",
    "For example total 50, hold 3, used 4, rate 2 and cutoff 20 should give 11.",
  );

  it("avoids changing a scaled value that is also used in a guard", async () => {
    const draft = scaled.replace("let left", "if (scaled < 0) return 0;\nlet left");
    const result = await verifyLocalCode(scaleRule, draft, vi.fn());
    expect(result.answer).toBe(draft);
    expect(result.receipt.staticClamp).toBeUndefined();
  });

  it("can validate a clamp and a repeated output charge in one inspection pass", async () => {
    const result = await verifyLocalCode(scaleRule, scaled, vi.fn());
    expect(result.receipt).toMatchObject({
      correction: "applied",
      staticInputLimit: true,
      staticClamp: "max",
      example: "matched",
      inputLimit: "matched",
    });
    expect(result.answer).toBe(
      scaled.replace("Math.min(1, x.rate)", "Math.max(1, x.rate)").replace("x.cutoff - 1 - x.hold", "x.cutoff - 1"),
    );
  });
});
