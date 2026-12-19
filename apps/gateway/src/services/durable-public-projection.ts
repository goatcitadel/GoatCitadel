import {
  readDurableChatTurnExecutionPayloadAuthority,
  type DurableRunDetail,
  type DurableRunRecord,
} from "@goatcitadel/contracts";
import { projectPublicSecretValue } from "./public-secret-projection.js";

const INTERNAL_DURABLE_EVIDENCE_KEYS = new Set(["heartbeatDecisionRawOutput"]);

export function projectDurableRouteResponse<T>(value: T): T {
  return omitInternalDurableEvidence(projectPublicSecretValue(value)) as T;
}

export function projectDurableRunDetail(run: DurableRunRecord): DurableRunDetail {
  // Redaction changes actor identities and may change request bytes. Verify the
  // original once and expose only its link, never an assertion from storage.
  const turn = readDurableChatTurnExecutionPayloadAuthority({
    workflowKey: run.workflowKey,
    durableRunId: run.runId,
    payload: run.payload,
  });
  return projectDurableRouteResponse({
    ...run,
    verifiedChatTurn: turn
      ? { workspaceId: turn.workspaceId, sessionId: turn.sessionId, turnId: turn.turnId }
      : undefined,
  });
}

/**
 * Raw heartbeat provider bytes are durable replay evidence, not a public API
 * field. Omit the exact key recursively from projections without mutating the
 * canonical run/checkpoint objects or marker-replacing their contents.
 */
function omitInternalDurableEvidence(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => omitInternalDurableEvidence(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const projected: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (INTERNAL_DURABLE_EVIDENCE_KEYS.has(key)) continue;
    projected[key] = omitInternalDurableEvidence(nested);
  }
  return projected;
}
