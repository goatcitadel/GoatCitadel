import type { MemoryCitation } from "@goatcitadel/contracts";
import type { DistillationPayload, RankedMemoryCandidate } from "./types.js";
import { estimateTokensFromText, truncateByTokenEstimate } from "./token-estimator.js";

export interface ComposeContextInput {
  payload: DistillationPayload;
  citations: MemoryCitation[];
  maxContextTokens: number;
}

export function composeDistilledContext(input: ComposeContextInput): {
  contextText: string;
  distilledTokenEstimate: number;
} {
  const sections: string[] = [];

  if (input.payload.summary.trim()) {
    sections.push(`Summary:\n${input.payload.summary.trim()}`);
  }
  if (input.payload.facts.length > 0) {
    const facts = input.payload.facts.map((fact) => `- ${fact.text} [${fact.citationIds.join(", ")}]`).join("\n");
    sections.push(`Facts:\n${facts}`);
  }
  if (input.payload.risks.length > 0) {
    sections.push(`Risks:\n${input.payload.risks.map((risk) => `- ${risk}`).join("\n")}`);
  }
  if (input.payload.openQuestions.length > 0) {
    sections.push(`Open Questions:\n${input.payload.openQuestions.map((question) => `- ${question}`).join("\n")}`);
  }
  if (input.payload.saferNextSteps.length > 0) {
    sections.push(`Safer Next Steps:\n${input.payload.saferNextSteps.map((step) => `- ${step}`).join("\n")}`);
  }

  const citationsBlock = input.citations
    .map((citation) => `- ${citation.candidateId} (${citation.sourceType}:${citation.sourceRef})`)
    .join("\n");
  if (citationsBlock) {
    sections.push(`Citations:\n${citationsBlock}`);
  }

  const raw = sections.join("\n\n").trim();
  const contextText = truncateByTokenEstimate(raw, input.maxContextTokens);
  return {
    contextText,
    distilledTokenEstimate: estimateTokensFromText(contextText),
  };
}

/** Every selected memory in full, or undefined when together they don't fit the context budget. */
export function composeVerbatimContext(
  candidates: RankedMemoryCandidate[],
  maxContextTokens: number,
): { contextText: string; citations: MemoryCitation[]; distilledTokenEstimate: number } | undefined {
  const contextText = ["Saved context:", ...candidates.map((candidate) => `- ${candidate.text}`)].join("\n");
  const distilledTokenEstimate = estimateTokensFromText(contextText);
  if (candidates.length === 0 || distilledTokenEstimate > maxContextTokens) return undefined;
  return { contextText, citations: candidates.map(citeCandidate), distilledTokenEstimate };
}

function citeCandidate(candidate: RankedMemoryCandidate): MemoryCitation {
  return {
    candidateId: candidate.candidateId,
    sourceType: candidate.sourceType,
    sourceRef: candidate.sourceRef,
    ...(candidate.sourceHash ? { sourceHash: candidate.sourceHash } : {}),
    snippet: candidate.text.slice(0, 180),
    score: Number(candidate.rankScore.toFixed(3)),
  };
}

export function composeFallbackContext(
  candidates: RankedMemoryCandidate[],
  maxContextTokens: number,
): { contextText: string; citations: MemoryCitation[]; distilledTokenEstimate: number } {
  // A heading with nothing under it would read as evidence to the model and to the recall check.
  if (candidates.length === 0) return { contextText: "", citations: [], distilledTokenEstimate: 0 };
  const selected = candidates.slice(0, 6);
  const lines: string[] = ["Fallback Context:"];
  const citations: MemoryCitation[] = [];
  for (const candidate of selected) {
    lines.push(`- ${candidate.text.slice(0, 280)}`);
    citations.push(citeCandidate(candidate));
  }

  const contextText = truncateByTokenEstimate(lines.join("\n"), maxContextTokens);
  return {
    contextText,
    citations,
    distilledTokenEstimate: estimateTokensFromText(contextText),
  };
}
