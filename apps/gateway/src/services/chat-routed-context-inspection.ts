import { createHash } from "node:crypto";
import {
  canonicalJsonString,
  CHAT_ROUTED_CONTEXT_ADMISSION_SNAPSHOT_VERSION,
  NotFoundError,
  readDurableChatTurnExecutionPayloadAuthority,
  type ChatRoutedContextInspectionEnvelope,
  type ChatRoutedContextSnapshotRecord,
  type ChatTurnWorkPassportResponse,
} from "@goatcitadel/contracts";
import { projectChatRoutedContextInspection, type AsyncStorage } from "@goatcitadel/storage";
import { projectPublicSecretValue } from "./public-secret-projection.js";

export interface ChatRoutedContextInspectionHost {
  storage: Pick<
    AsyncStorage,
    "chatTurnTraces" | "chatSessionMeta" | "durableRuns" | "sessionMutationAdmissions" | "routedContextSnapshots"
  >;
  normalizeWorkspaceId(value?: string): string;
  revalidateChatRoutedContextSnapshot(snapshot: ChatRoutedContextSnapshotRecord): Promise<void>;
}

/** One reply's saved trace, once its conversation and workspace are the ones asked for. */
async function readScopedTurn(
  host: ChatRoutedContextInspectionHost,
  sessionId: string,
  turnId: string,
  requestedWorkspaceId: string | undefined,
  notFound: () => NotFoundError,
) {
  const trace = await host.storage.chatTurnTraces.get(turnId);
  if (trace.sessionId !== sessionId || trace.turnId !== turnId) throw notFound();
  const session = await host.storage.chatSessionMeta.get(sessionId);
  if (!session) throw notFound();
  const workspaceId = host.normalizeWorkspaceId(session.workspaceId);
  if (requestedWorkspaceId && host.normalizeWorkspaceId(requestedWorkspaceId) !== workspaceId) throw notFound();
  return { trace, workspaceId };
}

async function readRunAuthority(host: ChatRoutedContextInspectionHost, runId: string) {
  const run = await host.storage.durableRuns.getRun(runId);
  return readDurableChatTurnExecutionPayloadAuthority({
    workflowKey: run.workflowKey,
    durableRunId: runId,
    payload: run.payload,
  });
}

type RunAuthority = NonNullable<Awaited<ReturnType<typeof readRunAuthority>>>;

/** What was recorded when the message was accepted. Refused when the record no longer matches the reply's run. */
async function readAdmittedFeatures(
  host: ChatRoutedContextInspectionHost,
  admitted: RunAuthority,
  scope: { sessionId: string; turnId: string; workspaceId: string; runId: string },
  notFound: () => NotFoundError,
) {
  const { sessionId, turnId, workspaceId, runId } = scope;
  if (admitted.sessionId !== sessionId || admitted.turnId !== turnId || admitted.workspaceId !== workspaceId)
    throw notFound();
  const identity = {
    admissionId: admitted.admissionId,
    sessionIncarnationId: admitted.sessionIncarnationId,
    workspaceId,
    sessionId,
    turnId,
    aggregateRevision: admitted.admissionAggregateRevision,
    controllerGeneration: admitted.admissionControllerGeneration,
    materialSha256: admitted.admissionMaterialSha256,
  };
  const [features, binding] = await Promise.all([
    host.storage.sessionMutationAdmissions.findFeatureReferences(identity),
    host.storage.sessionMutationAdmissions.findDurableRunBinding(identity),
  ]);
  if (
    binding?.durableRunId !== runId ||
    features?.referenceSha256 !== admitted.featureReferenceSha256 ||
    (features &&
      createHash("sha256").update(canonicalJsonString(features.references)).digest("hex") !== features.referenceSha256)
  )
    throw notFound();
  return { identity, references: features?.references };
}

/** Read evidence through its original durable admission. A completed run remains
 * inspectable; this read grants no execution authority and never returns bytes. */
export async function inspectAdmittedChatRoutedContext(
  host: ChatRoutedContextInspectionHost,
  sessionId: string,
  turnId: string,
  options: { workspaceId?: string; operatorId?: string } = {},
): Promise<ChatRoutedContextInspectionEnvelope> {
  const notFound = () => new NotFoundError({ entity: "Chat routed context snapshot", id: turnId });
  const { trace, workspaceId } = await readScopedTurn(host, sessionId, turnId, options.workspaceId, notFound);
  const runId = trace.durable?.runId;
  const expected = trace.routing.routedContext;
  if (!runId || !expected) throw notFound();
  const admitted = await readRunAuthority(host, runId);
  const actorId = options.operatorId?.trim();
  if (
    !admitted ||
    admitted.capabilityProfileId ||
    admitted.requestActor.actorKind !== "operator" ||
    !actorId ||
    ![admitted.requestActor.operatorId, admitted.requestActor.authActorId].includes(actorId)
  )
    throw notFound();
  const scope = { sessionId, turnId, workspaceId, runId };
  const { identity, references } = await readAdmittedFeatures(host, admitted, scope, notFound);
  const context = references?.explicitContext;
  if (
    !context ||
    context.snapshotId !== admitted.routedContextSnapshotId ||
    context.snapshotHash !== admitted.routedContextSnapshotHash ||
    context.snapshotId !== expected.snapshotId ||
    context.snapshotHash !== expected.snapshotHash
  )
    throw notFound();
  // Scope and actor are checked before loading immutable source metadata/bytes.
  const snapshot = await host.storage.routedContextSnapshots.get(context.snapshotId);
  const receipt = snapshot.admissionBinding;
  if (
    snapshot.schemaVersion !== CHAT_ROUTED_CONTEXT_ADMISSION_SNAPSHOT_VERSION ||
    !receipt ||
    snapshot.turnId !== turnId ||
    snapshot.sessionId !== sessionId ||
    snapshot.workspaceId !== workspaceId ||
    snapshot.snapshotHash !== expected.snapshotHash ||
    snapshot.contentHash !== expected.contentHash ||
    snapshot.sourceRequestHash !== expected.sourceRequestHash ||
    receipt.admissionId !== identity.admissionId ||
    receipt.sessionIncarnationId !== identity.sessionIncarnationId ||
    receipt.materialSha256 !== identity.materialSha256 ||
    receipt.aggregateRevision !== identity.aggregateRevision ||
    receipt.controllerGeneration !== identity.controllerGeneration
  )
    throw notFound();
  await host.revalidateChatRoutedContextSnapshot(snapshot);
  return {
    state: "admission_bound",
    sessionId,
    turnId,
    workspaceId,
    routedContext: projectPublicSecretValue(projectChatRoutedContextInspection(snapshot)),
  };
}

/**
 * The work passport recorded with one reply, or null when it has none. It holds the workspace's own field list and
 * matched field names, never message text, so any operator who can open the conversation may read it.
 */
export async function inspectAdmittedChatWorkPassport(
  host: ChatRoutedContextInspectionHost,
  sessionId: string,
  turnId: string,
  options: { workspaceId?: string } = {},
): Promise<ChatTurnWorkPassportResponse> {
  const notFound = () => new NotFoundError({ entity: "Chat work passport", id: turnId });
  const { trace, workspaceId } = await readScopedTurn(host, sessionId, turnId, options.workspaceId, notFound);
  const answer = { sessionId, turnId, workspaceId };
  const runId = trace.durable?.runId;
  if (!runId) return { ...answer, workPassport: null };
  const admitted = await readRunAuthority(host, runId);
  // Replies from before the profile-free transition kept theirs in the capability profile, which has its own reader.
  if (!admitted || admitted.capabilityProfileId) return { ...answer, workPassport: null };
  const { references } = await readAdmittedFeatures(host, admitted, { ...answer, runId }, notFound);
  return { ...answer, workPassport: references?.workPassport ?? null };
}
