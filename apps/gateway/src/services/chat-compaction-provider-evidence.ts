import { createHash } from "node:crypto";
import type { ChatTurnTraceRecord } from "@goatcitadel/contracts";
import type { ChatCompactionDimension } from "./chat-message-history-service.js";
import type { ChatTurnSessionState } from "./chat-turn-prep-service.js";

interface ExactFirstProviderUsage {
  turnId: string;
  inputTokens: number;
  observedTurnCount: number;
}

function matchingFirstProviderUsage(trace: ChatTurnTraceRecord | undefined, dimension: ChatCompactionDimension) {
  if (trace?.status !== "completed" || !dimension.providerId || !dimension.model) return undefined;
  const usage = trace.completion?.firstProviderRequestUsage;
  return usage?.providerId === dimension.providerId &&
    usage.model === dimension.model &&
    usage.compactionDimensionHash === dimension.dimensionHash
    ? usage
    : undefined;
}

/** Only for estimating initial local pressure. Missing usage cannot measure the effect of compaction. */
export function resolveInitialLocalInputEstimate(
  trace: ChatTurnTraceRecord | undefined,
  dimension: ChatCompactionDimension,
): number | undefined {
  const usage = matchingFirstProviderUsage(trace, dimension);
  return usage?.source === "deterministic_estimate" &&
    usage.availability === "unavailable" &&
    usage.unavailableReason === "provider_usage_missing" &&
    usage.reportedInputTokens === undefined &&
    Number.isSafeInteger(usage.effectiveInputTokens) &&
    usage.effectiveInputTokens >= 0
    ? usage.effectiveInputTokens
    : undefined;
}

export function resolveExactFirstProviderUsage(
  state: ChatTurnSessionState | undefined,
  branchTurnIds: string[],
  dimension: ChatCompactionDimension,
  afterTurnId?: string,
): ExactFirstProviderUsage | undefined {
  if (!state) {
    return undefined;
  }
  const evidenceIndex = branchTurnIds.length - 1;
  const afterIndex = afterTurnId === undefined ? -1 : branchTurnIds.lastIndexOf(afterTurnId);
  if (evidenceIndex < 0 || (afterTurnId !== undefined && (afterIndex < 0 || evidenceIndex <= afterIndex))) {
    return undefined;
  }
  const turnId = branchTurnIds[evidenceIndex]!;
  const usage = matchingFirstProviderUsage(state.tracesById.get(turnId), dimension);
  if (
    usage?.source !== "provider_reported" ||
    usage.availability !== "reported" ||
    !Number.isSafeInteger(usage.reportedInputTokens) ||
    usage.reportedInputTokens! < 0 ||
    usage.effectiveInputTokens !== usage.reportedInputTokens
  ) {
    // The dimension hash seals the provider/model/profile fingerprint. A
    // deterministic estimate, mismatched route, failed turn, or malformed
    // provider receipt is never allowed to judge breaker effectiveness.
    return undefined;
  }
  return {
    turnId,
    inputTokens: usage.reportedInputTokens,
    observedTurnCount: branchTurnIds.length,
  };
}

export function buildLegacyCompactionDimension(
  providerId: string | undefined,
  model: string | undefined,
): ChatCompactionDimension {
  const dimensionSource = JSON.stringify({
    version: 1,
    providerId: providerId ?? null,
    model: model ?? null,
    profile: null,
  });
  return {
    dimensionHash: createHash("sha256").update(dimensionSource).digest("hex"),
    providerId,
    model,
  };
}
