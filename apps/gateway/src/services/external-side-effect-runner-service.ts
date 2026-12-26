/* eslint-disable max-lines -- External-effect claims, replay fencing, and operator-ledger transitions stay co-located so boundary ownership remains auditable. */
import { createHash } from "node:crypto";
import type {
  ExternalSideEffectRunRecord,
  ExternalSideEffectRunStatus,
  IntegrationExternalWritebackEnvelope,
  IntegrationExternalWritebackResumeState,
  IntegrationExternalWritebackReplayOutcome,
  IntegrationExternalWritebackReplayPolicy,
  OperatorActionReversibility,
  WardEffect,
} from "@goatcitadel/contracts";
import { redactSecretText } from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { EvidenceEnvelopeService } from "./evidence-envelope-service.js";
import { wardRequiresDryRun } from "./dry-run-commit-service.js";
import { reconcileCrossedExternalSideEffectRun } from "./external-side-effect-reconciliation.js";
import { ProtectedKeyError } from "./protected-key-error.js";

const log = logger.child("external-side-effect-runner");
const EXTERNAL_SIDE_EFFECT_DIGEST_DOMAIN_KEY = "goatcitadel:external-side-effect-digest:v1";
const EXTERNAL_SIDE_EFFECT_DESTINATION_DIGEST_DOMAIN_KEY = "goatcitadel:external-side-effect-destination-digest:v1";

export interface ExternalSideEffectRunStore {
  createOrGet(
    input: {
      workspaceId?: string;
      boundary: string;
      routePath: string;
      catalogId?: string;
      connectionId?: string;
      actionId?: string;
      actorScope?: string;
      idempotencyKey: string;
      payloadHash: string;
      status?: ExternalSideEffectRunStatus;
      replayOutcome?: IntegrationExternalWritebackReplayOutcome;
      replayAttempt?: ExternalSideEffectClaimResult["replayAttempt"];
      requestPayload?: Record<string, unknown>;
    },
    now?: string,
  ): Promise<ExternalSideEffectRunRecord>;
  markExternalCallStarted(
    runId: string,
    input?: { attemptCount?: number },
    now?: string,
  ): Promise<ExternalSideEffectRunRecord>;
  markCompleted(
    runId: string,
    input?: {
      replayOutcome?: IntegrationExternalWritebackReplayOutcome;
      responsePayload?: Record<string, unknown>;
      externalReferenceId?: string;
      envelopeId?: string;
    },
    now?: string,
  ): Promise<ExternalSideEffectRunRecord>;
  markFailure(
    runId: string,
    input: {
      status: "failed_before_boundary" | "unknown_external_outcome";
      errorText: string;
      responsePayload?: Record<string, unknown>;
    },
    now?: string,
  ): Promise<ExternalSideEffectRunRecord>;
  markFailureIfStatus(
    runId: string,
    expectedStatus: ExternalSideEffectRunStatus,
    input: {
      status: "failed_before_boundary" | "unknown_external_outcome";
      errorText: string;
      responsePayload?: Record<string, unknown>;
    },
    now?: string,
  ): Promise<ExternalSideEffectRunRecord>;
  isStatusStale?(runId: string, expectedStatus: ExternalSideEffectRunStatus, staleAfterMs: number): Promise<boolean>;
  /** Status-CAS completion used by reconciliation; returns the current row, unchanged on a miss. */
  markCompletedIfStatus?(
    runId: string,
    expectedStatus: ExternalSideEffectRunStatus,
    input?: {
      replayOutcome?: IntegrationExternalWritebackReplayOutcome;
      responsePayload?: Record<string, unknown>;
      externalReferenceId?: string;
      envelopeId?: string;
    },
    now?: string,
  ): Promise<ExternalSideEffectRunRecord>;
}

type MutationIdempotencyStore = Pick<AsyncStorage["mutationIdempotency"], "claim" | "markCompleted" | "markFailed"> &
  Partial<
    Pick<
      AsyncStorage["mutationIdempotency"],
      "discardPending" | "markDispatched" | "markUnknownAfterSend" | "markReconciledCompleted"
    >
  >;

/**
 * Lease applied to every run whose caller leaves `claimLeaseDurationMs` unset,
 * as long as the mutation store can record the dispatch marker. Takeover may
 * only seize a claim that never crossed the dispatch boundary, so an expired
 * lease can no longer leave a crashed pre-boundary claim `in_progress` forever.
 *
 * Hazard: takeover trusts the marker. A caller that dispatches before calling
 * `markExternalCallStarted()` leaves an unmarked claim that a later run would
 * take over and send again; such a caller must set `disableDefaultClaimLease`.
 */
export const DEFAULT_EXTERNAL_SIDE_EFFECT_CLAIM_LEASE_MS = 15 * 60 * 1000;

export interface ExternalSideEffectIntentInput {
  evidenceEnvelopeService?: Pick<EvidenceEnvelopeService, "createEnvelope">;
  boundary: string;
  checkedAt: string;
  status: string;
  message: string;
  blockedReason?: string;
  connectionId?: string;
  catalogId?: string;
  integrationKey?: string;
  actionId?: string;
  actionLabel?: string;
  actionCapability?: string;
  replayPolicy?: IntegrationExternalWritebackReplayPolicy;
  replayOutcome?: IntegrationExternalWritebackReplayOutcome;
  resumable?: boolean;
  resumeState?: IntegrationExternalWritebackResumeState;
  idempotencyKey?: string;
  payloadHash?: string;
  inputKeys?: string[];
  outputKeys?: string[];
  externalReferenceId?: string;
  reversibility?: OperatorActionReversibility;
}

export async function recordAuditOnlyExternalSideEffectIntent(
  input: ExternalSideEffectIntentInput,
): Promise<IntegrationExternalWritebackEnvelope> {
  const intentId = buildExternalSideEffectIntentId(input);
  const idempotencyKey = input.idempotencyKey ?? buildExternalSideEffectIdempotencyKey(input);
  const replayPolicy = input.replayPolicy ?? "audit_only";
  const resumable = input.resumable ?? false;
  const resumeState = input.resumeState ?? "not_resumable";
  const reversibility =
    input.reversibility ??
    deriveExternalSideEffectReversibility({
      replayPolicy,
      resumable,
      resumeState,
      status: input.status,
      intentId,
    });
  const common = {
    intentId,
    idempotencyKey,
    replayPolicy,
    replayOutcome: input.replayOutcome,
    payloadHash: input.payloadHash,
    resumable,
    resumeState,
    reversibility,
    checkedAt: input.checkedAt,
  };
  if (!input.evidenceEnvelopeService) {
    return {
      ...common,
      status: "unavailable",
      reason: "evidence_service_unavailable",
    };
  }
  try {
    const envelope = await input.evidenceEnvelopeService.createEnvelope({
      eventKind: "external_writeback",
      metadata: {
        boundary: input.boundary,
        externalSideEffect: true,
        externalSideEffectIntentId: intentId,
        externalSideEffectIdempotencyKey: idempotencyKey,
        replayPolicy,
        replayOutcome: input.replayOutcome,
        payloadHash: input.payloadHash,
        resumable,
        resumeState,
        reversibilityStatus: reversibility.status,
        reversibilityDetail: reversibility.detail,
        reversibilityEvidenceRef: reversibility.evidenceRef,
        connectionId: input.connectionId,
        catalogId: input.catalogId,
        integrationKey: input.integrationKey,
        actionId: input.actionId,
        actionLabel: input.actionLabel,
        actionCapability: input.actionCapability,
        status: input.status,
        blockedReason: input.blockedReason,
        inputKeys: input.inputKeys ?? [],
        outputKeys: input.outputKeys ?? [],
        externalReferenceId: input.externalReferenceId,
        message: input.message,
      },
      createdAt: input.checkedAt,
    });
    return {
      ...common,
      status: "recorded",
      envelopeId: envelope.envelopeId,
      contentHash: envelope.contentHash,
      signatureStatus: envelope.signatureStatus,
      recordedAt: envelope.createdAt,
    };
  } catch (error) {
    return {
      ...common,
      status: "failed",
      reason: error instanceof Error ? error.message : "external_side_effect_envelope_failed",
    };
  }
}

export function deriveExternalSideEffectReversibility(input: {
  replayPolicy: IntegrationExternalWritebackReplayPolicy;
  resumable: boolean;
  resumeState: IntegrationExternalWritebackResumeState;
  status: string;
  intentId?: string;
}): OperatorActionReversibility {
  if (input.resumeState === "manual_review_unknown_external_outcome") {
    return {
      status: "manual_reconciliation",
      label: "Manual reconciliation",
      detail:
        "The external boundary may have been crossed. GoatCitadel cannot safely undo or retry without operator/provider confirmation.",
      evidenceRef: input.intentId,
    };
  }
  if (
    input.replayPolicy === "idempotent_external" &&
    (input.resumable ||
      input.resumeState === "manual_retry_after_recorded_failure" ||
      input.status === "claimed_not_sent" ||
      input.status === "failed_before_boundary")
  ) {
    return {
      status: "replay_audit_only",
      label: "Replay audit only",
      detail:
        "No inverse operation is available. Gateway can audit pre-boundary eligibility before any operator-triggered retry.",
      evidenceRef: input.intentId,
    };
  }
  return {
    status: "irreversible",
    label: "Cannot undo",
    detail:
      "No durable inverse operation is registered for this external action; completed or post-boundary effects remain provider/manual work.",
    evidenceRef: input.intentId,
  };
}

export interface ExternalSideEffectClaimInput {
  mutationStore?: MutationIdempotencyStore;
  sideEffectRunStore?: ExternalSideEffectRunStore;
  /** Atomically owns the mutation claim and strict completion with its operator-visible side-effect run. */
  runClaimTransaction?<T>(work: () => T | Promise<T>): Promise<Awaited<T>>;
  workspaceId?: string;
  boundary: string;
  catalogId?: string;
  connectionId?: string;
  actionId?: string;
  checkedAt: string;
  /**
   * Lease for token-fenced stale takeover. `runIdempotentExternalSideEffect`
   * applies `DEFAULT_EXTERNAL_SIDE_EFFECT_CLAIM_LEASE_MS` when this is unset and
   * the mutation store records dispatch markers; takeover never seizes a claim
   * that crossed the dispatch boundary. The replay worker supplies the same
   * bounded interval it uses to classify a pre-boundary run as stale.
   */
  claimLeaseDurationMs?: number;
  /**
   * Opts out of the default takeover lease (an explicit `claimLeaseDurationMs`
   * still wins). Required for callers that cannot mark their dispatch boundary
   * before the provider call: their unmarked claim must never be taken over.
   * The protection holds only while every claimer of the same mutation identity
   * is also unleased: the repository treats an unleased pending claim as
   * expired for any leased claimer.
   */
  disableDefaultClaimLease?: boolean;
  /**
   * True only when the provider itself deduplicates on this idempotency key,
   * which makes redispatching a stale claim that already crossed the boundary safe.
   * Redispatch still requires a run ledger that never recorded the crossing (no
   * row, `claimed_not_sent`, or `failed_before_boundary`): the ledger may only
   * cross its boundary from a pre-boundary state, so a recorded
   * `external_call_started` run stays blocked for operator reconciliation.
   */
  providerIdempotencyKeyEnforced?: boolean;
  /**
   * Non-secret digest of the canonical provider destination. When present it
   * becomes part of the mutation payload hash and the redacted run summary.
   */
  externalDestinationFingerprint?: string;
  /** Internal durable-replay guard: re-read this exact run before claiming its mutation generation. */
  replayRunId?: string;
  idempotencyKey?: string;
  actorScope?: string;
  payload: unknown;
}

export interface ExternalSideEffectClaimResult {
  replayPolicy: "idempotent_external";
  replayOutcome: IntegrationExternalWritebackReplayOutcome;
  replayAttempt: "new" | "retry_after_failure" | "blocked" | "unavailable";
  resumable: boolean;
  resumeState: IntegrationExternalWritebackResumeState;
  idempotencyKey: string;
  payloadHash: string;
  actorScope: string;
  routePath: string;
  /** Ownership generation for every mutation settlement and boundary claim. */
  claimToken?: string;
  sideEffectRunId?: string;
}

class PersistedExternalSideEffectClaimConflict extends Error {
  public constructor(public readonly claim: ExternalSideEffectClaimResult) {
    super("Persisted external side-effect identity conflicts with the mutation claim.");
    this.name = "PersistedExternalSideEffectClaimConflict";
  }
}

export interface ExternalSideEffectExecutionContext extends ExternalSideEffectClaimResult {
  readonly externalCallStarted: boolean;
  readonly externalCallNotRequired: boolean;
  /** Call immediately before the provider or bridge request crosses the external side-effect boundary. */
  markExternalCallStarted(): Promise<void>;
  /** Call only when preflight completed safely without crossing an external boundary. */
  markExternalCallNotRequired(): void;
}

export interface IdempotentExternalSideEffectRunInput<TValue> extends ExternalSideEffectClaimInput {
  label: string;
  output?: Record<string, unknown>;
  /**
   * Internal replay-worker guard. A durable replay must never execute or
   * settle through a mutation store that cannot prove generation ownership.
   * Legacy live callers remain compatible when their store predates tokens.
   */
  requireMutationClaimOwnership?: boolean;
  /**
   * Require the operator-visible side-effect ledger to record the boundary
   * before provider code runs. Intended for durable workflows where a missing
   * boundary marker must fail closed instead of creating a replay ambiguity.
   */
  requireDurableBoundaryRecord?: boolean;
  /**
   * The Citadel Ward effect resolved for this action (via evaluateWards()). When it is
   * `require_dry_run`, a direct execute is REFUSED before the boundary — the side-effect must
   * instead go through the provable dry-run → approve → commit flow (see dry-run-commit-service).
   * Absent / any other effect → behaves exactly as before (backward-compatible).
   */
  wardEffect?: WardEffect;
  /**
   * Narrow post-error escape hatch for an owning transport that can prove the
   * provider request was not dispatched even though its outer delivery boundary
   * was recorded. The default remains fail-closed: absent a positive proof, any
   * error after `markExternalCallStarted()` is an unknown external outcome.
   */
  isExternalCallProvenNotDispatched?(error: unknown): boolean;
  execute(claim: ExternalSideEffectExecutionContext): Promise<TValue>;
  /**
   * Optional read-only provider probe for a run that already crossed the
   * dispatch boundary. The replay worker uses it to settle a proven-landed
   * effect `completed`; it never resends a crossed run.
   */
  reconcileExternalOutcome?(): Promise<ExternalSideEffectProbeResult>;
  /** Optional canonical completion commit. When present it owns all terminal stores atomically. */
  commitCompleted?(claim: ExternalSideEffectExecutionContext, value: TValue): Promise<void>;
}

export type ExternalSideEffectProbeResult =
  | { found: true; externalReferenceId?: string; output?: Record<string, unknown> }
  | { found: false; reason: string };

export type IdempotentExternalSideEffectRunResult<TValue> =
  | {
      status: "executed";
      claim: ExternalSideEffectClaimResult;
      value: TValue;
    }
  | {
      status: "blocked";
      claim: ExternalSideEffectClaimResult;
      message: string;
      blockedReason: string;
      output: Record<string, unknown>;
    }
  | {
      status: "failed";
      claim: ExternalSideEffectClaimResult;
      error: Error;
      output: Record<string, unknown>;
    };

export type ExternalSideEffectReplayWorkerSkipReason =
  | "claimed_not_sent_not_stale"
  | "completed"
  | "external_boundary_already_crossed"
  | "blocked_or_unrecoverable"
  | "idempotency_unavailable"
  | "job_unavailable"
  | "job_identity_mismatch"
  | "external_outcome_not_found"
  | "external_call_in_flight";

export type ExternalSideEffectReplayWorkerResult<TValue> =
  | {
      status: "executed";
      run: ExternalSideEffectRunRecord;
      result: Extract<IdempotentExternalSideEffectRunResult<TValue>, { status: "executed" }>;
    }
  | {
      status: "blocked";
      run: ExternalSideEffectRunRecord;
      result: Extract<IdempotentExternalSideEffectRunResult<TValue>, { status: "blocked" }>;
    }
  | {
      status: "failed";
      run: ExternalSideEffectRunRecord;
      result: Extract<IdempotentExternalSideEffectRunResult<TValue>, { status: "failed" }>;
    }
  | {
      status: "reconciled";
      run: ExternalSideEffectRunRecord;
      externalReferenceId?: string;
      message: string;
    }
  | {
      status: "skipped";
      run: ExternalSideEffectRunRecord;
      reason: ExternalSideEffectReplayWorkerSkipReason;
      message: string;
    };

export interface ExternalSideEffectReplayWorkerInput<TValue> {
  runs: ExternalSideEffectRunRecord[];
  checkedAt: string;
  staleClaimedNotSentAfterMs?: number;
  limit?: number;
  buildJob(run: ExternalSideEffectRunRecord): Promise<IdempotentExternalSideEffectRunInput<TValue> | undefined>;
}

/**
 * The mutation identity scope every claim, run row and provider-side dedupe identifier
 * derives from. Exported so probes built outside a claim derive exactly what the claim will.
 */
export function resolveExternalSideEffectRouteIdentity(
  input: Pick<ExternalSideEffectClaimInput, "boundary" | "catalogId" | "connectionId" | "actionId" | "actorScope">,
): { actorScope: string; routePath: string } {
  return {
    actorScope: input.actorScope?.trim() || input.connectionId || input.catalogId || "",
    routePath: [
      "external_side_effect",
      input.boundary,
      input.catalogId ?? "unknown_catalog",
      input.connectionId ?? "unknown_connection",
      input.actionId ?? "unknown_action",
    ].join(":"),
  };
}

export async function claimIdempotentExternalSideEffect(
  input: ExternalSideEffectClaimInput,
): Promise<ExternalSideEffectClaimResult> {
  const externalDestinationFingerprint = normalizeExternalDestinationFingerprint(input.externalDestinationFingerprint);
  const payloadHash = hashExternalSideEffectPayload(input.payload, externalDestinationFingerprint);
  const idempotencyKey =
    input.idempotencyKey?.trim() ||
    hashStableIntentParts([input.boundary, input.catalogId, input.connectionId, input.actionId, payloadHash]);
  const { actorScope, routePath } = resolveExternalSideEffectRouteIdentity(input);
  const { checkedAt } = input;
  const mutationStore = input.mutationStore;
  const sideEffectRunStore = input.sideEffectRunStore;

  if (!mutationStore) {
    return recordExternalSideEffectRun(input, {
      replayPolicy: "idempotent_external",
      replayOutcome: "idempotency_unavailable",
      replayAttempt: "unavailable",
      resumable: false,
      resumeState: "idempotency_unavailable",
      idempotencyKey,
      payloadHash,
      actorScope,
      routePath,
    });
  }

  const claimAndRecord = async (): Promise<ExternalSideEffectClaimResult> => {
    const currentReplayRun = input.replayRunId
      ? await sideEffectRunStore!.createOrGet(
          {
            workspaceId: input.workspaceId,
            boundary: input.boundary,
            routePath,
            catalogId: input.catalogId,
            connectionId: input.connectionId,
            actionId: input.actionId,
            actorScope,
            idempotencyKey,
            payloadHash,
            status: "claimed_not_sent",
            replayOutcome: "claimed",
            replayAttempt: "new",
            requestPayload: summarizeExternalSideEffectRequest(input.payload, externalDestinationFingerprint),
          },
          checkedAt,
        )
      : undefined;
    if (currentReplayRun && currentReplayRun.runId !== input.replayRunId) {
      throw new Error(`External side-effect replay run ${input.replayRunId} no longer owns its mutation identity.`);
    }
    const currentReplayBlock = currentReplayRun
      ? buildCurrentReplayRunBlock(currentReplayRun, { idempotencyKey, payloadHash, actorScope, routePath })
      : undefined;
    if (currentReplayBlock) {
      return currentReplayBlock;
    }
    const leaseDurationMs = input.claimLeaseDurationMs;
    const claim = await mutationStore.claim({
      method: "POST",
      routePath,
      idempotencyKey,
      actorScope,
      payloadHash,
      ...(leaseDurationMs !== undefined ? { leaseDurationMs } : { now: checkedAt }),
      ...(input.providerIdempotencyKeyEnforced === true ? { providerIdempotencyKeyEnforced: true } : {}),
    });
    const replayOutcome: IntegrationExternalWritebackReplayOutcome = claim.outcome;
    const claimed: ExternalSideEffectClaimResult = {
      replayPolicy: "idempotent_external",
      replayOutcome,
      replayAttempt:
        claim.outcome === "claimed"
          ? claim.claimKind === "retry_after_stale_claim" || claim.claimKind === "redispatch_after_stale_send"
            ? "retry_after_failure"
            : (claim.claimKind ?? "new")
          : "blocked",
      resumable: false,
      resumeState: mapExternalSideEffectResumeState(replayOutcome),
      idempotencyKey,
      payloadHash,
      actorScope,
      routePath,
      ...(claim.outcome === "claimed" && claim.record?.claimToken ? { claimToken: claim.record.claimToken } : {}),
    };
    if (currentReplayRun) {
      await settleUnknownAfterSendRun(sideEffectRunStore!, currentReplayRun, claimed, checkedAt);
      return { ...claimed, sideEffectRunId: currentReplayRun.runId };
    }
    const recorded = await recordExternalSideEffectRun(input, claimed);
    if (claim.outcome === "claimed" && recorded.replayOutcome !== "claimed") {
      // A durable preflight row can already own this idempotency identity even
      // when the mutation ledger has no row yet. Roll the new mutation
      // generation back with the owning transaction so the original preflight
      // payload can still be committed after this mismatched attempt.
      if (input.runClaimTransaction) {
        throw new PersistedExternalSideEffectClaimConflict(recorded);
      }
      if (
        claimed.replayAttempt !== "new" ||
        !(await discardIdempotentExternalSideEffectPending(mutationStore, claimed))
      ) {
        await markIdempotentExternalSideEffectFailed(mutationStore, claimed, checkedAt);
      }
    }
    return recorded;
  };
  if (!sideEffectRunStore || !input.runClaimTransaction) {
    return claimAndRecord();
  }
  try {
    return await input.runClaimTransaction(claimAndRecord);
  } catch (error) {
    if (error instanceof PersistedExternalSideEffectClaimConflict) {
      return error.claim;
    }
    throw error;
  }
}

export async function runReplaySafeExternalSideEffectWorker<TValue>(
  input: ExternalSideEffectReplayWorkerInput<TValue>,
): Promise<Array<ExternalSideEffectReplayWorkerResult<TValue>>> {
  const limit = clampReplayWorkerLimit(input.limit ?? input.runs.length);
  const results: Array<ExternalSideEffectReplayWorkerResult<TValue>> = [];
  for (const run of input.runs.slice(0, limit)) {
    const eligibility = readExternalSideEffectReplayEligibility(run);
    if (!eligibility.eligible) {
      const reconciled =
        eligibility.reason === "external_boundary_already_crossed"
          ? await reconcileCrossedReplayRun(run, input)
          : undefined;
      results.push(
        reconciled ?? {
          status: "skipped",
          run,
          reason: eligibility.reason,
          message: eligibility.message,
        },
      );
      continue;
    }
    const { job, keyProblem } = await buildReplayJob(run, input);
    if (!job) {
      results.push({
        status: "skipped",
        run,
        reason: "job_unavailable",
        message:
          keyProblem ??
          "External side-effect replay requires the owning integration to reconstruct the original safe payload; no replay job was available.",
      });
      continue;
    }
    const identityMismatch = readReplayJobIdentityMismatch(run, job);
    if (identityMismatch) {
      results.push({
        status: "skipped",
        run,
        reason: "job_identity_mismatch",
        message: identityMismatch,
      });
      continue;
    }
    if (!job.mutationStore || !job.sideEffectRunStore || !job.runClaimTransaction) {
      results.push({
        status: "skipped",
        run,
        reason: "job_unavailable",
        message:
          "External side-effect replay requires one transaction owner for its mutation claim and durable boundary.",
      });
      continue;
    }
    if (run.status === "claimed_not_sent") {
      if (!job.sideEffectRunStore.isStatusStale) {
        results.push({
          status: "skipped",
          run,
          reason: "job_unavailable",
          message: "External side-effect replay requires database-clock stale-claim authority.",
        });
        continue;
      }
      if (
        !(await job.sideEffectRunStore.isStatusStale(
          run.runId,
          "claimed_not_sent",
          input.staleClaimedNotSentAfterMs ?? 5 * 60 * 1000,
        ))
      ) {
        results.push({
          status: "skipped",
          run,
          reason: "claimed_not_sent_not_stale",
          message: "Pre-boundary claim is still recent; the worker left it alone to avoid racing a live request.",
        });
        continue;
      }
    }
    const result = await runIdempotentExternalSideEffect({
      ...job,
      claimLeaseDurationMs: input.staleClaimedNotSentAfterMs ?? 5 * 60 * 1000,
      replayRunId: run.runId,
      requireMutationClaimOwnership: true,
      requireDurableBoundaryRecord: true,
    });
    if (result.status === "executed") {
      results.push({ status: "executed", run, result });
    } else if (result.status === "blocked") {
      results.push({ status: "blocked", run, result });
    } else {
      results.push({ status: "failed", run, result });
    }
  }
  return results;
}

export async function runIdempotentExternalSideEffect<TValue>(
  input: IdempotentExternalSideEffectRunInput<TValue>,
): Promise<IdempotentExternalSideEffectRunResult<TValue>> {
  // Citadel Ward enforcement: a `require_dry_run` Ward forbids executing this side-effect directly.
  // It must instead be routed through the provable dry-run → approve → commit flow. We refuse here,
  // BEFORE the idempotency claim or any boundary work, so a direct `execute` can never slip through.
  if (wardRequiresDryRun(input.wardEffect)) {
    const claim = await recordExternalSideEffectRun(input, {
      replayPolicy: "idempotent_external",
      replayOutcome: "idempotency_unavailable",
      replayAttempt: "blocked",
      resumable: false,
      resumeState: "not_resumable",
      idempotencyKey:
        input.idempotencyKey?.trim() ||
        hashStableIntentParts([
          input.boundary,
          input.catalogId,
          input.connectionId,
          input.actionId,
          hashExternalSideEffectPayload(
            input.payload,
            normalizeExternalDestinationFingerprint(input.externalDestinationFingerprint),
          ),
        ]),
      payloadHash: hashExternalSideEffectPayload(
        input.payload,
        normalizeExternalDestinationFingerprint(input.externalDestinationFingerprint),
      ),
      ...resolveExternalSideEffectRouteIdentity(input),
    });
    return {
      status: "blocked",
      claim,
      message: `${input.label} requires a provable dry-run → approved commit (Citadel Ward "require_dry_run"); direct execution was refused before the external boundary.`,
      blockedReason: "external_side_effect_dry_run_required",
      output: buildExternalSideEffectReplayOutput(claim, {
        ...input.output,
        wardEffect: input.wardEffect,
        dryRunRequired: true,
      }),
    };
  }

  if (
    input.requireDurableBoundaryRecord &&
    (!input.mutationStore || !input.sideEffectRunStore || !input.runClaimTransaction)
  ) {
    throw new Error(`${input.label} requires a transaction owner for durable claim and completion state.`);
  }

  const claimLeaseDurationMs = resolveExternalSideEffectClaimLeaseMs(input);
  const claim = await claimIdempotentExternalSideEffect({ ...input, claimLeaseDurationMs });
  if (claim.replayOutcome !== "claimed") {
    return {
      status: "blocked",
      claim,
      message: formatExternalSideEffectReplayBlockMessage(input.label, claim.replayOutcome),
      blockedReason: `external_side_effect_${claim.replayOutcome}`,
      output: buildExternalSideEffectReplayOutput(claim, input.output),
    };
  }

  if (input.requireMutationClaimOwnership && !claim.claimToken) {
    return {
      status: "failed",
      claim,
      error: new Error(`${input.label} could not establish a token-fenced mutation claim.`),
      output: buildExternalSideEffectReplayOutput(claim, input.output),
    };
  }

  let ownedClaim = claim;
  let externalCallStarted = false;
  let externalCallNotRequired = false;
  let externalBoundaryRecorded = false;
  let boundaryClaimLost = false;
  const markExternalCallStarted = async (): Promise<void> => {
    if (!externalCallStarted) {
      if (input.requireDurableBoundaryRecord) {
        if (!input.sideEffectRunStore || !claim.sideEffectRunId) {
          throw new Error(`${input.label} requires a durable external-boundary record before execution.`);
        }
        try {
          const rotatedClaim = await input.runClaimTransaction!(async () => {
            const nextClaim = await rotateExternalSideEffectMutationClaimAtBoundary(
              input,
              ownedClaim,
              claimLeaseDurationMs,
            );
            await markExternalSideEffectRunStarted(input.sideEffectRunStore, nextClaim, input.checkedAt);
            return nextClaim;
          });
          ownedClaim = rotatedClaim;
        } catch (error) {
          boundaryClaimLost = isExternalSideEffectBoundaryClaimLostError(error);
          throw error;
        }
        externalBoundaryRecorded = true;
        externalCallStarted = true;
        return;
      }
      try {
        ownedClaim = await rotateExternalSideEffectMutationClaimAtBoundary(input, ownedClaim, claimLeaseDurationMs);
      } catch (error) {
        boundaryClaimLost = isExternalSideEffectBoundaryClaimLostError(error);
        throw error;
      }
      externalCallStarted = true;
      try {
        await markExternalSideEffectRunStarted(input.sideEffectRunStore, ownedClaim, input.checkedAt);
        externalBoundaryRecorded = true;
      } catch {
        // Legacy callers retain best-effort mirror behavior. Strict durable
        // callers opt into the fail-closed branch above.
      }
    }
  };
  const markExternalCallNotRequired = () => {
    if (externalCallStarted) {
      throw new Error(`${input.label} cannot skip an external boundary after the external call started.`);
    }
    externalCallNotRequired = true;
  };
  const executionClaim: ExternalSideEffectExecutionContext = {
    ...claim,
    get claimToken() {
      return ownedClaim.claimToken;
    },
    get externalCallStarted() {
      return externalCallStarted;
    },
    get externalCallNotRequired() {
      return externalCallNotRequired;
    },
    markExternalCallStarted,
    markExternalCallNotRequired,
  };

  try {
    const value = await input.execute(executionClaim);
    if (
      (input.requireDurableBoundaryRecord || claimLeaseDurationMs !== undefined) &&
      !externalCallStarted &&
      !externalCallNotRequired
    ) {
      // The callback violated the strict contract, or a leased callback skipped
      // its dispatch marker (an unmarked leased claim is open to takeover).
      // Treat the outcome as unknown: provider code may have run, so never
      // reopen the mutation for retry.
      externalCallStarted = true;
      throw new Error(`${input.label} crossed execution without recording its durable external boundary.`);
    }
    if (!externalCallStarted && !externalCallNotRequired) {
      await markExternalCallStarted();
    }
    if (input.commitCompleted) {
      await input.commitCompleted(executionClaim, value);
    } else if (input.requireDurableBoundaryRecord) {
      await input.runClaimTransaction!(async () => {
        await markIdempotentExternalSideEffectCompleted(input.mutationStore, ownedClaim, input.checkedAt);
        await markExternalSideEffectRunCompleted(input.sideEffectRunStore, ownedClaim, value, input.checkedAt);
      });
    } else {
      if (input.requireMutationClaimOwnership) {
        await markIdempotentExternalSideEffectCompleted(input.mutationStore, ownedClaim, input.checkedAt);
      } else {
        await safeMarkIdempotentExternalSideEffectCompleted(input.mutationStore, ownedClaim, input.checkedAt);
      }
      await safeMarkExternalSideEffectRunCompleted(
        input.sideEffectRunStore,
        ownedClaim,
        value,
        input.checkedAt,
        externalBoundaryRecorded
          ? "external_call_started"
          : claim.replayAttempt === "retry_after_failure"
            ? "failed_before_boundary"
            : "claimed_not_sent",
      );
    }
    return {
      status: "executed",
      claim: {
        ...ownedClaim,
        resumable: false,
        resumeState: "completed",
      },
      value,
    };
  } catch (error) {
    let failure = error;
    const externalCallProvenNotDispatched =
      externalCallStarted && !boundaryClaimLost && safelyProvesExternalCallNotDispatched(input, error);
    let manualReconciliationRequired = (externalCallStarted && !externalCallProvenNotDispatched) || boundaryClaimLost;
    if (!manualReconciliationRequired) {
      try {
        await markIdempotentExternalSideEffectFailed(input.mutationStore, ownedClaim, input.checkedAt);
      } catch (settlementError) {
        if (!isExternalSideEffectBoundaryClaimLostError(settlementError)) {
          throw settlementError;
        }
        boundaryClaimLost = true;
        manualReconciliationRequired = true;
        failure = settlementError;
      }
    }
    if (manualReconciliationRequired && !boundaryClaimLost) {
      // Settle the still-owned generation terminally so it stops reading as
      // `in_progress` forever; later claims report `unknown_after_send`.
      await safeMarkIdempotentExternalSideEffectUnknownAfterSend(input.mutationStore, ownedClaim, input.checkedAt);
    }
    if (!boundaryClaimLost) {
      const expectedStatus = input.requireDurableBoundaryRecord
        ? externalBoundaryRecorded
          ? "external_call_started"
          : claim.replayAttempt === "retry_after_failure"
            ? "failed_before_boundary"
            : "claimed_not_sent"
        : undefined;
      await safeMarkExternalSideEffectRunFailed(
        input.sideEffectRunStore,
        ownedClaim,
        failure,
        manualReconciliationRequired,
        input.checkedAt,
        expectedStatus,
      );
    }
    const failedClaim = {
      ...ownedClaim,
      resumable: false,
      resumeState: manualReconciliationRequired
        ? ("manual_review_unknown_external_outcome" as const)
        : ("manual_retry_after_recorded_failure" as const),
    };
    return {
      status: "failed",
      claim: failedClaim,
      error: failure instanceof Error ? failure : new Error("external_side_effect_failed"),
      output: buildExternalSideEffectReplayOutput(failedClaim, input.output),
    };
  }
}

function safelyProvesExternalCallNotDispatched<TValue>(
  input: IdempotentExternalSideEffectRunInput<TValue>,
  error: unknown,
): boolean {
  if (!input.isExternalCallProvenNotDispatched) {
    return false;
  }
  try {
    return input.isExternalCallProvenNotDispatched(error) === true;
  } catch {
    // Classification failures must never reopen an ambiguous provider call.
    return false;
  }
}

class ExternalSideEffectMutationClaimLostError extends Error {
  public readonly code = "EXTERNAL_SIDE_EFFECT_BOUNDARY_CLAIM_LOST";

  public constructor(message: string) {
    super(message);
    this.name = "ExternalSideEffectMutationClaimLostError";
  }
}

function resolveExternalSideEffectClaimLeaseMs(input: ExternalSideEffectClaimInput): number | undefined {
  const explicitLeaseDurationMs = input.claimLeaseDurationMs;
  if (explicitLeaseDurationMs !== undefined) {
    return explicitLeaseDurationMs;
  }
  if (input.disableDefaultClaimLease === true) {
    return undefined;
  }
  // Takeover is safe by default only where the dispatch marker can fence it.
  return input.mutationStore?.markDispatched ? DEFAULT_EXTERNAL_SIDE_EFFECT_CLAIM_LEASE_MS : undefined;
}

async function rotateExternalSideEffectMutationClaimAtBoundary<TValue>(
  input: IdempotentExternalSideEffectRunInput<TValue>,
  claim: ExternalSideEffectClaimResult,
  claimLeaseDurationMs: number | undefined,
): Promise<ExternalSideEffectClaimResult> {
  if (!claim.claimToken) {
    if (input.requireMutationClaimOwnership) {
      throw new ExternalSideEffectMutationClaimLostError(
        `${input.label} cannot cross the external boundary without a token-fenced mutation claim.`,
      );
    }
    return claim;
  }
  if (!input.mutationStore) {
    throw new ExternalSideEffectMutationClaimLostError(
      `${input.label} lost its mutation store before crossing the external boundary.`,
    );
  }

  if (input.mutationStore.markDispatched) {
    // The marker CAS rotates the token, fencing every holder of the
    // pre-dispatch generation. It keeps the run's lease: dropping it would let
    // a concurrent leased claimer settle this live row immediately.
    const dispatched = await input.mutationStore.markDispatched({
      method: "POST",
      routePath: claim.routePath,
      idempotencyKey: claim.idempotencyKey,
      actorScope: claim.actorScope,
      claimToken: claim.claimToken,
      ...(claimLeaseDurationMs !== undefined ? { leaseDurationMs: claimLeaseDurationMs } : {}),
    });
    if (dispatched.outcome !== "dispatched" || !dispatched.record.claimToken) {
      throw new ExternalSideEffectMutationClaimLostError(
        `${input.label} lost mutation ownership before crossing the external boundary.`,
      );
    }
    return {
      ...claim,
      claimToken: dispatched.record.claimToken,
    };
  }

  // Legacy stores without the dispatch marker keep the release/re-claim
  // rotation. The renewed claim is never leased: without a marker, takeover
  // could not tell a sent claim from an unsent one.
  const boundaryCheckedAt = new Date().toISOString();
  const released = await input.mutationStore.markFailed({
    method: "POST",
    routePath: claim.routePath,
    idempotencyKey: claim.idempotencyKey,
    actorScope: claim.actorScope,
    updatedAt: boundaryCheckedAt,
    claimToken: claim.claimToken,
  });
  if (released !== true) {
    throw new ExternalSideEffectMutationClaimLostError(
      `${input.label} lost mutation ownership before crossing the external boundary.`,
    );
  }

  const refreshed = await input.mutationStore.claim({
    method: "POST",
    routePath: claim.routePath,
    idempotencyKey: claim.idempotencyKey,
    actorScope: claim.actorScope,
    payloadHash: claim.payloadHash,
  });
  if (refreshed.outcome !== "claimed" || !refreshed.record.claimToken) {
    throw new ExternalSideEffectMutationClaimLostError(
      `${input.label} could not renew mutation ownership before crossing the external boundary.`,
    );
  }
  return {
    ...claim,
    claimToken: refreshed.record.claimToken,
  };
}

function isExternalSideEffectBoundaryClaimLostError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EXTERNAL_SIDE_EFFECT_BOUNDARY_CLAIM_LOST"
  );
}

function readExternalSideEffectReplayEligibility(
  run: ExternalSideEffectRunRecord,
): { eligible: true } | { eligible: false; reason: ExternalSideEffectReplayWorkerSkipReason; message: string } {
  if (run.status === "failed_before_boundary" || run.status === "claimed_not_sent") {
    return { eligible: true };
  }
  if (run.status === "completed" || run.status === "blocked_duplicate") {
    return {
      eligible: false,
      reason: "completed",
      message: "External side-effect run is already completed or blocked as a duplicate.",
    };
  }
  if (run.status === "external_call_started" || run.status === "unknown_external_outcome") {
    return {
      eligible: false,
      reason: "external_boundary_already_crossed",
      message:
        "External boundary was already crossed; replay is blocked until an operator reconciles the external system.",
    };
  }
  if (run.status === "idempotency_unavailable") {
    return {
      eligible: false,
      reason: "idempotency_unavailable",
      message: "Replay-safe idempotency was unavailable for this run, so the worker will not retry it.",
    };
  }
  return {
    eligible: false,
    reason: "blocked_or_unrecoverable",
    message: "External side-effect run is not recoverable by the replay worker.",
  };
}

/** A key problem skips this run with its own message; the other runs in the batch still go on. */
async function buildReplayJob<TValue>(
  run: ExternalSideEffectRunRecord,
  input: ExternalSideEffectReplayWorkerInput<TValue>,
): Promise<{ job?: IdempotentExternalSideEffectRunInput<TValue>; keyProblem?: string }> {
  try {
    return { job: await input.buildJob(run) };
  } catch (error) {
    if (!(error instanceof ProtectedKeyError)) throw error;
    return { keyProblem: error.message };
  }
}

/**
 * Crossed runs are never resent. A job that supplies a provider read probe may
 * settle a proven-landed effect; anything else keeps the boundary-crossed skip.
 */
async function reconcileCrossedReplayRun<TValue>(
  run: ExternalSideEffectRunRecord,
  input: ExternalSideEffectReplayWorkerInput<TValue>,
): Promise<ExternalSideEffectReplayWorkerResult<TValue> | undefined> {
  const { job, keyProblem } = await buildReplayJob(run, input);
  if (!job) {
    return keyProblem ? { status: "skipped", run, reason: "job_unavailable", message: keyProblem } : undefined;
  }
  const identityMismatch = readReplayJobIdentityMismatch(run, job);
  if (identityMismatch) {
    return { status: "skipped", run, reason: "job_identity_mismatch", message: identityMismatch };
  }
  return reconcileCrossedExternalSideEffectRun(run, job, { checkedAt: input.checkedAt });
}

function readReplayJobIdentityMismatch<TValue>(
  run: ExternalSideEffectRunRecord,
  job: IdempotentExternalSideEffectRunInput<TValue>,
): string | undefined {
  if (job.idempotencyKey !== run.idempotencyKey) {
    return "Replay job must preserve the original external side-effect idempotency key.";
  }
  if (job.boundary !== run.boundary) {
    return "Replay job boundary does not match the recorded external side-effect run.";
  }
  if (job.catalogId !== run.catalogId || job.connectionId !== run.connectionId || job.actionId !== run.actionId) {
    return "Replay job capability identity does not match the recorded external side-effect run.";
  }
  const jobActorScope = job.actorScope?.trim() || job.connectionId || job.catalogId || "";
  if (jobActorScope !== run.actorScope) {
    return "Replay job actor scope does not match the recorded external side-effect mutation identity.";
  }
  const jobRoutePath = [
    "external_side_effect",
    job.boundary,
    job.catalogId ?? "unknown_catalog",
    job.connectionId ?? "unknown_connection",
    job.actionId ?? "unknown_action",
  ].join(":");
  if (jobRoutePath !== run.routePath) {
    return "Replay job route does not match the recorded external side-effect mutation identity.";
  }
  return undefined;
}

function buildCurrentReplayRunBlock(
  run: ExternalSideEffectRunRecord,
  identity: Pick<ExternalSideEffectClaimResult, "idempotencyKey" | "payloadHash" | "actorScope" | "routePath">,
): ExternalSideEffectClaimResult | undefined {
  if (
    run.payloadHash === identity.payloadHash &&
    (run.status === "claimed_not_sent" || run.status === "failed_before_boundary")
  ) {
    return undefined;
  }
  const replayOutcome: IntegrationExternalWritebackReplayOutcome =
    run.payloadHash !== identity.payloadHash
      ? "payload_mismatch"
      : run.status === "completed" || run.status === "blocked_duplicate"
        ? "duplicate"
        : run.status === "idempotency_unavailable"
          ? "idempotency_unavailable"
          : run.status === "unknown_external_outcome"
            ? "unknown_after_send"
            : run.status === "external_call_started"
              ? "in_progress"
              : "payload_mismatch";
  return {
    replayPolicy: "idempotent_external",
    replayOutcome,
    replayAttempt: "blocked",
    resumable: false,
    resumeState: mapExternalSideEffectResumeState(replayOutcome),
    ...identity,
    sideEffectRunId: run.runId,
  };
}

export function buildExternalSideEffectReplayOutput(
  claim: ExternalSideEffectClaimResult,
  output: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...output,
    replayPolicy: claim.replayPolicy,
    replayOutcome: claim.replayOutcome,
    replayAttempt: claim.replayAttempt,
    resumable: claim.resumable,
    resumeState: claim.resumeState,
    ...(claim.sideEffectRunId ? { sideEffectRunId: claim.sideEffectRunId } : {}),
    idempotencyKey: claim.idempotencyKey,
    payloadHash: claim.payloadHash,
  };
}

function mapExternalSideEffectResumeState(
  outcome: IntegrationExternalWritebackReplayOutcome,
): IntegrationExternalWritebackResumeState {
  if (outcome === "duplicate") {
    return "completed";
  }
  if (outcome === "in_progress") {
    return "in_progress";
  }
  if (outcome === "payload_mismatch") {
    return "payload_mismatch";
  }
  if (outcome === "idempotency_unavailable") {
    return "idempotency_unavailable";
  }
  if (outcome === "unknown_after_send") {
    return "manual_review_unknown_external_outcome";
  }
  return "not_resumable";
}

async function recordExternalSideEffectRun(
  input: ExternalSideEffectClaimInput,
  claim: ExternalSideEffectClaimResult,
): Promise<ExternalSideEffectClaimResult> {
  const sideEffectRunStore = input.sideEffectRunStore;
  if (!sideEffectRunStore) {
    return claim;
  }
  const { checkedAt } = input;
  const createdOrExisting = await sideEffectRunStore.createOrGet(
    {
      workspaceId: input.workspaceId,
      boundary: input.boundary,
      routePath: claim.routePath,
      catalogId: input.catalogId,
      connectionId: input.connectionId,
      actionId: input.actionId,
      actorScope: claim.actorScope,
      idempotencyKey: claim.idempotencyKey,
      payloadHash: claim.payloadHash,
      status: externalRunStatusForReplayOutcome(claim.replayOutcome),
      replayOutcome: claim.replayOutcome,
      replayAttempt: claim.replayAttempt,
      requestPayload: summarizeExternalSideEffectRequest(
        input.payload,
        normalizeExternalDestinationFingerprint(input.externalDestinationFingerprint),
      ),
    },
    checkedAt,
  );
  const run = await settleUnknownAfterSendRun(sideEffectRunStore, createdOrExisting, claim, checkedAt);
  const persistedBlock = buildCurrentReplayRunBlock(run, {
    idempotencyKey: claim.idempotencyKey,
    payloadHash: claim.payloadHash,
    actorScope: claim.actorScope,
    routePath: claim.routePath,
  });
  if (persistedBlock) {
    return persistedBlock;
  }
  return {
    ...claim,
    sideEffectRunId: run.runId,
  };
}

/**
 * A claim settled `unknown_after_send` means an interrupted holder crossed the
 * dispatch boundary. Its run ledger can still read `external_call_started` (or
 * `claimed_not_sent` for a best-effort mirror); converge it to
 * `unknown_external_outcome` so the operator sees the truth instead of an
 * in-progress run forever. The CAS on the observed status keeps any concurrent
 * winner, and the returned row reflects it.
 */
async function settleUnknownAfterSendRun(
  store: ExternalSideEffectRunStore,
  run: ExternalSideEffectRunRecord,
  claim: ExternalSideEffectClaimResult,
  checkedAt: string,
): Promise<ExternalSideEffectRunRecord> {
  if (
    claim.replayOutcome !== "unknown_after_send" ||
    run.payloadHash !== claim.payloadHash ||
    (run.status !== "external_call_started" && run.status !== "claimed_not_sent")
  ) {
    return run;
  }
  return await store.markFailureIfStatus(
    run.runId,
    run.status,
    {
      status: "unknown_external_outcome",
      errorText: "An interrupted holder crossed the dispatch boundary; the external outcome is unknown.",
    },
    checkedAt,
  );
}

function externalRunStatusForReplayOutcome(
  outcome: IntegrationExternalWritebackReplayOutcome,
): ExternalSideEffectRunStatus {
  if (outcome === "duplicate") {
    return "blocked_duplicate";
  }
  if (outcome === "payload_mismatch") {
    return "payload_mismatch";
  }
  if (outcome === "idempotency_unavailable") {
    return "idempotency_unavailable";
  }
  if (outcome === "unknown_after_send") {
    return "unknown_external_outcome";
  }
  return "claimed_not_sent";
}

async function markExternalSideEffectRunStarted(
  store: ExternalSideEffectRunStore | undefined,
  claim: ExternalSideEffectClaimResult,
  checkedAt: string,
): Promise<void> {
  if (claim.sideEffectRunId) {
    await store?.markExternalCallStarted(claim.sideEffectRunId, undefined, checkedAt);
  }
}

async function safeMarkIdempotentExternalSideEffectCompleted(
  mutationStore: MutationIdempotencyStore | undefined,
  claim: ExternalSideEffectClaimResult,
  checkedAt: string,
): Promise<void> {
  try {
    await markIdempotentExternalSideEffectCompleted(mutationStore, claim, checkedAt);
  } catch {
    // The external boundary has already been crossed. Do not reopen this
    // idempotency key for automatic retry just because local bookkeeping failed.
  }
}

async function safeMarkExternalSideEffectRunCompleted(
  store: ExternalSideEffectRunStore | undefined,
  claim: ExternalSideEffectClaimResult,
  value: unknown,
  checkedAt: string,
  expectedStatus: ExternalSideEffectRunStatus,
): Promise<void> {
  try {
    await markExternalSideEffectRunCompleted(store, claim, value, checkedAt);
  } catch (error) {
    await safeMarkExternalSideEffectRunFailed(store, claim, error, true, checkedAt, expectedStatus);
  }
}

async function safeMarkExternalSideEffectRunFailed(
  store: ExternalSideEffectRunStore | undefined,
  claim: ExternalSideEffectClaimResult,
  error: unknown,
  externalCallStarted: boolean,
  checkedAt: string,
  expectedStatus?: ExternalSideEffectRunStatus,
): Promise<void> {
  try {
    await markExternalSideEffectRunFailed(store, claim, error, externalCallStarted, checkedAt, expectedStatus);
  } catch {
    // Best effort only: callers still receive the original execution result.
  }
}

async function markExternalSideEffectRunCompleted(
  store: ExternalSideEffectRunStore | undefined,
  claim: ExternalSideEffectClaimResult,
  value: unknown,
  checkedAt: string,
): Promise<void> {
  if (claim.sideEffectRunId) {
    const providerMessageId = readExternalSideEffectProviderMessageId(value);
    await store?.markCompleted(
      claim.sideEffectRunId,
      {
        replayOutcome: claim.replayOutcome,
        responsePayload: {
          ...summarizeExternalSideEffectPayload(value),
          ...(providerMessageId ? { providerMessageId } : {}),
        },
        externalReferenceId: providerMessageId
          ? `providerMessageId:${providerMessageId}`
          : readExternalReferenceId(value),
      },
      checkedAt,
    );
  }
}

/** The minimal connector receipt identity retained for recovery; never truncate an identity into a different one. */
export function readExternalSideEffectProviderMessageId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const nested = record.result;
  const source =
    typeof record.dispatchKind === "string" &&
    typeof record.capabilityId === "string" &&
    nested &&
    typeof nested === "object" &&
    !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : record;
  const candidate = typeof source.providerMessageId === "string" ? source.providerMessageId.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(candidate)) return undefined;
  return redactSecretText(candidate).redactionCount === 0 ? candidate : undefined;
}

async function markExternalSideEffectRunFailed(
  store: ExternalSideEffectRunStore | undefined,
  claim: ExternalSideEffectClaimResult,
  error: unknown,
  externalCallStarted: boolean,
  checkedAt: string,
  expectedStatus?: ExternalSideEffectRunStatus,
): Promise<void> {
  if (claim.sideEffectRunId) {
    const failure = {
      status: externalCallStarted ? ("unknown_external_outcome" as const) : ("failed_before_boundary" as const),
      errorText: error instanceof Error ? error.message : "external_side_effect_failed",
    };
    if (expectedStatus) {
      await store?.markFailureIfStatus(claim.sideEffectRunId, expectedStatus, failure, checkedAt);
      return;
    }
    await store?.markFailure(claim.sideEffectRunId, failure, checkedAt);
  }
}

function summarizeExternalSideEffectPayload(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") {
    return { valueKind: typeof value };
  }
  if (Array.isArray(value)) {
    return { valueKind: "array", itemCount: value.length };
  }
  const record = value as Record<string, unknown>;
  const source =
    record.output && typeof record.output === "object" && !Array.isArray(record.output)
      ? (record.output as Record<string, unknown>)
      : record;
  const workflowRunId = readFirstExternalSideEffectString(source, ["workflowRunId", "flowRunId", "runId", "run_id"]);
  const workflowRunStatus = readFirstExternalSideEffectString(source, ["workflowRunStatus", "flowRunStatus", "status"]);
  const workflowRunUrl = sanitizeExternalSideEffectUrl(
    readFirstExternalSideEffectString(source, ["workflowRunUrl", "flowRunUrl", "webUrl", "url"]),
  );
  return {
    valueKind: "object",
    keys: Object.keys(record).sort(),
    ...(workflowRunId ? { workflowRunId } : {}),
    ...(workflowRunStatus ? { workflowRunStatus } : {}),
    ...(workflowRunUrl ? { workflowRunUrl } : {}),
    ...(workflowRunStatus ? { workflowRunStatusSource: "webhook_response" } : {}),
  };
}

function summarizeExternalSideEffectRequest(
  value: unknown,
  externalDestinationFingerprint: string | undefined,
): Record<string, unknown> {
  return {
    ...summarizeExternalSideEffectPayload(value),
    ...(externalDestinationFingerprint ? { externalDestinationFingerprint } : {}),
  };
}

function readExternalReferenceId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const output =
    record.output && typeof record.output === "object" && !Array.isArray(record.output) ? record.output : record;
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return undefined;
  }
  for (const key of ["workflowRunId", "flowRunId", "runId", "run_id", "id", "messageId", "threadId", "url", "webUrl"]) {
    const field = (output as Record<string, unknown>)[key];
    if (typeof field === "string" && field.trim()) {
      return `${key}:${field.trim().slice(0, 128)}`;
    }
  }
  return undefined;
}

function readFirstExternalSideEffectString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim().slice(0, 512);
    }
  }
  return undefined;
}

function sanitizeExternalSideEffectUrl(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export async function markIdempotentExternalSideEffectCompleted(
  mutationStore: MutationIdempotencyStore | undefined,
  claim: ExternalSideEffectClaimResult,
  updatedAt: string,
): Promise<void> {
  const settled = await mutationStore?.markCompleted({
    method: "POST",
    routePath: claim.routePath,
    idempotencyKey: claim.idempotencyKey,
    actorScope: claim.actorScope,
    updatedAt,
    ...(claim.claimToken ? { claimToken: claim.claimToken } : {}),
  });
  if (claim.claimToken && settled !== true) {
    throw new ExternalSideEffectMutationClaimLostError(
      `External side-effect mutation ${claim.idempotencyKey} lost ownership before completion.`,
    );
  }
}

export async function markIdempotentExternalSideEffectFailed(
  mutationStore: MutationIdempotencyStore | undefined,
  claim: ExternalSideEffectClaimResult,
  updatedAt: string,
): Promise<void> {
  const settled = await mutationStore?.markFailed({
    method: "POST",
    routePath: claim.routePath,
    idempotencyKey: claim.idempotencyKey,
    actorScope: claim.actorScope,
    updatedAt,
    ...(claim.claimToken ? { claimToken: claim.claimToken } : {}),
  });
  if (claim.claimToken && settled !== true) {
    throw new ExternalSideEffectMutationClaimLostError(
      `External side-effect mutation ${claim.idempotencyKey} lost ownership before failure settlement.`,
    );
  }
}

async function safeMarkIdempotentExternalSideEffectUnknownAfterSend(
  mutationStore: MutationIdempotencyStore | undefined,
  claim: ExternalSideEffectClaimResult,
  updatedAt: string,
): Promise<void> {
  if (!claim.claimToken || !mutationStore?.markUnknownAfterSend) {
    return;
  }
  try {
    // Token-fenced: a generation that already lost the row changes nothing.
    await mutationStore.markUnknownAfterSend({
      method: "POST",
      routePath: claim.routePath,
      idempotencyKey: claim.idempotencyKey,
      actorScope: claim.actorScope,
      claimToken: claim.claimToken,
      updatedAt,
    });
  } catch (error) {
    // Best effort: the run ledger already records the unknown outcome, and a
    // dispatched pending row settles as `unknown_after_send` on takeover.
    log.warn("external side-effect unknown_after_send settlement failed", {
      routePath: claim.routePath,
      sideEffectRunId: claim.sideEffectRunId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function discardIdempotentExternalSideEffectPending(
  mutationStore: MutationIdempotencyStore | undefined,
  claim: ExternalSideEffectClaimResult,
): Promise<boolean> {
  if (!claim.claimToken) {
    return false;
  }
  return (
    (await mutationStore?.discardPending?.({
      method: "POST",
      routePath: claim.routePath,
      idempotencyKey: claim.idempotencyKey,
      actorScope: claim.actorScope,
      payloadHash: claim.payloadHash,
      claimToken: claim.claimToken,
    })) === true
  );
}

function formatExternalSideEffectReplayBlockMessage(
  label: string,
  outcome: IntegrationExternalWritebackReplayOutcome,
): string {
  if (outcome === "duplicate") {
    return `${label} already completed for this idempotency key; the external request was not sent again.`;
  }
  if (outcome === "in_progress") {
    return `${label} is already in progress for this idempotency key; the external request was not sent again.`;
  }
  if (outcome === "payload_mismatch") {
    return `${label} idempotency key was reused with a different payload; the external request was not sent.`;
  }
  if (outcome === "unknown_after_send") {
    return `${label}: the outcome of an earlier attempt is unknown (it may already have been sent); it will not be sent again automatically. Reconcile it with the provider.`;
  }
  return `${label} replay-safe idempotency is unavailable; the external request was not sent.`;
}

function buildExternalSideEffectIntentId(input: ExternalSideEffectIntentInput): string {
  return `external-side-effect-${hashStableIntentParts([input.boundary, input.catalogId, input.connectionId, input.actionId, input.checkedAt])}`;
}

function buildExternalSideEffectIdempotencyKey(input: ExternalSideEffectIntentInput): string {
  return hashStableIntentParts([
    input.boundary,
    input.catalogId,
    input.connectionId,
    input.actionId,
    input.externalReferenceId,
    ...(input.inputKeys ?? []),
    ...(input.outputKeys ?? []),
  ]);
}

function hashStableIntentParts(parts: Array<string | undefined>): string {
  return domainSeparatedDigestHex(JSON.stringify(parts.map((part) => part ?? ""))).slice(0, 24);
}

function domainSeparatedDigestHex(canonicalPayload: string): string {
  return createHash("sha256")
    .update(EXTERNAL_SIDE_EFFECT_DIGEST_DOMAIN_KEY)
    .update("\0")
    .update(canonicalPayload)
    .digest("hex");
}

function hashStableJson(value: unknown): string {
  return domainSeparatedDigestHex(stableStringify(value));
}

export function hashExternalSideEffectPayload(
  value: unknown,
  externalDestinationFingerprint: string | undefined,
): string {
  return externalDestinationFingerprint
    ? hashStableJson({ externalDestinationFingerprint, payload: value })
    : hashStableJson(value);
}

export function fingerprintExternalSideEffectDestination(destination: string): string {
  const trimmed = destination.trim();
  if (!trimmed) {
    throw new Error("External side-effect destination must be non-empty before fingerprinting.");
  }
  let canonical: string;
  try {
    const parsed = new URL(trimmed);
    parsed.hash = "";
    canonical = parsed.toString();
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
    // Non-URL destinations (for example provider resource identifiers) remain
    // supported as opaque canonical strings.
    canonical = trimmed;
  }
  return createHash("sha256")
    .update(EXTERNAL_SIDE_EFFECT_DESTINATION_DIGEST_DOMAIN_KEY)
    .update("\0")
    .update(canonical)
    .digest("hex");
}

function normalizeExternalDestinationFingerprint(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new Error("External side-effect destination fingerprint must be a SHA-256 hex digest.");
  }
  return normalized;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function clampReplayWorkerLimit(value: number): number {
  if (!Number.isFinite(value)) {
    return 100;
  }
  return Math.max(0, Math.min(500, Math.floor(value)));
}
