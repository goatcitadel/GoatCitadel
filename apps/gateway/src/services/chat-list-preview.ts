import { redactSecretText } from "@goatcitadel/contracts";
import { Tokenizer, TokenizerMode } from "parse5";

const HIDDEN = new Set(["think", "thinking", "analysis", "tool_call", "tool_result", "script", "style"]);

function previewText(value: string): string {
  if (!value.includes("<")) return value;
  // Consume tokens in source order. DOM tree repair can move private text
  // out of a hidden element (for instance when a div closes a paragraph).
  const hidden: string[] = [];
  const text: string[] = [];
  const append = ({ chars }: { chars: string }) => {
    if (!hidden.length) text.push(chars);
  };
  const ignore = () => undefined;
  const tokenizer = new Tokenizer({}, {
    onStartTag({ tagName }) {
      if (HIDDEN.has(tagName)) hidden.push(tagName);
      if (tagName === "script" || tagName === "style") tokenizer.state = TokenizerMode.RAWTEXT;
    },
    onEndTag({ tagName }) {
      if (hidden.at(-1) === tagName) hidden.pop();
    },
    onCharacter: append,
    onWhitespaceCharacter: append,
    onNullCharacter: ignore,
    onComment: ignore,
    onDoctype: ignore,
    onEof: ignore,
  });
  tokenizer.write(value, true);
  return text.join("");
}

/** Discovery text only. Never project structured tool, attachment or private reasoning payloads. */
export function chatListPreview(content: string | undefined): string | undefined {
  if (!content) return undefined;
  if (content.includes("<workflow_evidence>")) return "Captured workflow for review";
  const visible = previewText(redactSecretText(content).value)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[\x60*_#]/g, "")
    .replace(/<(?=[a-z!/?])/gi, "‹")
    .replace(/\s+/g, " ").trim();
  return Array.from(redactSecretText(visible).value).slice(0, 160).join("") || undefined;
}
