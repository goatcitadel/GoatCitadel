import { createHash } from "node:crypto";
import {
  NotFoundError,
  type DurableRunRecord,
  type ToolGrantRecord,
  type ToolInvokeRequest,
  type VideoGenerationProviderId,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { VIDEO_GENERATION_WORKFLOW } from "./video-generation-workflow.js";

export const VIDEO_PREAPPROVAL_TOOL_PATTERN = "video.generate.preapproval";
export const VIDEO_PREAPPROVAL_SLOTS = 2;
export const VIDEO_PREAPPROVAL_DURATION_MS = 60 * 60 * 1000;

export interface VideoPreapprovalScope {
  workspaceId: string;
  sessionId: string;
  actorId: string;
}

export interface VideoPreapprovalQuote {
  providerId: VideoGenerationProviderId;
  model: string;
  estimatedCostUsd: number;
}

function quoteCents(quote: VideoPreapprovalQuote): number {
  const cents = Math.round(quote.estimatedCostUsd * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0 || quote.estimatedCostUsd !== cents / 100) {
    throw new Error("The video estimate must be a positive amount in whole cents.");
  }
  return cents;
}

export function buildVideoPreapprovalTerms(
  sourceApprovalId: string,
  scope: VideoPreapprovalScope,
  quote: VideoPreapprovalQuote,
) {
  const maxPerVideoCents = quoteCents(quote);
  return {
    sourceApprovalId,
    ...scope,
    providerId: quote.providerId,
    model: quote.model,
    maxPerVideoCents,
    estimatedTotalCents: maxPerVideoCents * (VIDEO_PREAPPROVAL_SLOTS + 1),
    slots: VIDEO_PREAPPROVAL_SLOTS,
    durationMs: VIDEO_PREAPPROVAL_DURATION_MS,
  };
}

export type VideoPreapprovalTerms = ReturnType<typeof buildVideoPreapprovalTerms>;

export function matchesVideoPreapprovalTerms(
  terms: VideoPreapprovalTerms,
  scope: VideoPreapprovalScope,
  quote: VideoPreapprovalQuote,
): boolean {
  return (
    terms.workspaceId === scope.workspaceId &&
    terms.sessionId === scope.sessionId &&
    terms.actorId === scope.actorId &&
    terms.providerId === quote.providerId &&
    terms.model === quote.model &&
    terms.slots === VIDEO_PREAPPROVAL_SLOTS &&
    terms.durationMs === VIDEO_PREAPPROVAL_DURATION_MS &&
    quoteCents(quote) <= terms.maxPerVideoCents
  );
}

export async function resolveVideoPreapprovalScope(
  storage: Pick<AsyncStorage, "chatTurnTraces" | "chatMessages" | "chatSessionMeta">,
  request: ToolInvokeRequest,
  remoteHardened: boolean,
): Promise<VideoPreapprovalScope | undefined> {
  const { sessionId, workspaceId, turnId, policyContext } = request;
  const actorId = policyContext?.authActorId;
  const origin = policyContext?.authActorSource;
  if (
    remoteHardened ||
    !policyContext ||
    !workspaceId ||
    !turnId ||
    !actorId ||
    !origin ||
    !["token", "basic", "loopback"].includes(origin) ||
    policyContext.surface !== "chat" ||
    policyContext.sourceTrustLevel ||
    // An agent's tool limits can say "always ask", which a standing approval would skip.
    policyContext.agentCeiling !== undefined ||
    request.externalRuntime ||
    request.sourceAttribution?.some(
      ({ trustLevel }) => trustLevel !== "trusted_operator" && trustLevel !== "trusted_workspace",
    ) ||
    (request.trustLevel && request.trustLevel !== "trusted_operator" && request.trustLevel !== "trusted_workspace")
  )
    return undefined;

  const trace = await storage.chatTurnTraces.get(turnId);
  if (trace.sessionId !== sessionId || trace.mode !== "chat") return undefined;
  const [message, session] = await Promise.all([
    storage.chatMessages.get(trace.userMessageId),
    storage.chatSessionMeta.get(sessionId),
  ]);
  if (
    session?.workspaceId !== workspaceId ||
    session.lifecycleStatus !== "active" ||
    !message ||
    message.sessionId !== sessionId ||
    message.sourceAuthority !== "operator" ||
    message.actorType !== "user" ||
    message.parentDelegationStepId
  )
    return undefined;
  return { sessionId, workspaceId, actorId };
}

export function isVideoPreapprovalGrant(grant: ToolGrantRecord, terms: VideoPreapprovalTerms): boolean {
  return (
    grant.createdBy === terms.actorId &&
    grant.toolPattern === VIDEO_PREAPPROVAL_TOOL_PATTERN &&
    grant.scope === "session" &&
    grant.scopeRef === terms.sessionId &&
    grant.decision === "allow" &&
    grant.grantType === "ttl"
  );
}

export function videoPreapprovalGrantKey(grantId: string): string {
  return `video_preapproval_grant_v1:${grantId}`;
}

export async function readVideoPreapprovalTerms(
  storage: Pick<AsyncStorage, "systemSettings">,
  grants: ToolGrantRecord[],
): Promise<Map<string, VideoPreapprovalTerms>> {
  const candidates = grants.filter((grant) => grant.toolPattern === VIDEO_PREAPPROVAL_TOOL_PATTERN);
  if (!candidates.length) return new Map();
  const rows = await storage.systemSettings.getMany(candidates.map((grant) => videoPreapprovalGrantKey(grant.grantId)));
  const stored = new Map(rows.map((row) => [row.key, row.value as VideoPreapprovalTerms | undefined]));
  const result = new Map<string, VideoPreapprovalTerms>();
  for (const grant of candidates) {
    const terms = stored.get(videoPreapprovalGrantKey(grant.grantId));
    if (terms && isVideoPreapprovalGrant(grant, terms)) result.set(grant.grantId, terms);
  }
  return result;
}

export async function findVideoPreapprovalGrant(
  storage: Pick<AsyncStorage, "toolGrants">,
  grantId: string,
): Promise<ToolGrantRecord | undefined> {
  try {
    return await storage.toolGrants.get(grantId);
  } catch (error) {
    if (error instanceof NotFoundError) return undefined;
    throw error;
  }
}

const preapprovalQuoteSchema = z.object({
  providerId: z.enum(["google", "fal", "openrouter"]),
  model: z.string().min(1),
  estimatedCostUsd: z.number().positive(),
});

interface VideoPreapprovalDecisionPorts {
  storage: Pick<
    AsyncStorage,
    "approvals" | "pendingApprovalActions" | "systemSettings" | "toolGrants" | "runImmediateTransaction"
  >;
  resolveScope(request: ToolInvokeRequest): Promise<VideoPreapprovalScope | undefined>;
  approveOnce(sessionId: string, approvalId: string, actorId: string): Promise<void>;
}

export async function approveVideoFollowUps(
  ports: VideoPreapprovalDecisionPorts,
  input: { sessionId: string; approvalId: string; actorId: string; requestHash: string },
): Promise<{ grant?: ToolGrantRecord; grantError?: string }> {
  const { storage } = ports;
  const { sessionId, approvalId, actorId } = input;
  const approval = await storage.approvals.get(approvalId);
  const pending = await storage.pendingApprovalActions.find(approvalId);
  if (
    approval.kind !== "video.generate" ||
    approval.linkage?.sessionId !== sessionId ||
    pending?.actionType !== "tool.invoke" ||
    pending.request.toolName !== "video.generate" ||
    approval.preview.videoPreapprovalOffered !== true ||
    approval.preview.videoRequestHash !== input.requestHash
  ) {
    throw new Error("This approval does not offer follow-up video jobs.");
  }
  const request = pending.request as unknown as ToolInvokeRequest;
  const scope = await ports.resolveScope(request);
  if (
    !scope ||
    scope.sessionId !== sessionId ||
    scope.actorId !== actorId ||
    scope.workspaceId !== approval.linkage.workspaceId ||
    request.turnId !== approval.linkage.turnId
  ) {
    throw new Error("The follow-up approval must come from the same operator and chat.");
  }
  const quote = preapprovalQuoteSchema.parse(approval.preview.videoGeneration);
  const terms = buildVideoPreapprovalTerms(approvalId, scope, quote);
  const approvalKey = `video_preapproval_approval_v1:${approvalId}`;
  async function readExisting() {
    const saved = (await storage.systemSettings.get<string>(approvalKey))?.value;
    if (typeof saved !== "string") return undefined;
    const grant = await findVideoPreapprovalGrant(storage, saved);
    if (!grant) return undefined;
    const recordedTerms = (await readVideoPreapprovalTerms(storage, [grant])).get(grant.grantId);
    return isDeepStrictEqual(recordedTerms, terms) ? grant : undefined;
  }
  const existing = await readExisting();
  if (existing) return { grant: existing };
  if (
    approval.status !== "pending" ||
    pending.resolvedAt ||
    (approval.expiresAt && Date.parse(approval.expiresAt) <= Date.now())
  ) {
    throw new Error("This approval has already been decided or has expired.");
  }
  await ports.approveOnce(sessionId, approvalId, actorId);
  const decided = await storage.approvals.get(approvalId);
  if (decided.status !== "approved" || decided.resolvedBy !== actorId) {
    throw new Error("The current video was not approved by this operator.");
  }
  try {
    const grant = await storage.runImmediateTransaction(async () => {
      const claim = await storage.systemSettings.compareAndSet(approvalKey, undefined, { pending: true });
      if (!claim) return await readExisting();
      const created = await storage.toolGrants.createTtlForDuration(
        {
          toolPattern: VIDEO_PREAPPROVAL_TOOL_PATTERN,
          scope: "session",
          scopeRef: sessionId,
          decision: "allow",
          createdBy: actorId,
        },
        VIDEO_PREAPPROVAL_DURATION_MS,
      );
      await storage.systemSettings.set(videoPreapprovalGrantKey(created.grantId), terms);
      await storage.systemSettings.set(approvalKey, created.grantId);
      return created;
    });
    if (grant) return { grant };
  } catch {
    const winner = await readExisting().catch(() => undefined);
    if (winner) return { grant: winner };
  }
  return { grantError: "The current video was approved. Check Tool Grants to confirm follow-up authorization." };
}

export function videoPreapprovalSlotIds(grantId: string): string[] {
  return Array.from({ length: VIDEO_PREAPPROVAL_SLOTS }, (_, slot) => {
    const hash = createHash("sha256")
      .update(JSON.stringify(["video-preapproval", grantId, slot]))
      .digest("hex");
    return `video-${hash.slice(0, 32)}`;
  });
}

export async function projectVideoPreapprovalGrantUses(
  storage: Pick<AsyncStorage, "durableRuns" | "systemSettings">,
  grants: ToolGrantRecord[],
): Promise<ToolGrantRecord[]> {
  const terms = await readVideoPreapprovalTerms(storage, grants);
  const reserved = grants.filter((grant) => terms.has(grant.grantId));
  if (!reserved.length) return grants;
  const runs = await storage.durableRuns.getRunsByIds(
    reserved.flatMap((grant) => videoPreapprovalSlotIds(grant.grantId)),
  );
  const remaining = new Map(
    reserved.map((grant) => {
      const available = videoPreapprovalSlotIds(grant.grantId).filter((id) => !runs.has(id)).length;
      return [grant.grantId, grant.revokedAt || !(Date.parse(grant.expiresAt ?? "") > Date.now()) ? 0 : available];
    }),
  );
  return grants.map((grant) =>
    remaining.has(grant.grantId) ? { ...grant, usesRemaining: remaining.get(grant.grantId) } : grant,
  );
}

interface VideoPreapprovalSlotPorts {
  getRuns(ids: string[]): Promise<Map<string, DurableRunRecord>>;
  createRun(runId: string, requestHash: string): Promise<DurableRunRecord>;
}

/** The durable run's unique ID is the claim, and its request hash identifies an exact retry. */
export async function claimVideoPreapprovalSlot(
  ports: VideoPreapprovalSlotPorts,
  grantId: string,
  requestHash: string,
): Promise<DurableRunRecord | undefined> {
  const ids = videoPreapprovalSlotIds(grantId);
  const existing = await ports.getRuns(ids);
  const matches = (run: DurableRunRecord | undefined, id: string) =>
    run?.runId === id &&
    run.workflowKey === VIDEO_GENERATION_WORKFLOW &&
    run.metadata?.videoPreapprovalGrantId === grantId &&
    run.metadata?.videoRequestHash === requestHash;
  for (const id of ids) {
    const run = existing.get(id);
    if (matches(run, id)) return run;
  }
  for (const id of ids) {
    if (existing.has(id)) continue;
    let run: DurableRunRecord;
    try {
      run = await ports.createRun(id, requestHash);
    } catch (error) {
      const winner = (await ports.getRuns([id])).get(id);
      if (!winner) throw error;
      if (matches(winner, id)) return winner;
      continue;
    }
    if (!matches(run, id)) throw new Error("The video slot was reserved for a different request.");
    return run;
  }
  return undefined;
}
