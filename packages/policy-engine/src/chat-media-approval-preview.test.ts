import { describe, expect, it } from "vitest";
import { chatMediaApprovalPreview } from "./chat-media-approval-preview.js";

const keep = (value: string) => value;

describe("chatMediaApprovalPreview", () => {
  it("withholds a widget preview too large to review, so the card cannot approve unseen content", () => {
    const html = `<p>${"x".repeat(16_400)}</p>`;
    expect(chatMediaApprovalPreview("canvas.show", { kind: "html_sandboxed", title: "Big", html }, keep)).toBe(
      undefined,
    );
  });

  it("returns nothing for a widget without a title or content", () => {
    expect(chatMediaApprovalPreview("canvas.show", { kind: "report", report: { blocks: [] } }, keep)).toBe(undefined);
    expect(chatMediaApprovalPreview("canvas.show", { kind: "html_sandboxed", title: "Empty", html: " " }, keep)).toBe(
      undefined,
    );
    expect(chatMediaApprovalPreview("image.generate", { prompt: "  " }, keep)).toBe(undefined);
  });

  it("redacts the title, content and prompt", () => {
    const redact = (value: string) => value.replaceAll("sk-secret", "[redacted]");
    const widget = chatMediaApprovalPreview(
      "canvas.show",
      { kind: "html_sandboxed", title: "Key sk-secret", html: "<p>sk-secret</p>" },
      redact,
    );
    expect(widget).toMatchObject({ title: "Key [redacted]", content: "<p>[redacted]</p>" });
    expect(chatMediaApprovalPreview("image.generate", { prompt: "Draw sk-secret" }, redact)).toMatchObject({
      prompt: "Draw [redacted]",
    });
  });

  it("names one image and its reference images", () => {
    expect(
      chatMediaApprovalPreview(
        "image.generate",
        {
          prompt: "A goat",
          size: "auto",
          referenceAttachmentIds: ["7b0c8f9e-6d5a-4c3b-9a1f-0e2d3c4b5a69"],
        },
        keep,
      ),
    ).toMatchObject({
      summary: "Generate 1 image and save it as an attachment in this Chat. It uses 1 attached image as a reference.",
    });
  });

  it("leaves other tools to the generic preview", () => {
    expect(chatMediaApprovalPreview("fs.read", { path: "notes.md" }, keep)).toBe(undefined);
  });
});
