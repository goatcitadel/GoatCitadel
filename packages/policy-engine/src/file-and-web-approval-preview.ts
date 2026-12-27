import { redactStructuredSecrets, showHiddenCharacters } from "@goatcitadel/contracts";

/** Longer content is not something a reviewer can check on a card, so its size is named rather than showing part of it. */
const MAX_CONTENT_PREVIEW_BYTES = 16_384;

const bytes = (value: string) => Buffer.byteLength(value, "utf8");
const isPath = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * What a file change or web post would actually do, not only where. The summary never quotes the content, because
 * alerts sent outside GoatCitadel use it.
 */
export function fileAndWebApprovalPreview(
  toolName: string,
  args: Record<string, unknown>,
  redact: (value: string) => string,
): Record<string, unknown> | undefined {
  const withContent = (
    where: Record<string, string>,
    summary: string,
    content: Record<string, string>,
  ): Record<string, unknown> => {
    const shown = Object.values(content).reduce((total, value) => total + bytes(value), 0) <= MAX_CONTENT_PREVIEW_BYTES;
    return {
      reviewKind: "content.operation",
      ...where,
      ...(shown
        ? Object.fromEntries(
            Object.entries(content)
              .filter(([, value]) => value.length > 0)
              .map(([key, value]) => [key, redact(value)]),
          )
        : { contentOmitted: true }),
      summary: `${summary}${shown ? "" : " The text is too long to show here."}`,
    };
  };

  if (toolName === "fs.write" && isPath(args.path)) {
    // Read exactly as the tool reads it, so a missing value shows as the empty file it would write.
    const content = String(args.content ?? "");
    const size = bytes(content).toLocaleString("en-US");
    return withContent(
      { path: args.path },
      `Write ${size} bytes to ${args.path}.${content ? "" : " This leaves the file empty."}`,
      { newContent: content },
    );
  }
  if (
    toolName === "fs.patch" &&
    isPath(args.path) &&
    typeof args.oldText === "string" &&
    typeof args.newText === "string"
  ) {
    return withContent(
      { path: args.path },
      `Replace one passage in ${args.path}${args.newText ? "" : " with nothing"}.`,
      { textToReplace: args.oldText, replacementText: args.newText },
    );
  }
  if (toolName === "obsidian.append" && isPath(args.note) && typeof args.text === "string") {
    const text = redact(args.text);
    const path = showHiddenCharacters(args.note);
    const textToAdd = showHiddenCharacters(text);
    const note = path.replace(/\.md$/iu, "");
    const summary =
      args.createsNote === true
        ? `Make the note “${note}” in your Obsidian vault with this text.`
        : `Add this text to the end of the note “${note}” in your Obsidian vault.`;
    const hasCodes = path !== args.note || textToAdd !== text;
    return {
      reviewKind: "content.operation",
      path,
      // Whole at any length, because one click approves it.
      textToAdd,
      summary: hasCodes
        ? `${summary} Characters that can't be seen are shown by their codes, such as [U+200B].`
        : summary,
    };
  }
  if (toolName === "fs.move" && isPath(args.from) && isPath(args.to)) {
    return withContent({ fromPath: args.from, path: args.to }, `Move ${args.from} to ${args.to}.`, {});
  }
  if (toolName === "http.post" && isPath(args.url)) {
    return withContent({ target: args.url }, "Send this request.", {
      // By field name first: once this is text, a name such as "api key" is no longer recognized.
      requestBody: JSON.stringify(redactStructuredSecrets(args.body ?? {}, { env: process.env }).value, null, 2),
    });
  }
  return undefined;
}
