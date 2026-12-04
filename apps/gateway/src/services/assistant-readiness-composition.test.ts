import { afterEach, expect, it, vi } from "vitest";
import { createAssistantReadinessForGateway } from "./assistant-readiness-composition.js";

const REMOTE = {
  provider: "remote" as const,
  url: "https://api.example.com/v1/embeddings",
  dimensions: 8,
  remoteOptIn: true,
};

afterEach(() => {
  vi.unstubAllEnvs();
});

function gatewayFixture(wardsByCitadel: Record<string, { effect: string; actionPattern: string }[]>) {
  for (const key of [
    "GOATCITADEL_EMBEDDINGS_PROVIDER",
    "GOATCITADEL_EMBEDDINGS_URL",
    "GOATCITADEL_EMBEDDINGS_MODEL",
    "GOATCITADEL_EMBEDDINGS_DIMENSIONS",
  ]) {
    vi.stubEnv(key, "");
  }
  const citadelByWorkspace: Record<string, string> = { private: "citadel-private", public: "citadel-public" };
  const workspaceBySession: Record<string, string> = { "session-private": "private", "session-public": "public" };
  const gateway = {
    config: {
      assistant: { memory: { enabled: true, embeddings: REMOTE } },
      toolPolicy: { sandbox: { networkAllowlist: ["api.example.com"] } },
    },
    storage: {
      chatSessionMeta: {
        get: async (sessionId: string) => ({
          sessionId,
          workspaceId: workspaceBySession[sessionId],
          lifecycleIntentId: "incarnation-1",
          lifecycleStatus: "active",
          origin: "operator",
        }),
      },
      sessions: { getBySessionId: async (sessionId: string) => ({ sessionId, kind: "dm" }) },
      chatSessionPrefs: { get: async () => undefined },
      workspaces: { find: (workspaceId: string) => ({ citadelId: citadelByWorkspace[workspaceId] }) },
      citadels: {
        listWards: async (citadelId: string) =>
          (wardsByCitadel[citadelId] ?? []).map((ward) => ({ name: "ward", ...ward })),
      },
    },
    readFeatureFlags: async () => ({ memoryCorpusRecallV1Enabled: true }),
    readSettingsRevision: () => 1,
    chatAssistant: {
      setupPlans: {},
      readLearningReadiness: async () => ({
        source: { state: "ready" },
        provider: { state: "ready" },
        budget: { state: "ready" },
        memory: { state: "ready" },
        skill: { state: "disabled" },
        maintenance: { state: "disabled" },
        canExtractMemory: true,
        canDraftSkill: false,
        canEvaluateMaintenance: false,
      }),
    },
  };
  return createAssistantReadinessForGateway(gateway as never);
}

it("reports word match only for a session whose Citadel has a route_local ward", async () => {
  const service = gatewayFixture({ "citadel-private": [{ effect: "route_local", actionPattern: "model.chat.*" }] });
  const privateReadiness = await service.getAssistantReadiness("session-private");
  expect(privateReadiness.indexedRecall.matchMode).toBe("word_match_only");
  const publicReadiness = await service.getAssistantReadiness("session-public");
  expect(publicReadiness.indexedRecall.matchMode).toBe("meaning");
});
