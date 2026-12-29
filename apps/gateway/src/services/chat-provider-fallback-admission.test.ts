import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalJsonString,
  type ChatCompletionRequest,
  type ChatProviderFallbackPreference,
  type ChatTurnFeatureReferences,
} from "@goatcitadel/contracts";
import {
  authorizeAdmittedChatProviderFallback,
  fingerprintChatProviderFallbackRoute,
  type ChatProviderFallbackAdmissionHost,
} from "./chat-provider-fallback-admission.js";
import {
  attachChatProviderFallbackAuthorization,
  prepareChatProviderFallbackDispatch,
} from "./chat-provider-fallback-authority.js";
import type { ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import type { LlmDispatchGuardInput } from "./llm-dispatch-guard.js";

const hash = (value: unknown) => createHash("sha256").update(canonicalJsonString(value)).digest("hex");
function fixture(withChain = false) {
  const primary = { providerId: "local", model: "local-model" };
  const fallback = { providerId: "hosted", model: "hosted-model", allowLocalToCloud: true };
  const localBackup = { ...primary, model: "local-backup", allowLocalToCloud: false };
  const denied = { ...fallback, model: "other-hosted", allowLocalToCloud: false };
  const configured = [fallback, denied, localBackup];
  const eligible = [fallback, localBackup];
  const providers = [
    { ...primary, baseUrl: "http://localhost:8080/v1", hasApiKey: false },
    { ...fallback, baseUrl: "https://api.example.test/v1", hasApiKey: true },
  ];
  const llm = {
    getProviderRouteConfigFingerprint: vi.fn((provider: string, model: string) => `${provider}:${model}:config1`),
    getRuntimeConfig: vi.fn(() => ({ providers })),
    getModelContextWindow: vi.fn(() => 8192),
    getCachedModelAvailability: vi.fn(() => "available"),
    resolveExecutionApiStyle: vi.fn(() => "chat_completions"),
  };
  const references: ChatTurnFeatureReferences = {
    version: "chat.turn.feature-references.v1",
    providerRoute: withChain
      ? {
          primary,
          fallbacks: eligible,
          fallbackPreferenceSha256: hash(configured),
          fingerprint: fingerprintChatProviderFallbackRoute(llm as never, primary, eligible, hash(configured))!,
        }
      : { primary, fallback, fingerprint: fingerprintChatProviderFallbackRoute(llm as never, primary, fallback)! },
  };
  const featureAdmission = { references, referenceSha256: hash(references) };
  const request = { content: "Hello" };
  const admissionMaterialSha256 = hash({ version: 2, request });
  const payload = {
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
    featureReferenceSha256: featureAdmission.referenceSha256,
    request,
  };
  const run = { workflowKey: "chat.turn.execute", status: "running", payload };
  const admission = { operation: "chat_turn", status: "committed", actorKind: "operator", actorId: "actor" };
  const storage = {
    durableRuns: { getRun: vi.fn(async () => run) },
    sessionMutationAdmissions: {
      findDurableRunBinding: vi.fn(async () => ({ durableRunId: "run" })),
      get: vi.fn(async () => admission),
      findFeatureReferences: vi.fn(async () => featureAdmission),
    },
    chatSessionPrefs: {
      get: vi.fn(
        async (): Promise<{
          providerFallback: ChatProviderFallbackPreference;
          providerFallbacks?: ChatProviderFallbackPreference[];
        }> => ({ providerFallback: fallback, ...(withChain ? { providerFallbacks: configured } : {}) }),
      ),
    },
    chatToolRuns: { hasByTurn: vi.fn(async () => false) },
  };
  const isFeatureEnabled = vi.fn(async () => true);
  const host = { storage, llmService: llm, isFeatureEnabled } as unknown as ChatProviderFallbackAdmissionHost;
  const fence = vi.fn(async <T>(operation: () => Promise<T>) => operation());
  const input = {
    ...primary,
    policyRunId: "run",
    sessionId: "session",
    turnId: "turn",
    workspaceId: "workspace",
    operatorId: "operator",
    authActorId: "auth",
    authActorSource: "token",
    canonicalWriteFence: fence,
    featureAdmission,
  } as unknown as ChatTurnAgentRunnerInput;
  const completion: ChatCompletionRequest = {
    ...primary,
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 1024,
    timeoutMs: 30000,
    memory: { sessionId: "session", turnId: "turn", runId: "run" },
  };
  const dispatch = {
    attribution: { sessionId: "session", turnId: "turn", durableRunId: "run" },
    route: { providerId: "hosted", modelId: "hosted-model", apiStyle: "chat_completions" },
    effectiveOutputTokenCap: 1024,
  } as LlmDispatchGuardInput;
  return {
    host,
    input,
    completion,
    storage,
    llm,
    payload,
    run,
    admission,
    featureAdmission,
    providers,
    dispatch,
    fence,
    isFeatureEnabled,
    configured,
    localBackup,
  };
}

async function prepare(f: ReturnType<typeof fixture>) {
  const handle = await authorizeAdmittedChatProviderFallback(f.host, f.input, f.completion);
  expect(handle).toBeDefined();
  const bound = attachChatProviderFallbackAuthorization(f.completion, handle!);
  return prepareChatProviderFallbackDispatch(
    bound,
    { ...bound, providerId: "hosted", model: "hosted-model" },
    f.providers,
  );
}

describe("admitted Chat provider fallback", () => {
  it("requires persisted matching evidence at issuance, revalidation and transport dispatch", async () => {
    const f = fixture();
    const guard = await prepare(f);
    expect(f.storage.sessionMutationAdmissions.findFeatureReferences).toHaveBeenCalledTimes(2);
    await guard!(f.dispatch);
    expect(f.storage.sessionMutationAdmissions.findFeatureReferences).toHaveBeenCalledTimes(3);
    expect(f.fence).toHaveBeenCalledTimes(3);
  });

  it("binds the full configured chain and revalidates each ordinal before dispatch", async () => {
    const f = fixture(true);
    const handle = await authorizeAdmittedChatProviderFallback(f.host, f.input, f.completion);
    const bound = attachChatProviderFallbackAuthorization(f.completion, handle!);
    const firstRequest = { ...bound, providerId: "hosted", model: "hosted-model" };
    const first = await prepareChatProviderFallbackDispatch(bound, firstRequest, f.providers);
    await first!(f.dispatch);
    await expect(prepareChatProviderFallbackDispatch(bound, firstRequest, f.providers)).rejects.toThrow(/consumed/);

    const deniedRequest = { ...bound, providerId: "hosted", model: "other-hosted" };
    await expect(prepareChatProviderFallbackDispatch(bound, deniedRequest, f.providers)).rejects.toThrow(
      /admitted route/,
    );
    const secondRequest = { ...bound, providerId: f.localBackup.providerId, model: f.localBackup.model };
    const second = await prepareChatProviderFallbackDispatch(bound, secondRequest, f.providers);
    f.storage.chatSessionPrefs.get.mockResolvedValue({
      providerFallback: f.configured[0]!,
      providerFallbacks: [f.configured[0]!, f.configured[2]!, f.configured[1]!],
    });
    await expect(
      second!({
        ...f.dispatch,
        route: { ...f.dispatch.route, providerId: f.localBackup.providerId, modelId: f.localBackup.model },
      }),
    ).rejects.toThrow(/preference changed/);
  });

  it.each(["preparation", "dispatch"])(
    "skips an undersized target at %s and admits the next ordinal",
    async (stage) => {
      const f = fixture(true);
      const handle = await authorizeAdmittedChatProviderFallback(f.host, f.input, f.completion);
      const bound = attachChatProviderFallbackAuthorization(f.completion, handle!);
      const first = { ...bound, providerId: "hosted", model: "hosted-model" };
      const expected = {
        name: "ChatProviderFallbackTargetSkip",
        message: "The admitted request does not fit the fallback model context budget.",
      };
      if (stage === "preparation") {
        f.llm.getModelContextWindow.mockReturnValueOnce(100);
        await expect(prepareChatProviderFallbackDispatch(bound, first, f.providers)).rejects.toMatchObject(expected);
      } else {
        const guard = await prepareChatProviderFallbackDispatch(bound, first, f.providers);
        f.llm.getModelContextWindow.mockReturnValueOnce(100);
        await expect(guard!(f.dispatch)).rejects.toMatchObject(expected);
      }
      await expect(prepareChatProviderFallbackDispatch(bound, first, f.providers)).rejects.toThrow(/consumed/);
      const next = await prepareChatProviderFallbackDispatch(
        bound,
        { ...bound, providerId: f.localBackup.providerId, model: f.localBackup.model },
        f.providers,
      );
      await expect(
        next!({
          ...f.dispatch,
          route: { ...f.dispatch.route, providerId: f.localBackup.providerId, modelId: f.localBackup.model },
        }),
      ).resolves.toBeUndefined();
    },
  );

  it("refuses the next backup after a tool has run", async () => {
    const f = fixture(true);
    const handle = await authorizeAdmittedChatProviderFallback(f.host, f.input, f.completion);
    const bound = attachChatProviderFallbackAuthorization(f.completion, handle!);
    const first = await prepareChatProviderFallbackDispatch(
      bound,
      { ...bound, providerId: "hosted", model: "hosted-model" },
      f.providers,
    );
    await first!(f.dispatch);
    f.storage.chatToolRuns.hasByTurn.mockResolvedValue(true);
    await expect(
      prepareChatProviderFallbackDispatch(
        bound,
        { ...bound, providerId: f.localBackup.providerId, model: f.localBackup.model },
        f.providers,
      ),
    ).rejects.toThrow(/tool execution/);
  });

  it("keeps disabled, historical and unbound paths off", async () => {
    const f = fixture();
    f.isFeatureEnabled.mockResolvedValue(false);
    expect(await authorizeAdmittedChatProviderFallback(f.host, f.input, f.completion)).toBeUndefined();
    f.isFeatureEnabled.mockResolvedValue(true);
    expect(
      await authorizeAdmittedChatProviderFallback(f.host, { ...f.input, featureAdmission: undefined }, f.completion),
    ).toBeUndefined();
    expect(
      await authorizeAdmittedChatProviderFallback(f.host, { ...f.input, capabilityProfile: {} as never }, f.completion),
    ).toBeUndefined();
    expect(f.storage.durableRuns.getRun).not.toHaveBeenCalled();
  });

  it.each(["hash", "run", "binding", "actor", "cancelled", "receipt"])("rejects %s authority drift", async (drift) => {
    const f = fixture();
    if (drift === "hash") f.payload.featureReferenceSha256 = "0".repeat(64);
    if (drift === "run") f.run.status = "completed";
    if (drift === "binding")
      f.storage.sessionMutationAdmissions.findDurableRunBinding.mockResolvedValue({ durableRunId: "other" });
    if (drift === "actor") f.payload.requestActor.operatorId = "other";
    if (drift === "cancelled") f.admission.status = "cancelled";
    if (drift === "receipt")
      f.storage.sessionMutationAdmissions.findFeatureReferences.mockResolvedValue({
        ...f.featureAdmission,
        referenceSha256: "0".repeat(64),
      });
    await expect(authorizeAdmittedChatProviderFallback(f.host, f.input, f.completion)).rejects.toThrow();
  });

  it.each(["consent", "configuration", "tool", "context", "unavailable"])(
    "rejects %s drift before transport",
    async (drift) => {
      const f = fixture();
      const guard = await prepare(f);
      if (drift === "consent")
        f.storage.chatSessionPrefs.get.mockResolvedValue({
          providerFallback: {
            providerId: "hosted",
            model: "hosted-model",
            allowLocalToCloud: false,
          },
        });
      if (drift === "configuration") f.llm.getProviderRouteConfigFingerprint.mockReturnValue("changed");
      if (drift === "tool") f.storage.chatToolRuns.hasByTurn.mockResolvedValue(true);
      if (drift === "context") f.llm.getModelContextWindow.mockReturnValue(100);
      if (drift === "unavailable") f.llm.getCachedModelAvailability.mockReturnValue("unavailable");
      await expect(guard!(f.dispatch)).rejects.toMatchObject({
        name:
          drift === "context" || drift === "unavailable"
            ? "ChatProviderFallbackTargetSkip"
            : "LlmDispatchGuardRejectedError",
      });
    },
  );

  it("rejects invalid output budgets before issuing authority", async () => {
    const f = fixture();
    f.completion.max_tokens = Number.NaN;
    await expect(authorizeAdmittedChatProviderFallback(f.host, f.input, f.completion)).rejects.toThrow();
  });

  it("allows the healthy primary to proceed when its backup cannot fit the request", async () => {
    const f = fixture();
    f.llm.getModelContextWindow.mockReturnValue(100);
    const handle = await authorizeAdmittedChatProviderFallback(f.host, f.input, f.completion);
    expect(handle).toBeDefined();
    const bound = attachChatProviderFallbackAuthorization(f.completion, handle!);
    await expect(
      prepareChatProviderFallbackDispatch(
        bound,
        { ...bound, providerId: "hosted", model: "hosted-model" },
        f.providers,
      ),
    ).rejects.toThrow(/context budget/);
  });

  it("sizes the backup request without the deferred tools it will never receive", async () => {
    const f = fixture();
    const deferredTool = (index: number) => ({
      type: "function",
      function: { name: `deferred_${index}`, description: "x".repeat(2000), parameters: { type: "object" } },
      defer_loading: true,
    });
    f.completion.tools = [
      { type: "function", function: { name: "capabilities_search", parameters: { type: "object" } } },
      ...Array.from({ length: 30 }, (_, index) => deferredTool(index)),
    ] as ChatCompletionRequest["tools"];
    const guard = await prepare(f);
    await expect(guard!(f.dispatch)).resolves.toBeUndefined();
  });

  it("admits an Anthropic fallback's answer cap plus its thinking budget, and no more", async () => {
    const admit = async (effectiveOutputTokenCap: number) => {
      const f = fixture();
      f.llm.resolveExecutionApiStyle.mockReturnValue("anthropic-messages");
      f.completion.max_tokens = 300;
      f.completion.reasoning = { effort: "low" };
      const guard = await prepare(f);
      return guard!({
        ...f.dispatch,
        route: { ...f.dispatch.route, apiStyle: "anthropic-messages" },
        effectiveOutputTokenCap,
      });
    };
    await expect(admit(1_324)).resolves.toBeUndefined();
    await expect(admit(1_325)).rejects.toThrow(/output budget/);
  });

  it("admits a backup for a reply without a size limit, and still needs room for an answer", async () => {
    for (const effectiveOutputTokenCap of [undefined, 64_000]) {
      const f = fixture();
      delete f.completion.max_tokens;
      const guard = await prepare(f);
      await expect(guard!({ ...f.dispatch, effectiveOutputTokenCap })).resolves.toBeUndefined();
    }
    const full = fixture();
    delete full.completion.max_tokens;
    full.llm.getModelContextWindow.mockReturnValue(4_200);
    await expect(prepare(full)).rejects.toThrow(/context budget/);
  });

  it("preserves the original deadline and caps the actual transport output budget", async () => {
    const f = fixture();
    f.completion.timeoutMs = Number.NaN;
    await expect(authorizeAdmittedChatProviderFallback(f.host, f.input, f.completion)).rejects.toThrow(
      /bounded completion deadline/,
    );
    const g = fixture();
    const guard = await prepare(g);
    await expect(guard!({ ...g.dispatch, effectiveOutputTokenCap: 4096 })).rejects.toThrow(/output budget/);
    const h = fixture();
    const expired = await prepare(h);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30001);
    try {
      await expect(expired!(h.dispatch)).rejects.toThrow(/original completion deadline/);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects loss of the canonical write lease and wrong transport attribution", async () => {
    const f = fixture();
    const guard = await prepare(f);
    f.fence.mockRejectedValueOnce(new Error("lease lost"));
    await expect(guard!(f.dispatch)).rejects.toThrow(/lease lost/);
    const g = fixture();
    const other = await prepare(g);
    await expect(
      other!({ ...g.dispatch, attribution: { ...g.dispatch.attribution, turnId: "other" } }),
    ).rejects.toThrow(/network dispatch/);
  });

  it("refuses fingerprint issuance when exact provider configuration is unknown", () => {
    const f = fixture();
    f.llm.getProviderRouteConfigFingerprint.mockReturnValue(undefined as never);
    expect(fingerprintChatProviderFallbackRoute(f.llm as never, { providerId: "local", model: "m" })).toBeUndefined();
  });
});
