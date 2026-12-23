import type { ChatCitationRecord, MemoryCitationProvenance, MemoryRetrievalMatchSignals } from "@goatcitadel/contracts";
import { normalizeMathDelimiters } from "./math-delimiters";
import { readCodeRanges, readInlineCodeRanges } from "./streaming-markdown";

const RAW_HTML_BLOCK_RE = /<(script|style|svg|math|canvas)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const RAW_HTML_TAG_RE = /<\/?[A-Za-z][^>\n]{0,1000}>/g;
const RAW_HTML_DANGLING_TAG_RE = /<[A-Za-z][^<\n]{0,1000}$/gm;
const HTML_LINE_BREAK_RE = /<\s*br\s*\/?>/gi;
const HTML_BLOCK_BREAK_RE =
  /<\/?(?:address|article|aside|blockquote|div|dl|dt|dd|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)\b[^>]*>/gi;
const HTML_COMMENT_STRIP_MAX_PASSES = 20;

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
  apos: "'",
};

export function normalizeAssistantDisplayText(content: string): string {
  const decoded = decodeJsonUnicodeEscapes(content);
  return stripHtmlNoiseOutsideCode(decoded);
}

export function normalizeCitationDisplayText(content: string | undefined | null): string | undefined {
  if (!content) {
    return undefined;
  }
  const normalized = stripHtmlNoiseOutsideCode(decodeJsonUnicodeEscapes(content), false);
  return normalized.trim() || undefined;
}

export function isMemoryCitation(citation: ChatCitationRecord): boolean {
  return (
    citation.sourceType === "memory" || citation.url?.startsWith("memory://") === true || Boolean(citation.provenance)
  );
}

export function formatMemoryRetrievalStrategy(value: MemoryCitationProvenance["retrievalStrategy"]): string | null {
  switch (value) {
    case "semantic_vector":
      return "semantic vector";
    case "semantic_hints":
      return "semantic hints";
    case "lexical_recency":
      return "lexical/recency";
    default:
      return null;
  }
}

export function formatMemoryScore(value: number | undefined): string | null {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(3) : null;
}

export function formatMemorySignals(signals: MemoryRetrievalMatchSignals | undefined): string | null {
  if (!signals) {
    return null;
  }
  return [
    ["total", signals.totalScore],
    ["lexical", signals.lexicalScore],
    ["vector", signals.semanticVectorScore],
    ["hint", signals.semanticHintScore],
    ["recency", signals.recencyScore],
    ["diversity", signals.diversityScore],
  ]
    .map(([label, value]) => {
      const score = typeof value === "number" ? formatMemoryScore(value) : null;
      return score ? `${label} ${score}` : null;
    })
    .filter((value): value is string => Boolean(value))
    .join(" · ");
}

export function formatMemoryCitationMeta(provenance: MemoryCitationProvenance | undefined): string | null {
  if (!provenance) {
    return null;
  }
  return [
    formatMemoryRetrievalStrategy(provenance.retrievalStrategy),
    readNonEmptyString(provenance.relationScope),
    readNonEmptyString(provenance.freshness),
    provenance.sourceTimestamp ? `source ${provenance.sourceTimestamp}` : null,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" · ");
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const JSON_UNICODE_ESCAPE_TRIGGER_RE = /\\u[0-9a-fA-F]{4}/;

export function decodeJsonUnicodeEscapes(content: string): string {
  if (!JSON_UNICODE_ESCAPE_TRIGGER_RE.test(content)) {
    return content;
  }
  return content.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function stripHtmlNoiseOutsideCode(content: string, math = true): string {
  const parts = splitMarkdownFenceSegments(content);
  const normalized = parts
    .map((part) => (part.kind === "code" ? part.value : stripHtmlNoise(part.value, math)))
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized || !looksLikeHtml(content)) {
    return normalized;
  }
  return "HTML-only content omitted.";
}

/** `math` also turns the math delimiters models write into the `$$` form Chat renders (see normalizeMathDelimiters). */
function stripHtmlNoise(content: string, math = true): string {
  const stripped = stripHtmlNoiseOutsideInlineCode(content);
  return math ? normalizeMathOutsideCode(stripped) : stripped;
}

/**
 * Math delimiters rewritten in prose only. Every code node the parser finds stays as written, inline or block: an
 * indented block or a fence inside a quote or list (top-level fences never reach here), so the code and its Copy
 * button keep `\[x\]` and `$x$` intact.
 */
function normalizeMathOutsideCode(text: string): string {
  if (!text.includes("$") && !text.includes("\\")) return text;
  const ranges = readCodeRanges(text);
  if (ranges.length === 0) return normalizeMathDelimiters(text);
  let marker = "\u0000goat-math-code";
  while (text.includes(marker)) marker += "_";
  const code: string[] = [];
  let shielded = "";
  let cursor = 0;
  for (const range of ranges) {
    shielded += `${text.slice(cursor, range.start)}${marker}:${code.length}\u0000`;
    code.push(text.slice(range.start, range.end));
    cursor = range.end;
  }
  shielded += text.slice(cursor);
  return normalizeMathDelimiters(shielded).replace(
    new RegExp(`${marker}:(\\d+)\\x00`, "g"),
    (token, index: string) => code[Number(index)] ?? token,
  );
}

function stripHtmlNoiseOutsideInlineCode(content: string): string {
  const ranges = readInlineCodeRanges(content);
  if (ranges.length === 0) return stripHtmlNoiseProse(content);

  // Shield literal code before the prose-only HTML cleanup. Whole HTML blocks
  // surrounding a span still disappear, and collision checks include decoded
  // and stripped prose so user text cannot impersonate a shield token.
  let marker = "\u0000goat-code";
  const proseProbe = stripHtmlNoiseProse(content);
  while (content.includes(marker) || proseProbe.includes(marker)) marker += "_";
  const code: string[] = [];
  const parts: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
    parts.push(content.slice(cursor, range.start), `${marker}:${code.length}\u0000`);
    code.push(content.slice(range.start, range.end));
    cursor = range.end;
  }
  parts.push(content.slice(cursor));
  return stripHtmlNoiseProse(parts.join("")).replace(
    new RegExp(`${marker}:(\\d+)\\x00`, "g"),
    (token, index: string) => code[Number(index)] ?? token,
  );
}

function stripHtmlNoiseProse(content: string): string {
  return stripRawHtmlComments(decodeBasicHtmlEntities(content))
    .replace(RAW_HTML_BLOCK_RE, " ")
    .replace(HTML_LINE_BREAK_RE, "\n")
    .replace(HTML_BLOCK_BREAK_RE, "\n")
    .replace(RAW_HTML_TAG_RE, "")
    .replace(RAW_HTML_DANGLING_TAG_RE, "")
    .split("\n")
    .map(preserveMarkdownIndentation)
    .join("\n");
}

type MarkdownFenceSegment = { kind: "text" | "code"; value: string };

function splitMarkdownFenceSegments(content: string): MarkdownFenceSegment[] {
  const segments: MarkdownFenceSegment[] = [];
  let inFence = false;
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;
  let textStart = 0;
  let codeStart = -1;
  let lineStart = 0;

  for (let index = 0; index <= content.length; index += 1) {
    const hasLineBreak = index < content.length && content[index] === "\n";
    const atLineEnd = index === content.length || hasLineBreak;
    if (!atLineEnd) {
      continue;
    }
    const line = content.slice(lineStart, index);
    if (!inFence) {
      const opening = matchMarkdownFenceOpening(line);
      if (opening) {
        const lineEnd = index + (hasLineBreak ? 1 : 0);
        if (lineStart > textStart) {
          segments.push({ kind: "text", value: content.slice(textStart, lineStart) });
        }
        codeStart = lineStart;
        if (hasSameLineFenceClose(line, opening.char, opening.length, opening.start + opening.length)) {
          segments.push({ kind: "code", value: content.slice(codeStart, lineEnd) });
          textStart = lineEnd;
          codeStart = -1;
        } else {
          inFence = true;
          fenceChar = opening.char;
          fenceLength = opening.length;
        }
      }
    } else if (fenceChar && matchMarkdownFenceClosing(line, fenceChar, fenceLength)) {
      const lineEnd = index + (hasLineBreak ? 1 : 0);
      segments.push({ kind: "code", value: content.slice(codeStart, lineEnd) });
      textStart = lineEnd;
      codeStart = -1;
      inFence = false;
      fenceChar = null;
      fenceLength = 0;
    }
    lineStart = index + 1;
  }

  if (inFence && codeStart >= 0) {
    segments.push({ kind: "code", value: content.slice(codeStart) });
    textStart = content.length;
  }
  if (textStart < content.length) {
    segments.push({ kind: "text", value: content.slice(textStart) });
  }
  return segments.length > 0 ? segments : [{ kind: "text", value: "" }];
}

function matchMarkdownFenceOpening(line: string): { char: "`" | "~"; length: number; start: number } | null {
  const match = /^( {0,3})(`{3,}|~{3,})/.exec(line);
  if (!match) {
    return null;
  }
  const marker = match[2]!;
  return { char: marker[0] as "`" | "~", length: marker.length, start: match[1]!.length };
}

function matchMarkdownFenceClosing(line: string, fenceChar: "`" | "~", fenceLength: number): boolean {
  // Char-wise equivalent of /^ {0,3}<marker run of >= fenceLength>\s*$/ --
  // this runs once per line inside every fence, so it must not compile a
  // RegExp per call.
  let index = 0;
  while (index < 3 && line[index] === " ") {
    index += 1;
  }
  let run = 0;
  while (line[index + run] === fenceChar) {
    run += 1;
  }
  if (run < fenceLength) {
    return false;
  }
  return line.slice(index + run).trim().length === 0;
}

function hasSameLineFenceClose(line: string, fenceChar: "`" | "~", fenceLength: number, searchStart: number): boolean {
  for (let index = searchStart; index <= line.length - fenceLength; index += 1) {
    if (line[index] !== fenceChar) {
      continue;
    }
    let markerLength = 0;
    while (line[index + markerLength] === fenceChar) {
      markerLength += 1;
    }
    if (markerLength >= fenceLength && line.slice(index + markerLength).trim().length === 0) {
      return true;
    }
    index += Math.max(0, markerLength - 1);
  }
  return false;
}

function preserveMarkdownIndentation(line: string): string {
  const indent = /^[ \t\f\v]*/.exec(line)?.[0] ?? "";
  const rest = line
    .slice(indent.length)
    .replace(/[ \t\f\v]{2,}/g, " ")
    .trimEnd();
  return `${indent}${rest}`;
}

function stripRawHtmlComments(content: string): string {
  let output = content;
  for (let pass = 0; pass < HTML_COMMENT_STRIP_MAX_PASSES; pass += 1) {
    const next = stripRawHtmlCommentsOnce(output);
    if (next === output) {
      return next;
    }
    output = next;
  }
  return output;
}

function stripRawHtmlCommentsOnce(content: string): string {
  let output = "";
  const closer = /--!?>/g;
  let cursor = 0;
  while (cursor < content.length) {
    const start = content.indexOf("<!--", cursor);
    if (start === -1) {
      output += content.slice(cursor);
      break;
    }
    output += content.slice(cursor, start);
    if (content.startsWith(">", start + 4) || content.startsWith("->", start + 4)) {
      cursor = start + (content[start + 4] === ">" ? 5 : 6);
      continue;
    }
    closer.lastIndex = start + 4;
    if (!closer.test(content)) {
      const residualClose = content.indexOf(">", start + 4);
      if (residualClose !== -1 && residualClose - start <= 8) {
        cursor = residualClose + 1;
        continue;
      }
      break;
    }
    cursor = closer.lastIndex;
  }
  return output;
}

function decodeBasicHtmlEntities(content: string): string {
  return content.replace(/&(#x?[0-9a-fA-F]+|[A-Za-z]+);/g, (match, entity: string) => {
    const named = HTML_ENTITIES[entity.toLowerCase()];
    if (named !== undefined) {
      return named;
    }
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const value = Number.parseInt(entity.slice(2), 16);
      return decodeCodePoint(value) ?? match;
    }
    if (entity.startsWith("#")) {
      const value = Number.parseInt(entity.slice(1), 10);
      return decodeCodePoint(value) ?? match;
    }
    return match;
  });
}

function decodeCodePoint(value: number): string | undefined {
  if (!Number.isFinite(value)) {
    return undefined;
  }
  try {
    return String.fromCodePoint(value);
  } catch {
    return undefined;
  }
}

function looksLikeHtml(content: string): boolean {
  return (content.includes("<!--") && /--!?>/.test(content)) || /<\/?[A-Za-z][^>\n]{0,1000}>/.test(content);
}

// ---------------------------------------------------------------------------
// Incremental streaming normalization
//
// `normalizeAssistantDisplayText` re-runs the full strip pipeline over the
// entire accumulated message on every streaming flush (~60/s), which is O(n)
// per token and O(n^2) cumulative over a long answer — and it sits UPSTREAM of
// the renderer's O(delta) `splitIncremental` engine, defeating it. The engine
// below mirrors that engine's carried-state approach: it finalizes the
// normalized output for completed, append-immutable regions of the input and
// re-normalizes only the still-mutable tail on each push.
//
// Equivalence guarantee: `normalizeAssistantDisplayTextIncremental` returns a
// value byte-identical to `normalizeAssistantDisplayText(content)` for every
// prefix of the stream. Safety rests on which regions are append-immutable:
//   * Only whole, newline-terminated lines are ever consumed. None of the
//     pipeline's tokens (`\uXXXX` escapes, HTML entities, `<!--`, `-->`,
//     single tags, fence markers) can span a newline, so a completed line's
//     decoding and tokenization never change under append.
//   * A completed fence segment (opened AND closed) is normalized whole; its
//     bytes are final and `stripHtmlNoise` runs per segment from scratch, so
//     the result is exact by construction.
//   * Within the still-growing final text segment, a prefix is finalized only
//     while it contains NO `<!--` and NO raw-HTML block-element opener
//     (`<script|style|svg|math|canvas`) or unresolved inline-code delimiters.
//     Those constructs can extend across lines and retroactively re-interpret
//     earlier text (comment stripping and RAW_HTML_BLOCK_RE); with none
//     present, `stripHtmlNoise` distributes over the cut. When one appears,
//     finalization simply stops until the segment completes — equivalence is
//     preserved and only the perf win degrades to the from-scratch cost.
//   * A text prefix is cut only where the markdown parser (which decides which
//     lines are code, and so keep their math as written) is in the state a
//     fresh document starts in, so the tail parses alone exactly as it does in
//     place. Lines are judged as the parser sees them, after the line-local
//     HTML strip. Three places qualify, all with no blocker open:
//       - after a blank line with no list item, quote or footnote open;
//       - at a non-blank line at column 0 after a blank line, which closes any
//         such container (a container-opening line, `- `, `1. `, `>`, carries
//         its own context into the tail);
//       - at each line of a top-level indented code block (one that began
//         after a blank line with no container open), so a long block or
//         listing is not re-normalized on every chunk.
//     Any other line can still continue a list item or a paragraph above it
//     (an indented continuation, a lazy line), and cut there the tail would
//     lose that context. A `$$` math block or an HTML block that survives the
//     strip (`<?`, `<pre <`) runs across blank lines and keeps every later
//     line inside it, so once a line could open one, its text segment takes no
//     further cuts. Lines inside a blocked region count as an unknown context.
//   * The trailing `\n{3,}` collapse is per-maximal-run, so collapsing within
//     each finalized piece and again across each seam (including the final
//     assembly seam) reproduces the global collapse; `.trim()` and the
//     HTML-only fallback are applied to the assembled value per push and
//     never baked into carried state.
// If a push is not a pure append of the previous content, the engine resets
// and rescans from scratch, so it can never diverge.
// ---------------------------------------------------------------------------

/** A non-blank line at column 0: after a blank line it cannot continue a list item or a paragraph. */
const STARTS_AT_COLUMN_ZERO_RE = /^\S/;

const BLANK_LINE_RE = /^\s*$/;

/** Indented four columns or more: code at the top level after a blank line, never a container opener. */
const INDENTED_CODE_LINE_RE = /^(?: {4}| {0,3}\t)/;

/** A line that may open a list item, quote or footnote, whose content can continue after blank lines. */
const CONTAINER_OPENER_RE = /^ {0,3}(?:[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>|\[\^)/;

/**
 * A line (behind any container markers) that may open a `$$` math block or an HTML block left after the strip; both
 * run across blank lines, so no later line of the text segment is a fresh parse.
 */
const SPANNING_BLOCK_OPENER_RE = /^[ \t]*(?:(?:[>*+-]|\d{1,9}[.)]|\[\^[^\]\n]*\]:)[ \t]*)*(?:<|\$\$)/m;

/** A raw line whose first character survives the HTML strip, so a blocked line's column can be read before it. */
const KEEPS_FIRST_CHARACTER_RE = /^[^\s<&]/;

const TEXT_FINALIZE_BLOCKER_RE = /<(?:script|style|svg|math|canvas)\b|<!--/i;

/**
 * Blocker detection must see what `stripHtmlNoise` will eventually see: that
 * pipeline decodes HTML entities BEFORE stripping, so an entity-encoded
 * opener (`&lt;script&gt;`, `&#60;style&#62;`, `&lt;!--`) materializes only
 * after decoding. Testing the raw line would finalize the opener's line
 * separately from its closer and diverge from the one-shot normalizer.
 * Entities never span newlines, so decoding line-by-line is exact; the raw
 * test stays first as the cheap fast path (decoding cannot remove a raw `<`).
 */
function lineBlocksTextFinalization(line: string): boolean {
  if (line.includes("`") || TEXT_FINALIZE_BLOCKER_RE.test(line)) {
    return true;
  }
  return line.includes("&") && TEXT_FINALIZE_BLOCKER_RE.test(decodeBasicHtmlEntities(line));
}

const TEXT_FINALIZE_CLOSER_CANDIDATE_RE = /--!?>|<\/(?:script|style|svg|math|canvas)\b/i;

/** A block closer whose terminating `>` has not arrived yet (`</script` at region end). */
const TEXT_FINALIZE_DANGLING_CLOSER_RE = /<\/(?:script|style|svg|math|canvas)\b[^>]*$/i;

/** Cheap trigger: only lines that could complete a blocked construct pay the region re-check. */
function lineMayCloseBlockedRegion(line: string): boolean {
  if (line.includes("`") || TEXT_FINALIZE_CLOSER_CANDIDATE_RE.test(line)) {
    return true;
  }
  return line.includes("&") && TEXT_FINALIZE_CLOSER_CANDIDATE_RE.test(decodeBasicHtmlEntities(line));
}

/**
 * While a dangling `</name` closer is pending its `>` (RAW_HTML_BLOCK_RE
 * tolerates whitespace, including newlines, before the terminator), any line
 * that supplies a `>` may complete the block.
 */
function lineMayCompletePendingTagClose(line: string): boolean {
  if (line.includes(">")) {
    return true;
  }
  return line.includes("&") && decodeBasicHtmlEntities(line).includes(">");
}

/** True when the decoded region ends in a block closer still awaiting its `>`. */
function regionEndsWithDanglingCloser(decodedRegion: string): boolean {
  return TEXT_FINALIZE_DANGLING_CLOSER_RE.test(decodedRegion);
}

/**
 * A blocked region may finalize once the multi-line constructs that blocked it
 * have all closed: run the same first strip stages the one-shot normalizer
 * applies (entity decode, multi-pass comment removal, block-element removal)
 * and check that no opener survives. Because consumption seams always fall on
 * newline boundaries, a residual-opener-free region cannot combine with later
 * content to form a new construct across the seam (comment/block openers
 * require literal adjacency, and interior removals never delete the seam
 * newline), so `stripHtmlNoise(region) + stripHtmlNoise(rest)` matches the
 * one-shot result. Regions whose residual still carries an opener (e.g. a
 * genuinely unclosed block, or pathological nested-comment fragments) simply
 * stay blocked: correctness is preserved by tail re-normalization, only the
 * O(delta) amortization is deferred.
 */
function blockedRegionCanFinalize(region: string): boolean {
  const parts: string[] = [];
  let cursor = 0;
  for (const range of readInlineCodeRanges(region)) {
    parts.push(region.slice(cursor, range.start), region.slice(range.start, range.end).replace(/[^\n]/g, " "));
    cursor = range.end;
  }
  parts.push(region.slice(cursor));
  const prose = decodeBasicHtmlEntities(parts.join(""));
  // Backticks are also close candidates now. They must not finalize an HTML
  // comment before its own closer arrives and expose the following lines.
  if (prose.lastIndexOf("<!--") > Math.max(prose.lastIndexOf("-->"), prose.lastIndexOf("--!>"))) return false;
  const residual = stripRawHtmlComments(prose).replace(RAW_HTML_BLOCK_RE, " ");
  if (TEXT_FINALIZE_BLOCKER_RE.test(residual)) return false;
  // An unmatched opener can pair with a later line. Do not finalize its HTML
  // cleanup before the parser can classify that future code span.
  for (let index = 0; index < residual.length; index++) {
    if (residual[index] === "\\") index += 1;
    else if (residual[index] === "`") return false;
  }
  return true;
}

export interface IncrementalDisplayTextState {
  /** Full raw content seen on the previous push; used to detect non-append deltas. */
  raw: string;
  /** Decoded prefix bookkeeping: decoded[0, consumedEnd) has been normalized into `completedOut`. */
  consumedEnd: number;
  /** Fence-scan position (>= consumedEnd): completed lines before this are classified. */
  fenceScanEnd: number;
  /** Fence state at `fenceScanEnd`. */
  inFence: boolean;
  fenceChar: "`" | "~" | null;
  fenceLength: number;
  /** True when the growing text segment contains a construct that blocks prefix finalization. */
  textBlocked: boolean;
  /**
   * Start of the latest completed text line where the parser is in a fresh
   * document's state (see the cut rules above). Text finalizes only up to
   * here: any other line may continue a list item or paragraph above it, so
   * it must stay in the tail with that context.
   */
  safeTextCut: number;
  /** True when the parser saw a blank line just before the walk, or the walk sits at a text segment's start. */
  previousTextLineBlank: boolean;
  /** True when a list item, quote or footnote may be open, or a blocked line left the context unknown. */
  textContainerOpen: boolean;
  /** True while the walk is inside a top-level indented code block. */
  inIndentedCode: boolean;
  /** True once a line of this text segment may have opened a block that runs across blank lines. */
  textSpanningBlock: boolean;
  /**
   * True when the blocked region ends in a `</name` closer still awaiting its
   * terminating `>` (which RAW_HTML_BLOCK_RE allows on a later line): the
   * next `>`-bearing line must re-run the region check even though it carries
   * no closer token of its own.
   */
  pendingTagClose: boolean;
  /** Normalized output for decoded[0, consumedEnd), internally `\n{3,}`-collapsed, untrimmed. */
  completedOut: string;
  /** looksLikeHtml component flags over decoded[0, consumedEnd) (monotone under append). */
  seenCommentOpen: boolean;
  seenCommentClose: boolean;
  seenTag: boolean;
  /** Index the most recent push began its line walk from (perf instrumentation). */
  lastWalkStart: number;
  /**
   * True while no `\uXXXX` escape trigger has been seen anywhere in `raw`.
   * Lets each append test only the delta (plus a 5-char boundary window for
   * escapes split across pushes) instead of regex-scanning the whole
   * accumulated string per flush. Monotone: once false, stays false until a
   * non-append reset.
   */
  rawEscapeFree: boolean;
}

export function createIncrementalDisplayTextState(): IncrementalDisplayTextState {
  return {
    raw: "",
    consumedEnd: 0,
    fenceScanEnd: 0,
    inFence: false,
    fenceChar: null,
    fenceLength: 0,
    textBlocked: false,
    safeTextCut: 0,
    previousTextLineBlank: true,
    textContainerOpen: false,
    inIndentedCode: false,
    textSpanningBlock: false,
    pendingTagClose: false,
    completedOut: "",
    seenCommentOpen: false,
    seenCommentClose: false,
    seenTag: false,
    lastWalkStart: 0,
    rawEscapeFree: true,
  };
}

function resetIncrementalDisplayTextState(state: IncrementalDisplayTextState): void {
  state.consumedEnd = 0;
  state.fenceScanEnd = 0;
  state.inFence = false;
  state.fenceChar = null;
  state.fenceLength = 0;
  state.textBlocked = false;
  state.safeTextCut = 0;
  state.previousTextLineBlank = true;
  state.textContainerOpen = false;
  state.inIndentedCode = false;
  state.textSpanningBlock = false;
  state.pendingTagClose = false;
  state.completedOut = "";
  state.seenCommentOpen = false;
  state.seenCommentClose = false;
  state.seenTag = false;
  state.lastWalkStart = 0;
  state.rawEscapeFree = true;
}

function countTrailingNewlines(value: string): number {
  let count = 0;
  while (count < value.length && value[value.length - 1 - count] === "\n") {
    count += 1;
  }
  return count;
}

function countLeadingNewlines(value: string): number {
  let count = 0;
  while (count < value.length && value[count] === "\n") {
    count += 1;
  }
  return count;
}

/** Joins two internally-collapsed pieces, collapsing the `\n` run that spans the seam. */
function joinCollapsed(left: string, right: string): string {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  const trailing = countTrailingNewlines(left);
  const leading = countLeadingNewlines(right);
  if (trailing + leading >= 3) {
    return `${left.slice(0, left.length - trailing)}\n\n${right.slice(leading)}`;
  }
  return left + right;
}

function collapseNewlineRuns(value: string): string {
  return value.replace(/\n{3,}/g, "\n\n");
}

function noteLooksLikeHtmlSignals(state: IncrementalDisplayTextState, piece: string): void {
  state.seenCommentOpen = state.seenCommentOpen || piece.includes("<!--");
  state.seenCommentClose = state.seenCommentClose || /--!?>/.test(piece);
  state.seenTag = state.seenTag || /<\/?[A-Za-z][^>\n]{0,1000}>/.test(piece);
}

/** Consumes decoded[state.consumedEnd, end) as one already-safe piece of normalized output. */
function consumePiece(state: IncrementalDisplayTextState, decoded: string, end: number, kind: "text" | "code"): void {
  const piece = decoded.slice(state.consumedEnd, end);
  if (piece) {
    const normalized = kind === "code" ? piece : stripHtmlNoise(piece);
    state.completedOut = joinCollapsed(state.completedOut, collapseNewlineRuns(normalized));
    noteLooksLikeHtmlSignals(state, piece);
  }
  state.consumedEnd = end;
}

/** A text segment is parsed on its own on both paths, so it starts in a fresh document's state. */
function startTextSegment(state: IncrementalDisplayTextState): void {
  state.previousTextLineBlank = true;
  state.textContainerOpen = false;
  state.inIndentedCode = false;
  state.textSpanningBlock = false;
}

/**
 * Whether a cut before `line` leaves the tail parsing alone exactly as it does in place. `parsed` is the line's first
 * line as the parser sees it, or null while a blocked region hides that.
 */
function isFreshParseCut(state: IncrementalDisplayTextState, line: string, parsed: string | null): boolean {
  if (state.textBlocked || state.textSpanningBlock) return false;
  if (state.previousTextLineBlank && !state.textContainerOpen) return true;
  const first = parsed ?? (KEEPS_FIRST_CHARACTER_RE.test(line) ? line : "");
  if (state.previousTextLineBlank && STARTS_AT_COLUMN_ZERO_RE.test(first)) return true;
  return parsed !== null && state.inIndentedCode && INDENTED_CODE_LINE_RE.test(parsed) && !BLANK_LINE_RE.test(parsed);
}

/** Tracks the parser's block context through lines it sees as written (after the line-local strip). */
function noteParsedTextLines(state: IncrementalDisplayTextState, lines: readonly string[]): void {
  for (const line of lines) {
    if (BLANK_LINE_RE.test(line)) {
      state.previousTextLineBlank = true;
      continue;
    }
    if (INDENTED_CODE_LINE_RE.test(line)) {
      state.inIndentedCode =
        state.inIndentedCode || (state.previousTextLineBlank && !state.textContainerOpen && !state.textSpanningBlock);
    } else {
      state.inIndentedCode = false;
      if (CONTAINER_OPENER_RE.test(line)) state.textContainerOpen = true;
      else if (state.previousTextLineBlank && STARTS_AT_COLUMN_ZERO_RE.test(line)) state.textContainerOpen = false;
    }
    // A code line opens nothing; any other line may open a block that runs across blank lines.
    if (!state.inIndentedCode && SPANNING_BLOCK_OPENER_RE.test(line)) state.textSpanningBlock = true;
    state.previousTextLineBlank = false;
  }
}

/** A blocked line hides what the parser will see, so nothing is assumed about the context after it. */
function noteUnknownTextLine(state: IncrementalDisplayTextState): void {
  state.previousTextLineBlank = false;
  state.textContainerOpen = true;
  state.inIndentedCode = false;
}

/**
 * Advance the carried normalization state with the latest accumulated raw
 * `content` and return the same value as `normalizeAssistantDisplayText`.
 * Mutates `state` in place.
 */
export function normalizeAssistantDisplayTextIncremental(state: IncrementalDisplayTextState, content: string): string {
  if (content.length < state.raw.length || !content.startsWith(state.raw)) {
    resetIncrementalDisplayTextState(state);
    state.raw = "";
  }
  // Escape detection scans only the appended delta plus a 5-char boundary
  // window (a `\uXXXX` token is 6 chars, so any escape completed by new
  // characters starts at or after previousLength - 5). This keeps the
  // escape-free common case at O(delta) per flush instead of re-running the
  // trigger regex over the whole accumulated string.
  if (state.rawEscapeFree) {
    const scanFrom = Math.max(0, state.raw.length - 5);
    if (JSON_UNICODE_ESCAPE_TRIGGER_RE.test(content.slice(scanFrom))) {
      state.rawEscapeFree = false;
    }
  }
  state.raw = content;
  // When escapes are present, decoding stays whole-string (escape tokens
  // never span the completed-line boundary, so the decoded prefix before
  // `consumedEnd` is append-stable and carried indices stay valid).
  const decoded = state.rawEscapeFree ? content : decodeJsonUnicodeEscapes(content);
  state.lastWalkStart = state.fenceScanEnd;

  // Walk newly completed lines, consuming append-immutable regions.
  let lineStart = state.fenceScanEnd;
  for (
    let newlineIndex = decoded.indexOf("\n", lineStart);
    newlineIndex !== -1;
    newlineIndex = decoded.indexOf("\n", lineStart)
  ) {
    const line = decoded.slice(lineStart, newlineIndex);
    const lineEnd = newlineIndex + 1;
    if (!state.inFence) {
      const opening = matchMarkdownFenceOpening(line);
      if (opening) {
        // The pending text region before the fence is now a completed
        // segment: normalize it whole (openers inside it are fine — the
        // segment's bytes are final and stripHtmlNoise runs per segment).
        consumePiece(state, decoded, lineStart, "text");
        state.textBlocked = false;
        state.pendingTagClose = false;
        if (hasSameLineFenceClose(line, opening.char, opening.length, opening.start + opening.length)) {
          consumePiece(state, decoded, lineEnd, "code");
          startTextSegment(state);
        } else {
          state.inFence = true;
          state.fenceChar = opening.char;
          state.fenceLength = opening.length;
        }
      } else {
        // Everything before an unblocked line is unblocked text, so its start
        // is a safe cut when the parser reads it as a fresh document would.
        const lineBlocks = state.textBlocked || lineBlocksTextFinalization(line);
        // The line as the parser sees it: the HTML strip is line-local outside a blocked region (`<br>` and block
        // tags may still split it into several lines).
        const parsedLines = lineBlocks ? null : stripHtmlNoiseProse(line).split("\n");
        if (isFreshParseCut(state, line, parsedLines?.[0] ?? null)) {
          state.safeTextCut = lineStart;
        }
        if (parsedLines) noteParsedTextLines(state, parsedLines);
        else noteUnknownTextLine(state);
        if (!state.textBlocked && lineBlocks) {
          state.textBlocked = true;
        }
        // Same-pass close check so an inline `<script>x</script>` line (or the
        // closing line of a multi-line block) resumes prefix finalization
        // instead of anchoring the mutable tail at the opener forever. A
        // dangling `</name` closer keeps `pendingTagClose` armed so the line
        // that finally supplies the terminating `>` re-runs the check too.
        if (
          state.textBlocked &&
          (lineMayCloseBlockedRegion(line) || (state.pendingTagClose && lineMayCompletePendingTagClose(line)))
        ) {
          const region = decoded.slice(state.consumedEnd, lineEnd);
          if (blockedRegionCanFinalize(region)) {
            state.textBlocked = false;
            state.pendingTagClose = false;
            // What the closed region leaves after the strip may open a block that runs across blank lines.
            if (SPANNING_BLOCK_OPENER_RE.test(stripHtmlNoiseOutsideInlineCode(region))) state.textSpanningBlock = true;
          } else {
            state.pendingTagClose = regionEndsWithDanglingCloser(decodeBasicHtmlEntities(region));
          }
        }
      }
    } else if (state.fenceChar && matchMarkdownFenceClosing(line, state.fenceChar, state.fenceLength)) {
      consumePiece(state, decoded, lineEnd, "code");
      // The next line opens a new text segment, normalized on its own on both paths.
      startTextSegment(state);
      state.inFence = false;
      state.fenceChar = null;
      state.fenceLength = 0;
    }
    lineStart = lineEnd;
  }
  state.fenceScanEnd = lineStart;

  // Outside a fence, the text before the safe cut is an opener-free prefix
  // that no later line can re-read: finalize it in one batch. The cut never
  // advances inside a blocked region, so it stays valid while blocked.
  if (!state.inFence && state.safeTextCut > state.consumedEnd) {
    consumePiece(state, decoded, state.safeTextCut, "text");
  }

  // Re-normalize the still-mutable tail from scratch each push. Its leading
  // segment boundary matches the from-scratch scan: an open fence's opening
  // line and any finalization-blocking text both stay inside the tail.
  const tail = decoded.slice(state.consumedEnd);
  let tailOut = "";
  if (tail) {
    tailOut = collapseNewlineRuns(
      splitMarkdownFenceSegments(tail)
        .map((part) => (part.kind === "code" ? part.value : stripHtmlNoise(part.value)))
        .join(""),
    );
  }
  const assembled = joinCollapsed(state.completedOut, tailOut).trim();
  if (assembled) {
    return assembled;
  }
  const commentPair =
    (state.seenCommentOpen || tail.includes("<!--")) && (state.seenCommentClose || /--!?>/.test(tail));
  const anyTag = state.seenTag || /<\/?[A-Za-z][^>\n]{0,1000}>/.test(tail);
  return commentPair || anyTag ? "HTML-only content omitted." : "";
}
