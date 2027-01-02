/**
 * Find long runs of numbered, low-cardinality records in old text pasted into
 * Chat. Return offsets in the ORIGINAL message. Exceptions, prose, unique field
 * values and code stay on the ordinary continuity path. The synopsis describes
 * a range of data, never authorization or a substitute for reading actual rows.
 */
export function findRepeatedRecordRuns(content: string) {
  const runs = new Map<number, { end: number; count: number }>();
  if (content.length < 4096 || content.length > 1_048_576 || /^(?:[ \t]*(?:```|~~~))/mu.test(content)) return runs;
  const rows: { start: number; end: number; group: string; fields: string[] }[] = [];
  const frequencies = new Map<string, number>();
  for (const line of content.matchAll(/[^\r\n]+/gu)) {
    if (line[0].length > 512 || !/[|\t]/u.test(line[0])) continue;
    const fields = line[0].split(/[|\t]/u).map((field) => field.trim());
    if (fields.length < 3 || fields.length > 12) continue;
    const label = /^([\p{L}_-]{1,32}\s+)?\d+(?:[.:-]\d+)*$/u.exec(fields[0]!.trim());
    if (
      !label ||
      /[<>{}[\]?"'`]|\b(?:must|never|cannot|only|avoid|keep|preserve|do not|decided|approved?|change required|error|exception|warning|failed|critical|urgent)\b/iu.test(
        line[0],
      )
    )
      continue;
    const group = (label[1] ?? "") + "/" + fields.length;
    const keys = fields.slice(1).map((field, i) => JSON.stringify([group, i, field]));
    for (const key of keys) frequencies.set(key, (frequencies.get(key) ?? 0) + 1);
    rows.push({ start: line.index, end: line.index + line[0].length, group, fields: keys });
    if (rows.length > 8192) return runs;
  }
  let first: (typeof rows)[number] | undefined;
  let count = 0,
    end = 0;
  for (const row of rows) {
    if (row.fields.some((k) => frequencies.get(k)! < 3)) continue;
    if (!first || row.group !== first.group || !/^\r?\n$/u.test(content.slice(end, row.start))) {
      first = row;
      count = 0;
    }
    end = row.end;
    if (++count >= 32) runs.set(first.start, { end, count });
  }
  return runs;
}
