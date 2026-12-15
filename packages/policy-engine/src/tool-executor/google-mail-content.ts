/* eslint-disable no-control-regex -- Reject or strip control characters in untrusted Google content and filenames. */
import { GOOGLE_LIMITS, boundedText, contentHash, decodeBase64Url, object, text } from "./google-workspace-common.js";

const HEADERS = new Set([
  "from",
  "to",
  "cc",
  "bcc",
  "reply-to",
  "subject",
  "date",
  "message-id",
  "in-reply-to",
  "references",
  "delivered-to",
]);
export interface GoogleMessageProjection extends Record<string, unknown> {
  id: string;
  threadId?: string;
  headers: Record<string, string>;
  bodyText: string;
  truncated: boolean;
  attachments: Array<{ attachmentId: string; filename: string; contentType: string; size: number; partId: string }>;
  contentHash: string;
}
export function projectGoogleMessage(input: unknown, reviewAllAlternatives = false): GoogleMessageProjection {
  const raw = object(input);
  if (!text(raw.id)) throw new Error("Google did not return a message identity.");
  const payload = object(raw.payload);
  const headers: Record<string, string> = {};
  for (const item of Array.isArray(payload.headers) ? payload.headers.slice(0, 200) : []) {
    const header = object(item);
    const name = text(header.name)?.toLowerCase();
    if (name && HEADERS.has(name) && typeof header.value === "string")
      headers[name] = decodeHeader(header.value)
        .replace(/[\r\n\x00-\x1f\x7f]/gu, " ")
        .slice(0, 8192);
  }
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: GoogleMessageProjection["attachments"] = [];
  let nodes = 0;
  let missingText = false;
  function visit(value: unknown, depth: number): void {
    if (depth > 20 || ++nodes > 1000) throw new Error("Google message MIME structure exceeded the limit.");
    const part = object(value);
    const body = object(part.body);
    const filename = text(part.filename);
    const mime = text(part.mimeType)?.toLowerCase() ?? "application/octet-stream";
    if (
      filename ||
      (mime !== "text/plain" &&
        mime !== "text/html" &&
        !mime.startsWith("multipart/") &&
        (body.attachmentId || body.data))
    ) {
      attachments.push({
        attachmentId: text(body.attachmentId) ?? `part:${text(part.partId) ?? "0"}`,
        filename: filename?.slice(0, 255) ?? "attachment",
        contentType: mime,
        size: typeof body.size === "number" ? body.size : 0,
        partId: text(part.partId) ?? "0",
      });
    } else if (
      (mime === "text/plain" || mime === "text/html") &&
      body.attachmentId &&
      (typeof body.data !== "string" || (body.data.length === 0 && body.size !== 0))
    ) {
      missingText = true;
    } else if (typeof body.data === "string" && (mime === "text/plain" || mime === "text/html")) {
      const contentType = (Array.isArray(part.headers) ? part.headers : [])
        .map(object)
        .find((header) => text(header.name)?.toLowerCase() === "content-type");
      const charset = String(contentType?.value ?? "").match(/charset\s*=\s*["']?([^\s;"']+)/iu)?.[1] ?? "utf-8";
      let decoded: string;
      try {
        decoded = new TextDecoder(charset).decode(decodeBase64Url(body.data, GOOGLE_LIMITS.attachmentBytes));
      } catch {
        throw new Error(`Google message uses an unsupported character encoding: ${charset}`);
      }
      (mime === "text/plain" ? plain : html).push(decoded);
    }
    for (const child of Array.isArray(part.parts) ? part.parts : []) visit(child, depth + 1);
  }
  visit(payload, 0);
  const htmlText = html.map(htmlToPlainText).join("\n");
  const body = boundedText(
    reviewAllAlternatives && plain.length && htmlText
      ? `${plain.join("\n")}\n\n[HTML alternative, converted to text]\n${htmlText}`
      : plain.length
        ? plain.join("\n")
        : htmlText,
    GOOGLE_LIMITS.messageText,
  );
  const result = {
    id: String(raw.id),
    ...(text(raw.threadId) ? { threadId: String(raw.threadId) } : {}),
    headers,
    bodyText: body.text,
    truncated: body.truncated || missingText,
    ...(missingText ? { incompleteReason: "A textual MIME part was not loaded." } : {}),
    attachments,
    labelIds: Array.isArray(raw.labelIds) ? raw.labelIds.filter((item) => typeof item === "string").slice(0, 100) : [],
  };
  return { ...result, contentHash: contentHash(result) };
}
function decodeHeader(value: string): string {
  return value
    .replace(/\?=\s+(?==\?)/gu, "?=")
    .replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/giu, (original, charset: string, encoding: string, encoded: string) => {
      try {
        const bytes =
          encoding.toLowerCase() === "b"
            ? Buffer.from(encoded, "base64")
            : Buffer.from(
                encoded
                  .replace(/_/gu, " ")
                  .replace(/=([a-f0-9]{2})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
                "latin1",
              );
        return new TextDecoder(charset).decode(bytes);
      } catch {
        return original;
      }
    });
}
const HIDDEN_BLOCK_OPENING = /<(?:(script)|(style)|(head))\b/giu;
const HIDDEN_BLOCK_CLOSINGS = {
  script: /<\/script\s*>/giu,
  style: /<\/style\s*>/giu,
  head: /<\/head\s*>/giu,
} as const;
const LINE_BREAK_TAG = /<(?:br|\/p|\/div|\/li)\b/iuy;
const RESOURCE_ATTRIBUTE = /\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu;

// Received mail is hostile input of up to 10 MiB. The earlier chain of
// regexes rescanned unclosed tags, quotes and hidden blocks from every "<",
// and its time grew with the cube of the length (6 s for 8 KB), so a small
// crafted email stalled the gateway. These forward passes make the same
// steps in the same order, each in linear time: remove script/style/head
// blocks, turn tags with an href/src into link notes and line-break tags into
// line breaks, then strip what is left from each "<" to the first ">" after
// it. Output only changes for an href or src value that holds a raw ">"
// inside quotes (the tag now ends there, like every other tag) or text such
// as "src=x", as a tracking link's query can: the link note now gives the
// whole value, where the old chain gave only the part after "src=".
function htmlToPlainText(value: string): string {
  return stripTags(convertLineBreaks(convertLinks(removeHiddenBlocks(value))))
    .replace(
      /&(?:amp|lt|gt|quot|apos|nbsp);/gu,
      (entity) =>
        ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " " })[entity] ?? entity,
    )
    .trim();
}

// Removes each script/style/head block, from its opening tag to the first
// matching closing tag, wherever it opens. A kind with no closing tag keeps
// its text and is remembered, so later openings of that kind skip the search
// instead of rescanning to the end, and the ">" that ends an opening tag is
// found once for every opening before it.
function removeHiddenBlocks(value: string): string {
  const unclosed = new Set<keyof typeof HIDDEN_BLOCK_CLOSINGS>();
  const kept: string[] = [];
  let keptStart = 0;
  let openingEnd = -1;
  HIDDEN_BLOCK_OPENING.lastIndex = 0;
  for (let opening = HIDDEN_BLOCK_OPENING.exec(value); opening; opening = HIDDEN_BLOCK_OPENING.exec(value)) {
    const name = opening[1] ? "script" : opening[2] ? "style" : "head";
    if (unclosed.has(name)) continue;
    if (openingEnd < HIDDEN_BLOCK_OPENING.lastIndex) openingEnd = value.indexOf(">", HIDDEN_BLOCK_OPENING.lastIndex);
    if (openingEnd < 0) break;
    const closing = HIDDEN_BLOCK_CLOSINGS[name];
    closing.lastIndex = openingEnd + 1;
    const found = closing.exec(value);
    if (!found) {
      unclosed.add(name);
      continue;
    }
    kept.push(value.slice(keptStart, opening.index));
    keptStart = found.index + found[0].length;
    HIDDEN_BLOCK_OPENING.lastIndex = keptStart;
  }
  kept.push(value.slice(keptStart));
  return kept.join("");
}

// Turns each tag, from a "<" to the first ">" after it (any "<" in between
// belongs to the tag), into a link note when its last href/src comes at least
// one character after the "<".
function convertLinks(value: string): string {
  const lastTagEnd = value.lastIndexOf(">");
  const text: string[] = [];
  let textStart = 0;
  let tagStart = value.indexOf("<");
  while (tagStart >= 0 && tagStart < lastTagEnd) {
    const tagEnd = value.indexOf(">", tagStart) + 1;
    const resource = lastResourceAttribute(value.slice(tagStart, tagEnd));
    if (resource !== undefined) {
      text.push(value.slice(textStart, tagStart), ` [link/resource: ${resource}] `);
      textStart = tagEnd;
    }
    tagStart = value.indexOf("<", tagEnd);
  }
  text.push(value.slice(textStart));
  return text.join("");
}

function lastResourceAttribute(tag: string): string | undefined {
  let resource: string | undefined;
  for (const match of tag.matchAll(RESOURCE_ATTRIBUTE)) {
    if ((match.index ?? 0) >= 2) resource = match[1] ?? match[2] ?? match[3];
  }
  return resource;
}

// Turns each line-break tag, up to the first ">" after it, into a line break.
// That ">" is found once for every "<br" before it, and a "<br" with no ">"
// after it ends the search.
function convertLineBreaks(value: string): string {
  const text: string[] = [];
  let textStart = 0;
  let tagEnd = -1;
  for (let at = value.indexOf("<"); at >= 0; at = value.indexOf("<", at + 1)) {
    LINE_BREAK_TAG.lastIndex = at;
    if (!LINE_BREAK_TAG.test(value)) continue;
    if (tagEnd < at) tagEnd = value.indexOf(">", at);
    if (tagEnd < 0) break;
    text.push(value.slice(textStart, at), "\n");
    textStart = tagEnd + 1;
    at = tagEnd;
  }
  text.push(value.slice(textStart));
  return text.join("");
}

function stripTags(value: string): string {
  const lastTagEnd = value.lastIndexOf(">");
  const text: string[] = [];
  let textStart = 0;
  let tagStart = value.indexOf("<");
  while (tagStart >= 0 && tagStart < lastTagEnd) {
    text.push(value.slice(textStart, tagStart));
    textStart = value.indexOf(">", tagStart) + 1;
    tagStart = value.indexOf("<", textStart);
  }
  text.push(value.slice(textStart));
  return text.join("");
}
