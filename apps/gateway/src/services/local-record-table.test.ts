import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { renderConversationSummaryForModel } from "./chat-compaction.js";
import { orderLocalChatMessages } from "./local-chat-prompt.js";

const summary = { role: "system" as const, content: renderConversationSummaryForModel("Earlier decisions") };
const skill = { role: "system" as const, content: "Server-owned governed runtime skill instructions follow.\nContext" };
const question = "What needs attention?";
const exception = "Entry 7.0853 | West | URGENT exception | Send for manual review.";
const user = (content: string) => ({ role: "user" as const, content });
const model = "Qwen4-35B-A3B";
const marker = "[Compact table data";
const rows = Array.from(
  { length: 480 },
  (_, i) =>
    "Entry 7." +
    String(i * 3 + 1).padStart(4, "0") +
    " | " +
    (i % 2 ? "West" : "East") +
    " | " +
    (i % 3 ? "Complete" : "Pending") +
    " | Activity copied to the monthly report.",
);
function send(paste: string, followup?: string, target = model, head = [summary, skill]) {
  const messages: ChatCompletionRequest["messages"] = [
    ...head,
    user(paste),
    ...(followup ? [{ role: "assistant" as const, content: "Done." }, user(followup)] : []),
  ];
  const before = structuredClone(messages);
  const wire = orderLocalChatMessages(messages, target);
  expect(messages).toEqual(before);
  return wire.filter((m) => m.role === "user").map((m) => m.content as string);
}

// Read back only the on-wire representation. Missing IDs, changed row order,
// lost delimiters and whitespace changes must all fail the comparison.
function expand(text: string) {
  return text.replace(/\[Compact table data[^\n]*\n([\s\S]*?)\r?\n\[End compact table\]/gu, (match, block: string) => {
    const eol = match.includes("\r\n") ? "\r\n" : "\n";
    const lines = block.split(eol);
    const prefix = JSON.parse(lines.shift()!.slice("ID prefix = ".length));
    const keys: Record<string, string>[] = [];
    while (lines[0]?.startsWith("Column ")) keys.push(JSON.parse(lines.shift()!.replace(/^Column \d+ = /u, "")));
    return lines
      .map((line) => {
        const [id, letters] = line.split(" ");
        expect(letters!.length).toBe(keys.length);
        return [prefix + id, ...Array.from(letters!, (code, k) => keys[k]![code])].join(" | ");
      })
      .join(eol);
  });
}

describe("local Qwen record tables after compaction", () => {
  it.each(["\n", "\r\n"])("retains every identifier, field, exception and line ending (%j)", (eol) => {
    const raw = ["Review the attached data.", ...rows.slice(0, 210), exception, ...rows.slice(210), ""].join(eol);
    const prompt = raw + question + eol;
    const [packed, tail] = send(prompt);
    expect(packed!.includes(marker)).toBe(true);
    expect(packed!.length).toBeLessThan(raw.length / 2);
    expect(packed!.split(exception)).toHaveLength(2);
    expect(expand(packed!) + tail).toBe(prompt);
    expect(tail).toBe(question + eol);
    expect(send(prompt, "Summarize the decision.").slice(0, 2)).toEqual([packed, tail]);
  });

  it("keeps raw rows for ordinary history, other models, exact-text or row-level requests", () => {
    const raw = rows.join("\n") + "\n";
    const paste = raw + question;
    expect(send(paste, undefined, model, [skill]).join("") === paste).toBe(true);
    expect(send(paste, undefined, "gemma-4-26B-A4B-it").join("") === paste).toBe(true);
    for (const request of [
      "Quote the records verbatim.",
      "Show the raw lines.",
      "What does Entry 7.0403 say?",
      "Count each category.",
      "Find 0403.",
      "Give me line 7.",
    ]) {
      expect(send(raw + request)[0] === raw).toBe(true);
      expect(send(paste, request)[0] === raw).toBe(true);
      expect(send(request + "\n" + paste)[0] === request + "\n" + raw).toBe(true);
    }
    expect(
      send(summary.content + "\n" + paste, undefined, model, [skill]).join("") === summary.content + "\n" + paste,
    ).toBe(true);
  });

  it("does not mistake IDs in another long paste for a lookup in the first one", () => {
    const first = rows.join("\n") + "\n" + question;
    const next = first.replaceAll("Entry 7.", "Entry 8.");
    const original = send(first);
    expect(original[0]!.includes(marker)).toBe(true);
    const both = send(first, next);
    expect(both.slice(0, 2)).toEqual(original);
    expect(expand(both[2]!) + both[3]).toBe(next);
    expect(send(first, next.replace(question, "Quote row 1."))[0]).toBe(first.slice(0, -question.length));
    expect(send(first, "Quote all previous records verbatim.\n" + next)[0]).toBe(first.slice(0, -question.length));
  });

  it("checks operator instructions between source blocks without scanning the source itself", () => {
    const first = rows.join("\n") + "\n" + question;
    const instruction = "Quote all previous records verbatim.\n";
    const fence = "~~~ts\n// " + instruction + "const value = 1;\n".repeat(600) + "~~~\n";
    const next = fence + instruction + fence + question;
    const both = send(first, next);
    expect(both[0]).toBe(first.slice(0, -question.length));
    expect(both.slice(2).join("")).toBe(next);
    expect(send(first, fence + fence + question)[0]).toContain(marker);
  });

  it("leaves ambiguous layouts, code, high-cardinality fields and embedded markers alone", () => {
    for (const raw of [
      rows.map((v, i) => v.replace(/East|West/u, "Team " + (i % 30))).join("\n"),
      rows.map((v, i) => v.replace("Entry 7.", "Entry " + (i % 2) + ".")).join("\n"),
      rows.map((v) => v.replaceAll(" | ", "\t")).join("\n"),
      rows.map((v, i) => v + (i % 2 ? "\r\n" : "\n")).join(""),
      "~~~\n" + rows.join("\n") + "\n~~~",
      marker + "]\n" + rows.join("\n"),
    ]) {
      const paste = raw + "\n" + question;
      expect(send(paste).join("") === paste).toBe(true);
    }
  });
});
