import type { findRepeatedRecordRuns } from "./chat-repeated-records.js";

const START = "[Compact table data";
const END = "[End compact table]";
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

// A new summary invalidates the previous prefix. Keep each row addressable on
// the cold read, but spell out repeated categorical values once per column.
// This representation is only for the local provider, never the stored message.
function packRows(source: string): string {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(eol);
  const columns: Map<string, string>[] = [];
  const rows: string[] = [];
  let prefix: string | undefined;
  for (const line of lines) {
    const [label, ...values] = line.split(" | ");
    const match = /^((?:[\p{L}_-]{1,32} )?(?:\d+[.:-])*)(\d+)$/u.exec(label!);
    if (!match || values.length < 2 || (prefix !== undefined && prefix !== match[1])) return source;
    prefix = match[1];
    if (!columns.length) values.forEach(() => columns.push(new Map()));
    if (values.length !== columns.length) return source;

    let codes = "";
    for (const [index, value] of values.entries()) {
      if (!value || /[|\t\r\n]/u.test(value)) return source;
      const column = columns[index]!;
      if (!column.has(value)) {
        if (column.size === LETTERS.length) return source;
        column.set(value, LETTERS[column.size]!);
      }
      codes += column.get(value)!;
    }
    rows.push(match[2] + " " + codes);
  }
  const packed = [
    `${START}, ${rows.length} rows. ID suffix then one letter per column in order. Original separator " | ".]`,
    "ID prefix = " + JSON.stringify(prefix),
    ...columns.map((column, i) => {
      const key = Object.fromEntries(Array.from(column, ([value, code]) => [code, value]));
      return `Column ${i + 2} = ${JSON.stringify(key)}`;
    }),
    ...rows,
    END,
  ].join(eol);
  return packed.length * 2 < source.length ? packed : source;
}

// Favor the raw representation for quoting, lookups and calculations.
export function needsOriginalRows(text: string) {
  return /\b(?:verbatim|quote|raw|unchanged|reproduce|whitespace|bytes?|lines?|columns?|rows?|records?|entries|entry|count|tally|frequenc(?:y|ies)|how many|most often|least often|\d{3,}|\d+[.:-]\d+)\b/iu.test(
    text,
  );
}

export function compactLocalRecordTables(
  body: string,
  runs: ReturnType<typeof findRepeatedRecordRuns>,
  question: string,
) {
  if (body.includes(START) || body.includes(END) || needsOriginalRows(question)) return body;
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, { end }] of runs) {
    const gap = body.slice(cursor, start);
    // The preamble can specify how to read the data. Later gaps contain
    // exceptions and may quote identifiers; keep those gaps verbatim.
    if (!cursor && needsOriginalRows(gap)) return body;
    parts.push(gap, packRows(body.slice(start, end)));
    cursor = end;
  }
  return parts.join("") + body.slice(cursor);
}
