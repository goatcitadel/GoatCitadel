import type {
  DurableRunRecord,
  VideoGenerationEvidence,
  VideoGenerationProviderId,
  VideoGenerationRequest,
  ToolInvokeRequest,
  ToolGrantRecord,
  VideoGenerationResponse,
} from "@goatcitadel/contracts";
import { z } from "zod";
import { readDailySpendingRefusal } from "../daily-spending-limit.js";
import { getVideoProviderDescriptor, type VideoOperationHandle, type VideoPollResult } from "./video-providers.js";

export const VIDEO_GENERATION_WORKFLOW = "media.video.generate";
const POLL_INTERVAL_MS = 15_000;
const MAX_LIFETIME_MS = 30 * 60 * 1000;

const workflowPayload = z
  .object({
    workspaceId: z.string().min(1),
    sessionId: z.string().min(1),
    providerId: z.enum(["google", "fal", "openrouter"]),
    prompt: z.string().trim().min(1).max(32000),
    model: z.string().optional(),
    durationSeconds: z.number().int().positive().optional(),
    aspectRatio: z.enum(["16:9", "9:16"]).optional(),
  })
  .strict();
export type VideoWorkflowPayload = z.infer<typeof workflowPayload>;

export interface VideoGenerationAuthority {
  selectedProvider(): VideoGenerationProviderId | undefined;
  findFollowUp(
    request: ToolInvokeRequest,
    payload: VideoWorkflowPayload,
  ): Promise<
    | {
        grant: ToolGrantRecord;
        hash: string;
        actorId: string;
        sourceApprovalId: string;
        estimatedCostUsd: number;
      }
    | undefined
  >;
  /** Resolve durable approval or an audited operator opt-in for this exact request. */
  authorizeStart(request: ToolInvokeRequest, payload: VideoWorkflowPayload): Promise<string>;
  /** Revalidate the retained authorization and provider selection before dispatch. */
  assertRunAuthority(run: DurableRunRecord, operationSubmitted?: boolean): Promise<void>;
}

export function parseVideoStartPayload(
  args: Record<string, unknown>,
  scope: Pick<VideoWorkflowPayload, "sessionId" | "workspaceId">,
  providerId: VideoGenerationProviderId,
): VideoWorkflowPayload {
  const input = workflowPayload
    .omit({ workspaceId: true, sessionId: true, providerId: true, model: true })
    .extend({ action: z.literal("start") })
    .strict()
    .parse(args);
  const { action: _action, ...options } = input;
  const provider = getVideoProviderDescriptor(providerId);
  if (!provider || (options.durationSeconds !== undefined && !provider.durations.includes(options.durationSeconds))) {
    throw new Error("The selected video provider does not support this duration.");
  }
  return {
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
    ...options,
    providerId,
    model: provider.model,
    durationSeconds: options.durationSeconds ?? (providerId === "fal" ? 5 : 8),
    aspectRatio: options.aspectRatio ?? "16:9",
  };
}

const attachmentSchema = z.object({
  attachmentId: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  sizeBytes: z.number().int().positive(),
});
const submittedSchema = z.object({
  operationId: z.string().min(1),
  usageEventIds: z.array(z.string().min(1)),
});
type VideoCheckpointKind =
  | "video_submission_started"
  | "video_operation_submitted"
  | "video_attachment_started"
  | "video_attachment_saved";

export interface VideoWorkflowPorts {
  readCheckpoint(runId: string, kind: VideoCheckpointKind): Promise<Record<string, unknown> | undefined>;
  checkpoint(runId: string, kind: VideoCheckpointKind, state: Record<string, unknown>): Promise<void>;
  submit(
    input: VideoGenerationRequest,
    signal?: AbortSignal,
  ): Promise<{ handle: VideoOperationHandle; usageEventIds: string[] }>;
  poll(handle: VideoOperationHandle, signal?: AbortSignal): Promise<VideoPollResult>;
  wait(ms: number, signal?: AbortSignal): Promise<void>;
  persist(
    scope: Pick<VideoWorkflowPayload, "workspaceId" | "sessionId" | "providerId">,
    result: Extract<VideoPollResult, { status: "completed" }>["result"],
    signal?: AbortSignal,
  ): Promise<NonNullable<VideoGenerationEvidence["persistedArtifact"]>>;
  now?(): number;
}

export function readVideoWorkflowPayload(run: DurableRunRecord): VideoWorkflowPayload | undefined {
  if (run.workflowKey !== VIDEO_GENERATION_WORKFLOW) return undefined;
  const parsed = workflowPayload.safeParse(run.payload);
  if (!parsed.success) return undefined;
  const provider = getVideoProviderDescriptor(parsed.data.providerId);
  if (
    !provider ||
    (parsed.data.model && parsed.data.model !== provider.model) ||
    (parsed.data.durationSeconds !== undefined && !provider.durations.includes(parsed.data.durationSeconds))
  ) {
    return undefined;
  }
  return parsed.data;
}

export async function readVideoGenerationStatus(
  run: DurableRunRecord,
  scope: Pick<VideoWorkflowPayload, "workspaceId" | "sessionId">,
  ports: Pick<VideoWorkflowPorts, "readCheckpoint">,
): Promise<VideoGenerationResponse> {
  const payload = readVideoWorkflowPayload(run);
  if (!payload || scope.sessionId !== payload.sessionId || scope.workspaceId !== payload.workspaceId) {
    throw new Error("Video generation job is unavailable in this Chat.");
  }
  const evidence: VideoGenerationEvidence = {
    providerId: payload.providerId,
    model: getVideoProviderDescriptor(payload.providerId)!.model,
  };
  const submitted = await ports.readCheckpoint(run.runId, "video_operation_submitted");
  if (submitted) evidence.modelUsageEventIds = submittedSchema.parse(submitted).usageEventIds;
  const attachment = await ports.readCheckpoint(run.runId, "video_attachment_saved");
  if (attachment) {
    evidence.persistedArtifact = attachmentSchema.parse(attachment);
    return { jobId: run.runId, status: "completed", evidence };
  }
  if (run.status === "queued" && !submitted) return { jobId: run.runId, status: "queued", evidence };
  if (run.status === "running" || run.status === "queued" || run.status === "waiting" || run.status === "paused") {
    return { jobId: run.runId, status: "processing", evidence };
  }
  const submissionStarted = !submitted && (await ports.readCheckpoint(run.runId, "video_submission_started"));
  const attachmentStarted = await ports.readCheckpoint(run.runId, "video_attachment_started");
  return { jobId: run.runId, status: submissionStarted || attachmentStarted ? "outcome_unknown" : "failed", evidence };
}

export async function executeVideoGeneration(
  run: DurableRunRecord,
  ports: VideoWorkflowPorts,
  signal?: AbortSignal,
): Promise<VideoGenerationResponse> {
  signal?.throwIfAborted();
  const payload = readVideoWorkflowPayload(run);
  if (!payload) throw new Error("Durable video generation payload is invalid.");

  const { providerId, workspaceId, sessionId, ...options } = payload;
  const evidence: VideoGenerationEvidence = { providerId, model: getVideoProviderDescriptor(providerId)!.model };
  const projectResult = (status: VideoGenerationResponse["status"]): VideoGenerationResponse => ({
    jobId: run.runId,
    status,
    evidence,
  });

  let submitted = await ports.readCheckpoint(run.runId, "video_operation_submitted");
  if (submitted) evidence.modelUsageEventIds = submittedSchema.parse(submitted).usageEventIds;
  const saved = await ports.readCheckpoint(run.runId, "video_attachment_saved");
  if (saved) {
    evidence.persistedArtifact = attachmentSchema.parse(saved);
    return projectResult("completed");
  }
  if (await ports.readCheckpoint(run.runId, "video_attachment_started")) return projectResult("outcome_unknown");
  if (!submitted && (await ports.readCheckpoint(run.runId, "video_submission_started"))) {
    return projectResult("outcome_unknown");
  }

  const now = ports.now ?? Date.now;
  const deadline = Date.parse(run.createdAt) + MAX_LIFETIME_MS;
  if (!Number.isFinite(deadline) || now() >= deadline) return projectResult("failed");
  if (!submitted) {
    signal?.throwIfAborted();
    await ports.checkpoint(run.runId, "video_submission_started", {});
    const submission = await ports.submit({ ...options, providerId }, signal).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return readDailySpendingRefusal(error) ? ("refused" as const) : undefined;
    });
    // The spending limit refuses before anything is sent, so the outcome is known.
    if (submission === "refused") return projectResult("failed");
    if (!submission || submission.handle.providerId !== providerId) return projectResult("outcome_unknown");
    submitted = submittedSchema.parse({
      operationId: submission.handle.operationId,
      usageEventIds: submission.usageEventIds,
    });
    await ports.checkpoint(run.runId, "video_operation_submitted", submitted);
  }

  const { operationId, usageEventIds } = submittedSchema.parse(submitted);
  evidence.modelUsageEventIds = usageEventIds;
  while (now() < deadline) {
    signal?.throwIfAborted();
    const poll = await ports.poll({ providerId, operationId }, signal);
    if (poll.status === "failed") return projectResult("failed");
    if (poll.status === "completed") {
      signal?.throwIfAborted();
      await ports.checkpoint(run.runId, "video_attachment_started", {});
      evidence.persistedArtifact = attachmentSchema.parse(
        await ports.persist({ workspaceId, sessionId, providerId }, poll.result, signal),
      );
      await ports.checkpoint(run.runId, "video_attachment_saved", evidence.persistedArtifact);
      return projectResult("completed");
    }
    await ports.wait(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - now())), signal);
  }
  return projectResult("failed");
}
