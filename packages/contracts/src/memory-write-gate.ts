export type MemoryWriteGateDecisionKind = "allowed" | "proposed" | "blocked";
export type MemoryWriteAuthority =
  | "trusted_lifecycle"
  | "operator"
  | "agent_proposed"
  | "external_channel"
  | "imported_skill";

export interface MemoryWriteGateDecision {
  decision: MemoryWriteGateDecisionKind;
  authority: MemoryWriteAuthority;
  reasons: string[];
  contradictionHints: string[];
  redactionStatus: "none" | "redacted" | "blocked_secret";
  createdAt: string;
}

/** Chunk a saved note consistently for the original embedding and later artifact validation. */
export function splitMemoryNoteText(text: string): string[] {
  const targetChars = 1200;
  const overlapChars = 180;
  const maxChunks = 400;
  const trimmed = text.trim();
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < trimmed.length && chunks.length < maxChunks) {
    const end = Math.min(trimmed.length, cursor + targetChars);
    const chunk = trimmed.slice(cursor, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= trimmed.length) break;
    cursor = end - overlapChars;
  }
  return chunks;
}
