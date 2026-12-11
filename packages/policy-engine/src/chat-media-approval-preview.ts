/** Larger widget content is not something a reviewer can check, so the preview is withheld rather than cut. */
const MAX_WIDGET_PREVIEW_BYTES = 16_384;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * The exact review preview for the Chat widget and image tools. Without one the approval card can only offer Deny,
 * which strands these turns whenever the approval rule asks about every tool.
 */
export function chatMediaApprovalPreview(
  toolName: string,
  args: Record<string, unknown>,
  redact: (value: string) => string,
): Record<string, unknown> | undefined {
  if (toolName === "canvas.show") return canvasPreview(args, redact);
  if (toolName === "image.generate") return imagePreview(args, redact);
  return undefined;
}

function canvasPreview(
  args: Record<string, unknown>,
  redact: (value: string) => string,
): Record<string, unknown> | undefined {
  const title = text(args.title);
  if (!title) return undefined;
  let content: string | undefined;
  let summary: string;
  if (args.kind === "report" && args.report && typeof args.report === "object") {
    content = JSON.stringify(args.report, null, 2);
    summary = "Show this report in the current Chat.";
  } else if (args.kind === "html_sandboxed" && typeof args.html === "string" && args.html.trim()) {
    content = args.html.trim();
    const prompt = (args.capabilities as { prompt?: unknown } | undefined)?.prompt === true;
    summary = `Show this HTML widget in an isolated frame in the current Chat.${
      prompt ? " It can suggest a message; nothing is sent unless you choose to." : ""
    }`;
  } else {
    return undefined;
  }
  if (Buffer.byteLength(content, "utf8") > MAX_WIDGET_PREVIEW_BYTES) return undefined;
  return { reviewKind: "canvas.widget", title: redact(title), summary, content: redact(content) };
}

function imagePreview(
  args: Record<string, unknown>,
  redact: (value: string) => string,
): Record<string, unknown> | undefined {
  const prompt = text(args.prompt);
  if (!prompt) return undefined;
  const count = Number.isInteger(args.count) && (args.count as number) > 1 ? (args.count as number) : 1;
  const shape = text(args.size) ?? text(args.aspectRatio);
  const references = Array.isArray(args.referenceAttachmentIds) ? args.referenceAttachmentIds.length : 0;
  const what = count === 1 ? "1 image" : `${count} images`;
  const saved = count === 1 ? "save it as an attachment" : "save them as attachments";
  const using =
    references === 0
      ? ""
      : ` It uses ${references === 1 ? "1 attached image" : `${references} attached images`} as a reference.`;
  return {
    reviewKind: "image.generation",
    prompt: redact(prompt),
    summary: `Generate ${what}${shape && shape !== "auto" ? ` (${shape})` : ""} and ${saved} in this Chat.${using}`,
  };
}
