import { redactSecretText, type ChatMessageRecord } from "@goatcitadel/contracts";
import { estimateTokensFromText } from "@goatcitadel/memory-core";

export interface ChatSourceBlock {
  start: number;
  end: number;
  language: string;
  path?: string;
}

const SOURCE_LANGUAGE =
  /^(?:typescript|tsx?|javascript|jsx?|python|py|rust|rs|go|java|kotlin|swift|ruby|php|c|cpp|csharp|cs|sql|scala|vue|svelte|dart|lua|bash|sh|powershell)$/iu;
const FILE_LABEL = /^(?:[\w@.+-]+\/)*[\w@.+-]+\.[a-z0-9]{1,10}$/iu;

/**
 * Recognize whole, explicitly typed source fences. Never treat an arbitrary
 * paragraph, a document fence or a partial paste as replaceable source.
 * Offsets are UTF-16 offsets into the original, including CRLFs.
 */
export function findChatSourceBlocks(content: string): Map<number, ChatSourceBlock> {
  const blocks = new Map<number, ChatSourceBlock>();
  if (content.length < 1024 || content.length > 1_048_576 || !/(?:\x60{3}|~~~)/u.test(content)) return blocks;
  let open: { start: number; marker: string; language: string; path?: string } | undefined;
  let prior: { start: number; line: string } | undefined;
  for (const line of content.matchAll(/[^\n]+/gu)) {
    const raw = line[0].replace(/\r$/u, "");
    const fence = /^ {0,3}(\x60{3,}|~{3,})(.*)$/u.exec(raw);
    if (!fence) {
      prior = { start: line.index, line: raw };
      continue;
    }
    const marker = fence[1]!;
    const label = fence[2]!.trim();
    if (!open) {
      const path =
        prior &&
        line.index - prior.start - prior.line.length <= 2 &&
        prior.line.length <= 180 &&
        FILE_LABEL.test(prior.line)
          ? prior.line
          : undefined;
      open = { start: path ? prior!.start : line.index, path, marker, language: label };
    } else {
      // Leave ambiguous or nested fences unchanged. The continuity scanner
      // must never mistake their contents for fresh operator instructions.
      if (label || open.marker !== marker) return new Map();
      const end = line.index + raw.length;
      if (end - open.start >= 1024 && SOURCE_LANGUAGE.test(open.language)) {
        const { start, language, path } = open;
        blocks.set(start, { start, end, language, path });
      }
      open = undefined;
    }
    prior = undefined;
  }
  return open ? new Map() : blocks;
}

export function sourcePasteTokens(message: ChatMessageRecord): number {
  if (
    message.role !== "user" ||
    message.actorType !== "user" ||
    message.sourceAuthority !== "operator" ||
    message.parentDelegationStepId
  )
    return 0;
  let tokens = 0;
  for (const block of findChatSourceBlocks(message.content).values()) {
    tokens += estimateTokensFromText(message.content.slice(block.start, block.end));
  }
  return tokens;
}

/** Reserve up to a quarter-window for a similar next paste, including on short follow-ups. */
export function recentSourceReserve(records: ChatMessageRecord[], contextWindow: number): number {
  const limit = Math.floor(contextWindow / 4);
  let largest = 0;
  for (const message of records.slice(-6)) {
    largest = Math.max(largest, sourcePasteTokens(message));
    if (largest >= limit) return limit;
  }
  return largest;
}

/** A bounded, non-authoritative index. The transcript owns the exact source. */
export function describeChatSourceBlock(content: string, block: ChatSourceBlock): string {
  const source = content.slice(block.start, block.end);
  // Keep the public API ahead of internal declarations. Limit both the scan
  // and the rendered list, and never cut a symbol or literal mid-name.
  const exported = new Set<string>();
  const internal = new Set<string>();
  const declarations =
    /^(export[ \t]+(?:default[ \t]+)?)?(?:async[ \t]+)?(?:function|class|interface|type|def|fn|func|struct|enum|const)[ \t]+([A-Za-z_$][\w$]{0,75})\b(?:[ \t]*=[ \t]*([0-9][0-9_]{0,9})[ \t]*;[ \t]*$)?/gmu;
  for (const match of source.matchAll(declarations)) {
    const name = match[2]!;
    if (/secret|password|credential|api_?key|private_?key|access_?token/iu.test(name)) continue;
    const names = match[1] ? exported : internal;
    if (names.size < 12) names.add(match[3] ? name + "=" + match[3] : name);
    if (exported.size >= 12) break;
  }
  let symbols = "";
  for (const name of new Set([...exported, ...internal])) {
    const next = symbols ? symbols + ", " + name : name;
    if (next.length > 256) break;
    symbols = next;
  }
  const label = block.path ?? block.language;
  return redactSecretText(
    "Source " + label + (symbols ? " (" + symbols + ")" : "") + ". Reopen this range for exact code.",
    { env: process.env },
  ).value;
}
