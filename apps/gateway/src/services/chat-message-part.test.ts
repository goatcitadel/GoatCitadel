import { describe, expect, it } from "vitest";
import { normalizeMessagePart } from "./chat-message-part.js";

describe("normalizeMessagePart", () => {
  it.each([
    [
      { type: "text", text: "Hello", extra: 1 },
      { type: "text", text: "Hello" },
    ],
    [
      { type: "image_ref", attachmentId: "a", mimeType: "image/png", detail: "high" },
      { type: "image_ref", attachmentId: "a", mimeType: "image/png", detail: "high" },
    ],
    [
      { type: "file_ref", attachmentId: "b", mimeType: 5 },
      { type: "file_ref", attachmentId: "b" },
    ],
    [
      { type: "audio_ref", attachmentId: "c" },
      { type: "audio_ref", attachmentId: "c" },
    ],
    [
      { type: "video_ref", attachmentId: "d" },
      { type: "video_ref", attachmentId: "d" },
    ],
  ])("reads %o", (input, expected) => {
    expect(normalizeMessagePart(input)).toEqual(expected);
  });

  it("leaves out an image detail Chat does not know", () => {
    expect(normalizeMessagePart({ type: "image_ref", attachmentId: "a", detail: "huge" })).toEqual({
      type: "image_ref",
      attachmentId: "a",
    });
  });

  it.each([null, "text", {}, { type: "text" }, { type: "image_ref" }, { type: "file_ref" }, { type: "other" }])(
    "ignores %o",
    (input) => {
      expect(normalizeMessagePart(input)).toBeUndefined();
    },
  );
});
