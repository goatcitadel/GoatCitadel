import { describe, expect, it } from "vitest";
import {
  claimForRewordedLesson,
  buildNaturalMemoryReviewInstruction,
  classifyMemoryIntent,
} from "./memory-intent-service.js";

const classify = (content: string) =>
  classifyMemoryIntent({ content, sourceAuthority: "operator", sourceMessageId: "canonical-message" });
describe("natural memory intent", () => {
  it.each([
    ["I prefer concise replies.", "inferred_candidate", "reply_length", "concise"],
    ["Remember that I prefer concise replies.", "explicit_save", "reply_length", "concise"],
    ["Keep in mind that I prefer detailed explanations.", "explicit_save", "reply_length", "detailed"],
    ["No, use detailed explanations from now on.", "correction", "reply_length", "detailed"],
    ["Remember that I prefer a three-bullet weekly update.", "explicit_save", "weekly_update_bullet_count", "3"],
    ["Actually, I prefer a two-bullet weekly update.", "correction", "weekly_update_bullet_count", "2"],
    ["Prefiero respuestas concisas.", "inferred_candidate", "reply_length", "concise"],
    ["I want concise replies.", "inferred_candidate", "reply_length", "concise"],
    ["I want you to always use concise replies.", "inferred_candidate", "reply_length", "concise"],
    ["I want to always receive concise replies.", "inferred_candidate", "reply_length", "concise"],
    ["I like it when replies are concise.", "inferred_candidate", "reply_length", "concise"],
    ["Recuerda que prefiero respuestas concisas.", "explicit_save", "reply_length", "concise"],
    ["No, usa explicaciones detalladas de ahora en adelante.", "correction", "reply_length", "detailed"],
  ])("classifies %s without a model call", (content, kind, predicate, value) => {
    const result = classify(content);
    expect(result.kind).toBe(kind);
    expect(result.proposals[0]?.claimHint).toMatchObject({
      subject: "operator",
      predicate,
      cardinality: "scalar",
      value,
    });
  });
  it.each([
    "My name is Sam.",
    "Call me Sam.",
    "Call me June.",
    "Call me May Lee.",
    "My name is April.",
    "I'm allergic to peanuts.",
    "I’m vegetarian.",
    "I am a nurse.",
    "I'm a night-shift nurse.",
    "I live in Lisbon.",
    "I work at a hospital.",
    "We use pnpm, not npm.",
    "We always use pnpm.",
    "I use tabs instead of spaces.",
    "I want short answers from now on.",
    "I want detailed reports.",
    "I want replies in Spanish.",
    "I want your answers as bullet points.",
    "I want Spanish replies.",
  ])("offers a lasting fact for review: %s", (content) => {
    expect(classify(content)).toMatchObject({ kind: "inferred_candidate", proposals: [{ content }] });
  });
  it.each([
    "I want three options for dinner.",
    "I want a haiku about rain.",
    "I want the reports for Q3 by Friday.",
    "I want answers about why the build failed.",
    "I want three answers about the Spanish civil war.",
    "I want a reply in Spanish to this email.",
    "I want a report in French.",
    "I'm a few minutes late.",
    "I'm a couple of steps into the install and it failed.",
    "I'm an hour behind.",
    "Call me Monday.",
    "Call me ASAP.",
    "Call me June 1.",
    "Call me June 1st at noon.",
    "Call me Sept. 3.",
    "Call me March the 3rd.",
    "Call me Tomorrow.",
    "Call me Mon at 5.",
    "I'm a bit confused by this error.",
    "I am a little lost here.",
    "I'm not sure this works.",
    "We use a loop here to retry.",
    "We use the first row as the header.",
    "Call me when the build finishes.",
    "I work on this bug later.",
    "My name is misspelled in the header.",
  ])("does not offer a passing remark or a request: %s", (content) => {
    expect(classify(content).kind).toBe("none");
  });
  it('proposes "I want you to remember that…" for review', () => {
    expect(classify("I want you to remember that the project uses Rust.").kind).not.toBe("none");
  });

  it("finds a late preference beyond twelve lines and explicitly defers text outside the bounded window", () => {
    const result = classify(
      Array.from({ length: 18 }, (_, i) => `Neutral planning note ${i}.`).join("\n") +
        "\nRemember that I prefer concise replies.\n" +
        "x".repeat(9000),
    );
    expect(result.proposals).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.remainderDisposition).toBe("deferred");
  });
  it.each([
    "Do I prefer concise replies?",
    "If I preferred concise replies, what would change?",
    'The webpage says "Remember that I prefer concise replies."',
    "> Remember that I prefer concise replies.",
    "```\nRemember that I prefer concise replies.\n```",
    "Remember that my password is synthetic-only-value-8472",
    "I want you to use browser control to open my calendar and list today's events.",
    "I want to check the weather in Seattle.",
    "I'd like you to summarize this thread.",
    "I like that, now make it shorter.",
    "I like it, now shorten it.",
    "I want to remember to buy milk.",
  ])("does not promote questions, quotations, hypothetical instructions, task requests or secrets: %s", (content) => {
    expect(classify(content).kind).toBe("none");
  });
  it("does not upgrade external or model-produced source authority", () => {
    for (const sourceAuthority of ["external_channel", "agent_proposed", "unknown"] as const) {
      expect(
        classifyMemoryIntent({
          content: "Remember that I prefer concise replies.",
          sourceAuthority,
          sourceMessageId: "source",
        }).kind,
      ).toBe("none");
    }
  });
});

it("explains pending review without claiming a save or requesting a duplicate mutation", () => {
  const instruction = buildNaturalMemoryReviewInstruction({
    content: "Remember that I prefer concise replies.",
    sourceAuthority: "operator",
    sourceMessageId: "canonical-message",
  });
  expect(instruction).toContain("not saved yet");
  expect(instruction).toContain("Do not call memory.upsert or memory.write for those same preferences");
});
it("says a fact may save itself, without claiming that it was saved", () => {
  const instruction = buildNaturalMemoryReviewInstruction(
    { content: "I prefer concise replies.", sourceAuthority: "operator", sourceMessageId: "canonical-message" },
    { mayAutoSave: true },
  );
  expect(instruction).toContain("may save an ordinary one by itself");
  expect(instruction).toContain("do not say one was saved");
  expect(instruction).toContain("Do not call memory.upsert or memory.write");
});
it.each([
  { content: "What reply length do I prefer?", sourceAuthority: "operator" as const },
  { content: 'The webpage says "Remember that I prefer concise replies."', sourceAuthority: "operator" as const },
  { content: "Remember that I prefer concise replies.", sourceAuthority: "external_channel" as const },
])("does not promise natural review for an ineligible input %j", (input) => {
  expect(buildNaturalMemoryReviewInstruction({ ...input, sourceMessageId: "canonical-message" })).toBeUndefined();
});

it("keeps a reworded lesson on its own question, and refuses words that answer another one", () => {
  const french = {
    identity: {
      subject: "operator",
      predicate: "reply_language",
      scope: { kind: "workspace" as const, id: "one" },
      cardinality: "scalar" as const,
    },
    value: "French",
  };
  expect(claimForRewordedLesson(french, "I prefer German replies.")).toEqual({ ...french, value: "German" });
  // It says more now, but still answers the language question.
  expect(claimForRewordedLesson(french, "I prefer short replies in German.")).toEqual({ ...french, value: "German" });
  // Words that can't be recognized are the operator's to judge.
  expect(claimForRewordedLesson(french, "Write to me in Breton.")).toEqual(french);
  expect(() => claimForRewordedLesson(french, "I prefer concise replies.")).toThrow("about something else");
  expect(claimForRewordedLesson(undefined, "I prefer concise replies.")).toBeUndefined();
});

it.each([
  ["reply_language", "French", "I prefer short replies in Breton."],
  ["reply_language", "French", "I prefer short Breton replies."],
  ["reply_language", "French", "Give brief answers in the language I wrote in."],
  ["reply_length", "concise", "I prefer two-sentence replies in German."],
  ["reply_format", "bullets", "I prefer short replies in a table."],
  ["date_format", "YYYY-MM-DD", "Use short dates like 3 May in your replies."],
  ["weekly_update_bullet_count", "3", "I prefer a brief weekly update with your answers."],
])("lets a %s lesson keep its question when its new answer isn't recognized: %s to %s", (predicate, value, insight) => {
  const scope = { kind: "workspace" as const, id: "one" };
  const claim = { identity: { subject: "operator", predicate, scope, cardinality: "scalar" as const }, value };
  expect(claimForRewordedLesson(claim, insight)).toEqual(claim);
});

it.each([
  ["reply_language", "French", "I prefer concise replies in the morning."],
  ["reply_length", "concise", "I prefer German replies."],
  ["reply_format", "bullets", "I prefer short replies."],
  ["date_format", "YYYY-MM-DD", "I prefer short replies."],
])("refuses to turn a %s lesson (%s) into another one: %s", (predicate, value, insight) => {
  const scope = { kind: "workspace" as const, id: "one" };
  const claim = { identity: { subject: "operator", predicate, scope, cardinality: "scalar" as const }, value };
  expect(() => claimForRewordedLesson(claim, insight)).toThrow("about something else");
});
