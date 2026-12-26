import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalJsonString,
  type ChatTurnFeatureReferences,
  type WorkPassportRecord,
  WORK_PASSPORT_SCHEMA_VERSION,
} from "@goatcitadel/contracts";
import { inspectAdmittedChatWorkPassport } from "./chat-routed-context-inspection.js";

const hash = (value: unknown) => createHash("sha256").update(canonicalJsonString(value)).digest("hex");

const PASSPORT: WorkPassportRecord = {
  passportId: "work-passport-1",
  schemaVersion: WORK_PASSPORT_SCHEMA_VERSION,
  classificationMode: "deterministic_local_v1",
  baseline: { configured: true, primaryDomains: ["engineering"] },
  taskSignals: [{ domain: "legal", strength: "low", reasons: ["legal, regulatory, or contract cues"] }],
  boundary: "cross_domain",
  consequence: "moderate",
  review: { posture: "independent_review", reason: "Outside the baseline.", requirements: ["Have it reviewed."] },
  evidenceRequirements: ["Cite current primary sources for material factual claims."],
  actionPosture: "ready_for_review",
  limitations: ["Local deterministic task signals."],
  operatorCorrectionAllowed: true,
};

function fixture(recorded: Partial<ChatTurnFeatureReferences> | null = { workPassport: PASSPORT }) {
  const request = { content: "Check this contract" };
  const references = recorded
    ? ({ version: "chat.turn.feature-references.v1", ...recorded } as ChatTurnFeatureReferences)
    : undefined;
  const features = references ? { references, referenceSha256: hash(references) } : undefined;
  const admissionMaterialSha256 = hash({ version: 2, request });
  const payload: Record<string, unknown> = {
    version: "chat.turn.execute.v2",
    admissionId: "admission",
    sessionIncarnationId: "incarnation",
    workspaceId: "workspace",
    sessionId: "session",
    turnId: "turn",
    admissionAggregateRevision: 1,
    admissionControllerGeneration: 1,
    admissionMaterialSha256,
    effectiveRequestMaterialSha256: hash({ version: 1, admissionMaterialSha256, request }),
    requestActor: {
      actorKind: "operator",
      actorId: "actor",
      operatorId: "operator",
      authActorId: "auth",
      authActorSource: "token",
    },
    policyRunIdDerivation: { version: 1, kind: "durable_run_id", runId: "run" },
    userMessageId: "user",
    assistantMessageId: "assistant",
    branchKind: "append",
    threadEventType: "chat_thread_turn_appended",
    ...(features ? { featureReferenceSha256: features.referenceSha256 } : {}),
    request,
  };
  const trace: Record<string, unknown> = {
    turnId: "turn",
    sessionId: "session",
    durable: { runId: "run" },
    routing: {},
  };
  const storage = {
    durableRuns: { getRun: vi.fn(async () => ({ runId: "run", workflowKey: "chat.turn.execute", payload })) },
    sessionMutationAdmissions: {
      findDurableRunBinding: vi.fn(async () => ({ durableRunId: "run" })),
      findFeatureReferences: vi.fn(async () => features),
    },
    routedContextSnapshots: { get: vi.fn() },
    chatSessionMeta: {
      get: vi.fn(async (): Promise<{ workspaceId: string } | undefined> => ({ workspaceId: "workspace" })),
    },
    chatTurnTraces: { get: vi.fn(async () => trace) },
  };
  const read = (workspaceId = "workspace") =>
    inspectAdmittedChatWorkPassport(
      {
        storage: storage as never,
        normalizeWorkspaceId: (id) => id ?? "default",
        revalidateChatRoutedContextSnapshot: vi.fn(),
      },
      "session",
      "turn",
      { workspaceId },
    );
  return { storage, payload, trace, features, read };
}

describe("the fields recorded with a reply", () => {
  it("returns what was recorded when the message was sent", async () => {
    const f = fixture();
    await expect(f.read()).resolves.toEqual({
      sessionId: "session",
      turnId: "turn",
      workspaceId: "workspace",
      workPassport: PASSPORT,
    });
    expect(f.storage.routedContextSnapshots.get).not.toHaveBeenCalled();
  });

  it("answers with nothing for a reply that recorded none", async () => {
    await expect(fixture(null).read()).resolves.toMatchObject({ workPassport: null });
    await expect(
      fixture({ modelCouncil: { version: "chat.model-council.admission.v1" } }).read(),
    ).resolves.toMatchObject({ workPassport: null });
  });

  it("answers with nothing for a reply without a run", async () => {
    const f = fixture();
    delete f.trace.durable;
    await expect(f.read()).resolves.toMatchObject({ workPassport: null });
    expect(f.storage.durableRuns.getRun).not.toHaveBeenCalled();
  });

  it("answers with nothing for an older reply that kept its record in a profile", async () => {
    const f = fixture(null);
    f.payload.capabilityProfileId = "profile-1";
    f.payload.capabilityProfileHash = "a".repeat(64);
    await expect(f.read()).resolves.toMatchObject({ workPassport: null });
    expect(f.storage.sessionMutationAdmissions.findFeatureReferences).not.toHaveBeenCalled();
  });

  it.each(["conversation", "workspace", "deleted conversation", "run", "record", "altered record"])(
    "refuses when the %s does not match",
    async (drift) => {
      const f = fixture();
      if (drift === "conversation") f.trace.sessionId = "other";
      if (drift === "deleted conversation") f.storage.chatSessionMeta.get.mockResolvedValue(undefined);
      if (drift === "run")
        f.storage.sessionMutationAdmissions.findDurableRunBinding.mockResolvedValue({ durableRunId: "other" });
      if (drift === "record") f.payload.featureReferenceSha256 = "0".repeat(64);
      if (drift === "altered record")
        f.features!.references = {
          ...f.features!.references,
          workPassport: { ...PASSPORT, boundary: "within_baseline" },
        };
      await expect(f.read(drift === "workspace" ? "other" : "workspace")).rejects.toMatchObject({
        name: "NotFoundError",
      });
    },
  );
});
