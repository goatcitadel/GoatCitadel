import { describe, expect, it, vi } from "vitest";
import type { FeatureFlagsConfig } from "../config.js";
import { GatewayService } from "./gateway-service.js";

// Regression guard for the round-3 CRITICAL: kill switches existed in
// FeatureFlagsConfig but were silently dropped by readFeatureFlags()'s
// explicit key list (and applyStoredFeatureFlags() then erased them from the
// live config at init). This test is compile-time exhaustive: adding a key to
// FeatureFlagsConfig without carrying it here fails to build, and failing to
// carry it in readFeatureFlags()/updateFeatureFlags() fails at runtime.
const ALL_FLAGS_SET: Required<FeatureFlagsConfig> = {
  durableKernelV1Enabled: true,
  replayOverridesV1Enabled: true,
  memoryLifecycleAdminV1Enabled: true,
  memoryLifecycleAutoForgetEnabled: true,
  memoryMaintenanceV1Enabled: true,
  connectorDiagnosticsV1Enabled: true,
  computerUseGuardrailsV1Enabled: true,
  cronReviewQueueV1Enabled: true,
  replayRegressionV1Enabled: true,
  codeModeV1Enabled: true,
  improvementLedgerV1Enabled: true,
  improvementActivationV1Enabled: true,
  coworkRuntimeQualityV1Disabled: true,
  orchestrationFinalStreamingV1Disabled: true,
  autonomyV1Disabled: true,
  chatThinkingStreamV1Enabled: true,
  chatFinishedWorkCheckV1Enabled: true,
  chatContextBudgetVisibilityV1Enabled: true,
  chatAsyncClarificationV1Enabled: true,
  unifiedComposerPaletteV1Enabled: true,
  attachedContextToolsV1Enabled: true,
  chatSessionStatusV1Enabled: true,
  conversationForksV1Enabled: true,
  notificationRoutingV1Enabled: true,
  chatTimersV1Enabled: true,
  voiceTalkLoopV1Enabled: true,
  channelVoiceInboundV1Enabled: true,
  plannerFastPathV1Disabled: true,
  parallelToolExecutionV1Disabled: true,
  streamIdleWatchdogV1Disabled: true,
  plannerFanoutV1Disabled: true,
  subagentFanoutV1Disabled: true,
  channelVoiceReplyV1Enabled: true,
  memoryConsolidationV1Enabled: true,
  cronEvidenceV1Enabled: true,
  utilityModelRoutingV1Enabled: true,
  chatTurnInterruptionRecoveryV1Disabled: true,
  externalSideEffectReplayJobsV1Disabled: true,
};

function createFlagHarness(input: { configFeatures: FeatureFlagsConfig; stored?: Partial<FeatureFlagsConfig> }) {
  const settings = new Map<string, { value: unknown }>();
  if (input.stored) {
    settings.set("feature_flags_v1", { value: input.stored });
  }
  return {
    storage: {
      systemSettings: {
        get: (key: string) => settings.get(key),
        set: (key: string, value: unknown) => {
          settings.set(key, { value });
        },
      },
    },
    config: { assistant: { features: input.configFeatures } },
    // updateFeatureFlags reads the current set through this.readFeatureFlags.
    readFeatureFlags: GatewayService.prototype.readFeatureFlags,
    settings,
  };
}

describe("GatewayService feature-flag round-trip", () => {
  it("enables async clarification by default and preserves explicit false", async () => {
    const harness = createFlagHarness({
      configFeatures: { ...ALL_FLAGS_SET, chatAsyncClarificationV1Enabled: undefined },
    });
    const read = async () =>
      (await GatewayService.prototype.readFeatureFlags.call(harness as never)).chatAsyncClarificationV1Enabled;
    expect(await read()).toBe(true);
    await GatewayService.prototype.updateFeatureFlags.call(harness as never, {
      chatAsyncClarificationV1Enabled: false,
    });
    await GatewayService.prototype.updateFeatureFlags.call(harness as never, { chatThinkingStreamV1Enabled: false });
    expect(await read()).toBe(false);
    await GatewayService.prototype.updateFeatureFlags.call(harness as never, { chatAsyncClarificationV1Enabled: true });
    expect(await read()).toBe(true);
  });
  it("enables context budget visibility by default and preserves explicit opt-outs across unrelated patches", async () => {
    const harness = createFlagHarness({
      configFeatures: { ...ALL_FLAGS_SET, chatContextBudgetVisibilityV1Enabled: undefined },
    });
    const readFlag = async () =>
      (await GatewayService.prototype.readFeatureFlags.call(harness as never)).chatContextBudgetVisibilityV1Enabled;
    expect(await readFlag()).toBe(true);
    await GatewayService.prototype.updateFeatureFlags.call(harness as never, {
      chatContextBudgetVisibilityV1Enabled: false,
    });
    await GatewayService.prototype.updateFeatureFlags.call(harness as never, { chatThinkingStreamV1Enabled: false });
    expect(await readFlag()).toBe(false);
    await GatewayService.prototype.updateFeatureFlags.call(harness as never, {
      chatContextBudgetVisibilityV1Enabled: true,
    });
    expect(await readFlag()).toBe(true);
  });

  it("carries every FeatureFlagsConfig key through readFeatureFlags", async () => {
    const harness = createFlagHarness({ configFeatures: { ...ALL_FLAGS_SET } });
    const flags = await GatewayService.prototype.readFeatureFlags.call(harness as never);
    for (const key of Object.keys(ALL_FLAGS_SET) as Array<keyof FeatureFlagsConfig>) {
      expect(flags[key], `readFeatureFlags dropped ${key}`).toBe(true);
    }
  });

  it("prefers stored values for the round-3 kill switches", async () => {
    const harness = createFlagHarness({
      configFeatures: {
        ...ALL_FLAGS_SET,
        plannerFastPathV1Disabled: false,
        parallelToolExecutionV1Disabled: false,
        streamIdleWatchdogV1Disabled: false,
        plannerFanoutV1Disabled: false,
        subagentFanoutV1Disabled: false,
      },
      stored: {
        plannerFastPathV1Disabled: true,
        parallelToolExecutionV1Disabled: true,
        streamIdleWatchdogV1Disabled: true,
        plannerFanoutV1Disabled: true,
        subagentFanoutV1Disabled: true,
      },
    });
    const flags = await GatewayService.prototype.readFeatureFlags.call(harness as never);
    expect(flags.plannerFastPathV1Disabled).toBe(true);
    expect(flags.parallelToolExecutionV1Disabled).toBe(true);
    expect(flags.streamIdleWatchdogV1Disabled).toBe(true);
    expect(flags.plannerFanoutV1Disabled).toBe(true);
    expect(flags.subagentFanoutV1Disabled).toBe(true);
  });

  it("persists the round-3 kill switches through updateFeatureFlags without wiping them", async () => {
    const harness = createFlagHarness({ configFeatures: { ...ALL_FLAGS_SET, autonomyV1Disabled: false } });
    const next = await GatewayService.prototype.updateFeatureFlags.call(harness as never, {
      streamIdleWatchdogV1Disabled: true,
    });
    expect(next.streamIdleWatchdogV1Disabled).toBe(true);
    // A later unrelated update must not wipe the previously-stored value.
    const after = await GatewayService.prototype.updateFeatureFlags.call(harness as never, {
      autonomyV1Disabled: true,
    });
    expect(after.streamIdleWatchdogV1Disabled).toBe(true);
    expect(after.plannerFastPathV1Disabled).toBe(true);
  });

  it("drops the retired signalInboundV1Enabled flag from stored settings and patches", async () => {
    const harness = createFlagHarness({
      configFeatures: ALL_FLAGS_SET,
      stored: { signalInboundV1Enabled: true } as Partial<FeatureFlagsConfig>,
    });
    const read = await GatewayService.prototype.readFeatureFlags.call(harness as never);
    expect(read).not.toHaveProperty("signalInboundV1Enabled");

    const next = await GatewayService.prototype.updateFeatureFlags.call(
      harness as never,
      {
        signalInboundV1Enabled: true,
      } as never,
    );
    expect(next).not.toHaveProperty("signalInboundV1Enabled");
  });

  it("memoizes resolved flags within the TTL: one settings read across many reads (Finding 6)", async () => {
    const get = vi.fn(() => ({ value: {} as Partial<FeatureFlagsConfig> }));
    const harness = {
      storage: { systemSettings: { get } },
      config: { assistant: { features: {} as FeatureFlagsConfig } },
      featureFlagsCache: undefined,
      featureFlagsCacheAtMs: 0,
    };
    for (let i = 0; i < 10; i += 1) {
      await GatewayService.prototype.readFeatureFlags.call(harness as never);
    }
    expect(get).toHaveBeenCalledTimes(1);
  });
});
