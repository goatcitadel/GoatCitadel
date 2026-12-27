import { describe, expect, it } from "vitest";
import { buildApprovalEvidenceModel, buildApprovalReviewEvidenceModel } from "./approval-generic-evidence";

// The preview the Gateway writes for a memory forget approval (memory-lifecycle-service).
const forgetPreview = {
  title: "Approve memory forget",
  action: "items_forgotten",
  subjectKind: "memory_item",
  subjectId: "memory-item-1",
  workspaceId: "default",
  itemCount: 1,
  alreadyForgottenCount: 0,
};

const technical = { label: "Memory review record", content: "Subject Kind: memory_item\nSubject Id: memory-item-1" };

it("keeps complete communications input in an expanded review block without truncation", () => {
  const input = "To alice@example.com\nBcc hidden@example.com\n\n" + "message ".repeat(4000);
  const evidence = buildApprovalReviewEvidenceModel({
    reviewKind: "communications.operation",
    toolName: "gmail.send",
    input,
  });
  expect(evidence?.changes).toContainEqual({ label: "Message: Reviewed action", content: input });
});

it("shows a Chat widget and an image prompt as exact review blocks, even on one line", () => {
  const widget = buildApprovalReviewEvidenceModel({
    toolName: "canvas.show",
    reviewKind: "canvas.widget",
    title: "Counter",
    summary: "Show this HTML widget in an isolated frame in the current Chat.",
    content: "<button>+1</button>",
  });
  expect(widget?.changes).toContainEqual({ label: "Widget content", content: "<button>+1</button>" });
  expect(widget?.supporting).toContain("Title: Counter");
  const image = buildApprovalReviewEvidenceModel({
    toolName: "image.generate",
    reviewKind: "image.generation",
    prompt: "A goat on a mountain",
    summary: "Generate 1 image and save it as an attachment in this Chat.",
  });
  expect(image?.changes).toContainEqual({ label: "Image prompt", content: "A goat on a mountain" });
  expect(image?.supporting.join("\n")).not.toContain("Prompt: A goat");
});

it("shows the note and the whole text to add, even on one line", () => {
  const note = buildApprovalReviewEvidenceModel({
    reviewKind: "content.operation",
    toolName: "obsidian.append",
    path: "Projects/Garden.md",
    summary: "Add this text to the end of the note “Projects/Garden” in your Obsidian vault.",
    textToAdd: "Plant the tulips on Monday.",
  });
  expect(note?.targets).toEqual(["Path: Projects/Garden.md"]);
  expect(note?.changes).toEqual([{ label: "Text to add", content: "Plant the tulips on Monday." }]);
});

it.each([
  ["Classic's list", buildApprovalEvidenceModel],
  ["the review", buildApprovalReviewEvidenceModel],
])("shows a long text to add whole in %s, because one click there approves it", (_name, build) => {
  const textToAdd = "Plant the tulips on Monday.\n".repeat(1_000);
  const note = build({ reviewKind: "content.operation", toolName: "obsidian.append", path: "Garden.md", textToAdd });
  expect(note?.changes).toEqual([{ label: "Text to add", content: textToAdd }]);
});

describe("memory review evidence (U-LB-011)", () => {
  it.each([
    ["compact", buildApprovalEvidenceModel],
    ["exact", buildApprovalReviewEvidenceModel],
  ])("%s review: subject id and kind are in technical details only, and the items are counted", (_mode, build) => {
    const model = build(forgetPreview);
    const visible = [...(model?.targets ?? []), ...(model?.supporting ?? [])].join("\n");
    expect(visible).not.toContain("Subject Id");
    expect(visible).not.toContain("Subject Kind");
    expect(visible).not.toContain("memory-item-1");
    expect(model?.targets).toContain("Memory items: 1");
    expect(model?.technicalDetails).toEqual([technical]);
  });

  it("leaves other subjects alone", () => {
    const model = buildApprovalEvidenceModel({ subjectId: "candidate-1", subjectKind: "capability_candidate" });
    expect(model?.targets).toEqual(expect.arrayContaining(["Subject Id: candidate-1"]));
    expect(model?.technicalDetails).toBeUndefined();
  });
});
