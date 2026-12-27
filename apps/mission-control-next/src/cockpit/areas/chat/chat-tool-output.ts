import { toolGroupForTool } from "@goatcitadel/contracts";

export interface ToolOutputPart {
  label?: string;
  text: string;
}

/**
 * What a tool returned, exactly as it was stored. Commands, file reads and diffs store a record around their text, so
 * of those it is that text, as it is. That goes by the tool and not by how the text looks, because a web page or a file
 * can look like such a record.
 */
export function readToolOutput(toolName: string, content: string): ToolOutputPart[] {
  return textsOf(toolName, content) ?? [{ text: content }];
}

function textsOf(toolName: string, content: string): ToolOutputPart[] | undefined {
  if (toolGroupForTool(toolName)?.id === "shell_and_code") {
    const { stdout, stderr } = parseRecord(content);
    if (typeof stdout !== "string" && typeof stderr !== "string") return undefined;
    return [
      ...(typeof stdout === "string" && stdout ? [{ text: stdout }] : []),
      ...(typeof stderr === "string" && stderr ? [{ label: "Errors and warnings", text: stderr }] : []),
    ];
  }
  if (toolName === "fs.read" || toolName === "file.read_range") {
    const { content: text } = parseRecord(content);
    return typeof text === "string" && text ? [{ text }] : undefined;
  }
  if (toolName === "git.diff") {
    // A diff that was cut off stays inside its record, because only the record says so.
    const { diffSnippet, truncated } = parseRecord(content);
    return typeof diffSnippet === "string" && diffSnippet && truncated === false ? [{ text: diffSnippet }] : undefined;
  }
  return undefined;
}

function parseRecord(content: string): Partial<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    // Not a record after all: it is shown as the text it is.
    return {};
  }
}

/** The mark that stands for a hidden value, also with a name in it ("[REDACTED_ENV:NAME]") or inside a web address. */
const HIDDEN_VALUE = /(?:\[|%5B)REDACTED/u;

/** Whether any of it is hidden. How much can't be told: the marks say nothing about what they stand for. */
export const hasHiddenValues = (parts: readonly ToolOutputPart[]) => parts.some(({ text }) => HIDDEN_VALUE.test(text));
