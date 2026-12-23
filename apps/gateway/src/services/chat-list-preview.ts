import { redactSecretText } from "@goatcitadel/contracts";
import { Tokenizer } from "parse5";

// Match private delimiters in the original source. A malformed outer tag
// can otherwise consume the opener as an attribute and expose its body.
function publicTextSource(value: string): string {
  const markers = /<(think|thinking|analysis|tool_call|tool_result|script|style)(?=[\s/>]|$)|<\/(think|thinking|analysis|tool_call|tool_result|script|style)\s*>/gi;
  const hidden: string[] = [];
  const visible: string[] = [];
  let start = 0;
  let tagEnd = 0;
  for (const marker of value.matchAll(markers)) {
    if (marker.index < tagEnd) continue;
    if (marker[1]) {
      if (!hidden.length) visible.push(value.slice(start, marker.index));
      hidden.push(marker[1].toLowerCase());
      // A quoted attribute can contain a literal closing tag.
      let quote = "";
      tagEnd = marker.index + marker[0].length;
      while (tagEnd < value.length) {
        const ch = value[tagEnd]!;
        if (!quote && ch === "<") break;
        tagEnd += 1;
        if (quote) {
          if (quote === ch) quote = "";
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ">") break;
      }
    } else if (hidden.at(-1) === marker[2]?.toLowerCase()) {
      hidden.pop();
      if (!hidden.length) start = marker.index + marker[0].length;
    }
  }
  if (!hidden.length) visible.push(value.slice(start));
  return visible.join("");
}

function previewText(value: string): string {
  if (!value.includes("<")) return value;
  const source = publicTextSource(value);
  const text: string[] = [];
  let unfinished = "";
  const append = ({ chars }: { chars: string }) => text.push(chars);
  const ignore = () => undefined;
  const tokenizer = new Tokenizer({}, {
    onStartTag: ignore,
    onEndTag: ignore,
    onCharacter: append,
    onWhitespaceCharacter: append,
    onNullCharacter: ignore,
    onComment: ignore,
    onDoctype: ignore,
    onEof: ignore,
    onParseError(error) {
      if (error.code === "eof-in-tag") unfinished = source.slice(source.lastIndexOf("<"));
    },
  });
  tokenizer.write(source, true);
  return text.join("") + unfinished;
}

/** Discovery text only. Never project structured tool, attachment or private reasoning payloads. */
export function chatListPreview(content: string | undefined): string | undefined {
  if (!content) return undefined;
  if (content.includes("<workflow_evidence>")) return "Captured workflow for review";
  const visible = previewText(redactSecretText(content).value)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[\x60*_#]/g, "")
    .replace(/<(?=(?:script|style|think|analysis|tool_call|tool_result)\b)/gi, "‹")
    .replace(/\s+/g, " ").trim();
  return Array.from(redactSecretText(visible).value).slice(0, 160).join("") || undefined;
}
