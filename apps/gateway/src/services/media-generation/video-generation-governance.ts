import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  canonicalJsonString,
  type ApprovalRequest,
  type DurableRunRecord,
  type ToolGrantRecord,
  type ToolInvokeRequest,
  type VideoGenerationProviderId,
} from "@goatcitadel/contracts";
import type { ToolExecutionRestriction } from "@goatcitadel/policy-engine";
import {
  isVideoPreapprovalGrant,
  matchesVideoPreapprovalTerms,
  videoPreapprovalSlotIds,
  type VideoPreapprovalScope,
  type VideoPreapprovalTerms,
} from "./video-generation-preapproval.js";
import { getVideoProviderDescriptor } from "./video-providers.js";
import {
  parseVideoStartPayload,
  readVideoWorkflowPayload,
  type VideoGenerationAuthority,
  type VideoWorkflowPayload,
} from "./video-generation-workflow.js";

export interface VideoGenerationSettings {
  providerId: VideoGenerationProviderId;
}
const PRICE_CENTS_PER_SECOND: Record<VideoGenerationProviderId, number> = {
  google: 10,
  fal: 10,
  openrouter: 40,
};

function quoteFor(payload: VideoWorkflowPayload) {
  const model = getVideoProviderDescriptor(payload.providerId)?.model;
  const durationSeconds = payload.durationSeconds;
  if (!model || !durationSeconds || payload.model !== model) {
    throw new Error("The video estimate is unavailable for this job.");
  }
  return {
    providerId: payload.providerId,
    model,
    durationSeconds,
    resolution: "720p",
    estimatedCostUsd: (PRICE_CENTS_PER_SECOND[payload.providerId] * durationSeconds) / 100,
  };
}

type Identity = { toolRunId: string; turnId: string; sessionId: string; workspaceId: string };
type Quote = ReturnType<typeof quoteFor>;

function identityFor(request: ToolInvokeRequest): Identity | undefined {
  const { toolRunId, turnId, sessionId, workspaceId } = request;
  if (toolRunId && turnId && sessionId && workspaceId) return { toolRunId, turnId, sessionId, workspaceId };
  return undefined;
}

function requestHash(payload: VideoWorkflowPayload, identity: Identity, quote: Quote): string {
  return createHash("sha256").update(canonicalJsonString({ payload, identity, quote })).digest("hex");
}

interface GovernancePorts {
  settings(): Partial<VideoGenerationSettings> | undefined;
  providerReady(id: VideoGenerationProviderId): boolean;
  enabled(): Promise<boolean>;
  getApproval(id: string): Promise<ApprovalRequest>;
  preapproval?: {
    resolveScope(request: ToolInvokeRequest): Promise<VideoPreapprovalScope | undefined>;
    canOffer(request: ToolInvokeRequest): Promise<boolean>;
    listActive(sessionId: string): Promise<ToolGrantRecord[]>;
    getGrant(id: string): Promise<ToolGrantRecord | undefined>;
    getTerms(grants: ToolGrantRecord[]): Promise<Map<string, VideoPreapprovalTerms>>;
    getRuns(ids: string[]): Promise<Map<string, DurableRunRecord>>;
    hasSubmitted(runId: string): Promise<boolean>;
    canDispatch(run: DurableRunRecord, payload: VideoWorkflowPayload, actorId: string): Promise<boolean>;
  };
}

export function createVideoGenerationGovernance(ports: GovernancePorts) {
  const selectedProvider = () => {
    const id = ports.settings()?.providerId;
    return id && getVideoProviderDescriptor(id) && ports.providerReady(id) ? id : undefined;
  };
  const canSubmitWithProvider = async (id: VideoGenerationProviderId) =>
    (await ports.enabled()) && selectedProvider() === id;

  async function assertApproval(id: string, identity: Identity, quote: Quote, hash: string): Promise<void> {
    const approval = await ports.getApproval(id);
    if (
      approval.kind !== "video.generate" ||
      approval.status !== "approved" ||
      approval.linkage?.workspaceId !== identity.workspaceId ||
      approval.linkage.sessionId !== identity.sessionId ||
      approval.linkage.turnId !== identity.turnId ||
      approval.preview.videoRequestHash !== hash ||
      !isDeepStrictEqual(approval.preview.videoGeneration, quote)
    ) {
      throw new Error("The video approval no longer matches this job. Request a new approval.");
    }
  }

  async function eligibleScope(request: ToolInvokeRequest) {
    try {
      const preapproval = ports.preapproval;
      const scope = await preapproval?.resolveScope(request);
      return scope && (await preapproval?.canOffer(request)) ? scope : undefined;
    } catch {
      // Optional grant lookup must not interfere with the ordinary one-time approval.
      return undefined;
    }
  }

  async function findFollowUp(
    request: ToolInvokeRequest,
    payload: VideoWorkflowPayload,
    reviewedScope?: VideoPreapprovalScope,
  ) {
    const identity = identityFor(request);
    const preapproval = ports.preapproval;
    const scope = reviewedScope ?? (await eligibleScope(request));
    if (!identity || !preapproval || !scope || !(await canSubmitWithProvider(payload.providerId))) {
      return undefined;
    }
    const quote = quoteFor(payload);
    const hash = requestHash(payload, identity, quote);
    const active = await preapproval.listActive(scope.sessionId);
    const recordedTerms = await preapproval.getTerms(active);
    const candidates = active.filter((grant) => {
      const terms = recordedTerms.get(grant.grantId);
      return terms && isVideoPreapprovalGrant(grant, terms) && matchesVideoPreapprovalTerms(terms, scope, quote);
    });
    if (!candidates.length) return undefined;
    const runs = await preapproval.getRuns(candidates.flatMap((grant) => videoPreapprovalSlotIds(grant.grantId)));
    for (const grant of candidates) {
      const available = videoPreapprovalSlotIds(grant.grantId).some((id) => {
        const run = runs.get(id);
        return !run || run.metadata?.videoRequestHash === hash;
      });
      const sourceApprovalId = recordedTerms.get(grant.grantId)?.sourceApprovalId;
      if (available && sourceApprovalId) {
        return { grant, hash, actorId: scope.actorId, sourceApprovalId, estimatedCostUsd: quote.estimatedCostUsd };
      }
    }
    return undefined;
  }

  const authority: VideoGenerationAuthority = {
    selectedProvider,
    findFollowUp,
    authorizeStart: async (request, payload) => {
      const identity = identityFor(request);
      if (!identity || !(await canSubmitWithProvider(payload.providerId))) {
        throw new Error("Video provider selection is unavailable for this Chat.");
      }
      const quote = quoteFor(payload);
      const hash = requestHash(payload, identity, quote);
      if (request.approvedByApprovalId) {
        await assertApproval(request.approvedByApprovalId, identity, quote, hash);
        return request.approvedByApprovalId;
      }
      throw new Error("This video requires operator approval.");
    },
    assertRunAuthority: async (run, operationSubmitted) => {
      const payload = readVideoWorkflowPayload(run);
      const { videoAuthorizationId, videoPreapprovalGrantId, videoRequestHash, turnId, toolRunId } = run.metadata ?? {};
      if (
        !payload ||
        (typeof videoAuthorizationId !== "string" && typeof videoPreapprovalGrantId !== "string") ||
        typeof turnId !== "string" ||
        typeof toolRunId !== "string"
      ) {
        throw new Error("Video provider selection or authorization is no longer available.");
      }
      const identity = { workspaceId: payload.workspaceId, sessionId: payload.sessionId, turnId, toolRunId };
      const quote = quoteFor(payload);
      const hash = requestHash(payload, identity, quote);
      if (typeof videoAuthorizationId === "string") {
        if (!operationSubmitted && !(await canSubmitWithProvider(payload.providerId)))
          throw new Error("Video provider selection is no longer available.");
        await assertApproval(videoAuthorizationId, identity, quote, hash);
        return;
      }
      const preapproval = ports.preapproval;
      const grant =
        preapproval && typeof videoPreapprovalGrantId === "string"
          ? await preapproval.getGrant(videoPreapprovalGrantId)
          : undefined;
      const terms = preapproval && grant ? (await preapproval.getTerms([grant])).get(grant.grantId) : undefined;
      if (
        !preapproval ||
        !grant ||
        !terms ||
        videoRequestHash !== hash ||
        run.metadata?.videoPreapprovalSourceApprovalId !== terms.sourceApprovalId ||
        run.metadata?.videoEstimatedCostUsd !== quote.estimatedCostUsd ||
        !isVideoPreapprovalGrant(grant, terms) ||
        !videoPreapprovalSlotIds(grant.grantId).includes(run.runId) ||
        !matchesVideoPreapprovalTerms(terms, { ...identity, actorId: terms.actorId }, quote)
      ) {
        throw new Error("The reserved video no longer matches its follow-up authorization.");
      }
      // The provider already accepted this operation. Retain its durable handle and finish retrieving the paid result.
      if (operationSubmitted || (await preapproval.hasSubmitted(run.runId))) return;
      if (
        !(await canSubmitWithProvider(payload.providerId)) ||
        grant.revokedAt ||
        !grant.expiresAt ||
        Date.parse(grant.expiresAt) <= Date.now() ||
        !(await preapproval.canDispatch(run, payload, terms.actorId))
      ) {
        throw new Error("The follow-up video authorization expired, was revoked, or requires approval.");
      }
    },
  };

  return {
    ...authority,
    inspect: async (
      request: ToolInvokeRequest,
      stage: "proposal" | "dispatch" | "replay",
      approvalId?: string,
    ): Promise<ToolExecutionRestriction | undefined> => {
      if (request.toolName !== "video.generate" || request.args.action === "status") return undefined;
      const identity = identityFor(request);
      const providerId = selectedProvider();
      if (!identity || !providerId || !(await ports.enabled())) {
        return { kind: "block", reason: "Select a configured video provider before generating a video in Chat." };
      }

      try {
        const payload = parseVideoStartPayload(request.args, identity, providerId);
        const quote = quoteFor(payload);
        const hash = requestHash(payload, identity, quote);
        if (approvalId && stage !== "proposal") {
          await assertApproval(approvalId, identity, quote, hash);
          return undefined;
        }
        const scope = await eligibleScope(request);
        if (scope && (await findFollowUp(request, payload, scope))) return undefined;
        const preview = {
          title: "Generate video",
          summary: `${quote.providerId} · ${quote.model} · ${quote.durationSeconds}s · estimated $${quote.estimatedCostUsd.toFixed(2)} USD`,
          videoGeneration: quote,
          videoRequestHash: hash,
          ...(scope ? { videoPreapprovalOffered: true } : {}),
        };
        return {
          kind: "review",
          reason: "Video generation requires approval for the selected provider and estimated cost.",
          preview,
        };
      } catch {
        return {
          kind: "block",
          reason: "Video arguments or the retained approval no longer match the selected provider.",
        };
      }
    },
  };
}
