export interface ToolOutputPart {
  label?: string;
  text: string;
}

/** What is nested deeper than this is kept on one line, so the text doesn't drift off to the right. */
const MAX_DEPTH = 8;

/**
 * What a tool returned, as text to read. Most tools store a record: of a command it shows what the command wrote, of
 * anything else every field on its own line. A page or a file is shown as it is.
 */
export function readToolOutput(content: string): ToolOutputPart[] {
  const record = parseRecord(content);
  if (record === undefined) return [{ text: content }];
  const { stdout, stderr } = record as Partial<Record<string, unknown>>;
  if (typeof stdout === "string" || typeof stderr === "string") {
    return [
      ...(typeof stdout === "string" && stdout ? [{ text: stdout }] : []),
      ...(typeof stderr === "string" && stderr ? [{ label: "Errors and warnings", text: stderr }] : []),
    ];
  }
  return [{ text: written(record, 0).trimStart() }];
}

function parseRecord(content: string): object | undefined {
  if (!/^\s*[[{]/u.test(content)) return undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    // Not a record after all: it is shown as the text it is.
    return undefined;
  }
}

function onOneLine(value: object): string {
  try {
    return JSON.stringify(value);
  } catch {
    // Nested so deeply that it can't be written out. Nothing a person could read is lost.
    return "…";
  }
}

/** One value: on its own line or lines when it has parts (starting with a line break), else in place. */
function written(value: unknown, depth: number): string {
  const lineStart = `\n${"  ".repeat(depth)}`;
  if (typeof value === "string") {
    return value.includes("\n") ? `${lineStart}${value.replaceAll("\n", lineStart)}` : value;
  }
  if (typeof value !== "object" || value === null) return value === null ? "none" : String(value);
  if (Object.keys(value).length === 0) return "none";
  if (depth >= MAX_DEPTH) return onOneLine(value);
  if (Array.isArray(value)) {
    return value.map((item) => `${lineStart}- ${written(item, depth + 1).trimStart()}`).join("");
  }
  return Object.entries(value)
    .map(([name, item]) => {
      const text = written(item, depth + 1);
      return `${lineStart}${name}:${text.startsWith("\n") ? "" : " "}${text}`;
    })
    .join("");
}
