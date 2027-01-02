import { createHash } from "node:crypto";
import type {
  ChatCompactionBreakerRecord,
  ChatCompactionStateRecord,
  ChatTurnTraceRecord,
} from "@goatcitadel/contracts";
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

/** Resolve a pending measurement separately from the pressure of the current request. */
export function resolvePendingCompactionEvidence(input: {
  sessionState?: ChatTurnSessionState;
  branchTurnIds: string[];
  dimension: ChatCompactionDimension;
  breaker?: ChatCompactionBreakerRecord;
  compatibleState?: ChatCompactionStateRecord;
  local: boolean;
  urgent: boolean;
  normalRearm: number;
  triggerTokens: number;
}) {
  const { dimension, breaker, compatibleState, local, urgent, normalRearm, triggerTokens } = input;
  const headEvidence = breaker?.pendingBranchHeadTurnId
    ? resolveExactFirstProviderUsage(
        input.sessionState,
        input.branchTurnIds,
        dimension,
        breaker.pendingBranchHeadTurnId,
      )
    : undefined;
  // A different skill selection can intervene before this route runs again.
  // Only recover the immediate child of the pending head on this exact branch,
  // and only for the same still-valid durable boundary. Never use it as a
  // measurement of today's full prompt.
  const pendingCount = breaker?.pendingObservedTurnCount;
  const delayedEvidence =
    local &&
    !headEvidence &&
    compatibleState &&
    breaker?.status === "awaiting_evidence" &&
    breaker.pendingStateKey === compatibleState.stateKey &&
    pendingCount !== undefined &&
    pendingCount === compatibleState.observedTurnCount &&
    pendingCount > 0 &&
    pendingCount < input.branchTurnIds.length &&
    input.branchTurnIds[pendingCount - 1] === breaker.pendingBranchHeadTurnId
      ? resolveExactFirstProviderUsage(
          input.sessionState,
          input.branchTurnIds.slice(0, pendingCount + 1),
          dimension,
          breaker.pendingBranchHeadTurnId,
        )
      : undefined;
  const pendingEvidence = headEvidence ?? delayedEvidence;
  // A large retained input can keep even a successful compaction above 50%.
  // Under renewed local pressure, allow a new window only after a substantial
  // reduction and a measured 10% margin below the next trigger.
  const rearmTokens =
    urgent &&
    compatibleState &&
    pendingEvidence &&
    pendingEvidence.inputTokens <= compatibleState.baselineInputTokens * 0.75
      ? Math.max(normalRearm, Math.floor(triggerTokens * 0.9))
      : normalRearm;
  return { pendingEvidence, delayedEvidence, rearmTokens };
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
