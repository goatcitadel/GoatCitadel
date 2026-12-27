import { describe, expect, it } from "vitest";
import type { FeatureFlagsConfig } from "../config.js";
import { CHANGE_PLAN_RUNTIME_FEATURE_FLAGS, firstRunFeatureChoices } from "@goatcitadel/contracts";
import { updateSettingsSchema } from "./dashboard.js";
import { settingsChangePlanRequest } from "./dashboard-settings-change-plan.js";

// Finding-adjacent regression guard (Phase 3.2): feature flags live in
// FeatureFlagsConfig but must ALSO be accepted by the settings PATCH schema —
// a separate plumbing site. Zod strips unknown keys, so a flag missing here is
// silently dropped from PATCH /api/v1/system/settings (only togglable via env +
// restart). The 5 round-3 kill switches (plannerFastPath / parallelToolExecution
// / streamIdleWatchdog / plannerFanout / subagentFanout) were exactly this gap.
//
// This object is COMPILE-TIME exhaustive: adding a key to FeatureFlagsConfig
// without listing it here fails to build, forcing whoever adds a flag to
// consciously decide whether it is PATCH-toggleable.
const EXPECTED_PATCH_TOGGLEABLE: Record<keyof FeatureFlagsConfig, true> = {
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
  typedRunVariablesV1Enabled: true,
  channelVoiceInboundV1Enabled: true,
  channelVoiceReplyV1Enabled: true,
  plannerFastPathV1Disabled: true,
  parallelToolExecutionV1Disabled: true,
  streamIdleWatchdogV1Disabled: true,
  plannerFanoutV1Disabled: true,
  subagentFanoutV1Disabled: true,
  memoryConsolidationV1Enabled: true,
  memoryCorpusRecallV1Enabled: true,
  backgroundSkillDraftsV1Enabled: true,
  learnedSkillsAutoActivateV1Enabled: true,
  learnedMemoryAutoSaveV1Enabled: true,
  cronEvidenceV1Enabled: true,
  utilityModelRoutingV1Enabled: true,
  chatTurnInterruptionRecoveryV1Disabled: true,
  externalSideEffectReplayJobsV1Disabled: true,
};

describe("settings PATCH schema feature-flag coverage (Phase 3.2)", () => {
  const featuresShape = updateSettingsSchema.shape.features.unwrap().shape;

  it.each([true, false])("retains the desktop errand setting when saved as %s", (enabled) => {
    expect(
      updateSettingsSchema.parse({ expectedRevision: 3, features: { desktopErrandsV1Enabled: enabled } }).features,
    ).toEqual({ desktopErrandsV1Enabled: enabled });
  });

  it.each([true, false])("retains inbound triggers when saved as %s", (enabled) => {
    expect(
      updateSettingsSchema.parse({ expectedRevision: 3, features: { inboundTriggersV1Enabled: enabled } }).features,
    ).toEqual({ inboundTriggersV1Enabled: enabled });
  });

  it("retains the independent default-off restoration switches through settings PATCH", () => {
    const features = {
      chatSkillInstructionsV1Enabled: true,
      boundedToolExposureV1Enabled: true,
      chatProviderFallbackV1Enabled: true,
      chatExplicitContextV1Enabled: true,
      chatDelegationControlsV1Enabled: true,
      chatAutomaticFanoutV1Enabled: true,
      scheduledChatTurnsV1Enabled: true,
      proactiveHeartbeatTurnsV1Enabled: true,
      commitmentScheduledTurnsV1Enabled: true,
      chatRequesterMcpV1Enabled: true,
      chatStaticMcpV1Enabled: true,
      chatMeshCapabilitiesV1Enabled: true,
      chatRemotePlacementV1Enabled: true,
      chatExplicitContextBranchesV1Enabled: true,
      chatWorkspaceSnapshotV1Enabled: true,
      chatModelCouncilV1Enabled: true,
      chatWorkPassportV1Enabled: true,
    };
    expect(updateSettingsSchema.parse({ expectedRevision: 1, features }).features).toEqual(features);
  });

  // First run's "Choose what's on" sends these through PATCH; a dropped one left the switch unsaveable.
  it("keeps every first-run feature through settings PATCH as one plan", () => {
    const features = Object.fromEntries(firstRunFeatureChoices().map((choice) => [choice.flag, false]));
    const parsed = updateSettingsSchema.parse({ expectedRevision: 2, features });
    expect(parsed.features).toEqual(features);
    expect(settingsChangePlanRequest(parsed)).toEqual({
      kind: "runtime_configuration",
      change: { operation: "feature_flags", flags: features },
    });
  });

  it("accepts every FeatureFlagsConfig key (none silently dropped)", () => {
    const missing = (Object.keys(EXPECTED_PATCH_TOGGLEABLE) as Array<keyof FeatureFlagsConfig>).filter(
      (key) => !(key in featuresShape),
    );
    expect(missing).toEqual([]);
  });

  // Every switch a Change Plan can change must have its name in the PATCH schema, so a Settings save never meets a
  // feature name it does not know. Four media and canvas switches were silently dropped before this was pinned.
  it("accepts every feature switch a Change Plan can change", () => {
    const missing = CHANGE_PLAN_RUNTIME_FEATURE_FLAGS.filter((flag) => !(flag in featuresShape));
    expect(missing).toEqual([]);
  });
  it("silently strips the retired signalInboundV1Enabled flag that old clients may still send", () => {
    expect(featuresShape).not.toHaveProperty("signalInboundV1Enabled");
    const parsed = updateSettingsSchema.parse({
      expectedRevision: 1,
      features: { signalInboundV1Enabled: true, chatTimersV1Enabled: true },
    });
    expect(parsed.features).toEqual({ chatTimersV1Enabled: true });
  });

  it("actually preserves the round-3 kill switches through a parse", () => {
    const parsed = updateSettingsSchema.parse({
      expectedRevision: 1,
      features: {
        plannerFastPathV1Disabled: true,
        parallelToolExecutionV1Disabled: true,
        streamIdleWatchdogV1Disabled: true,
        plannerFanoutV1Disabled: true,
        subagentFanoutV1Disabled: true,
      },
    });
    expect(parsed.features).toMatchObject({
      plannerFastPathV1Disabled: true,
      parallelToolExecutionV1Disabled: true,
      streamIdleWatchdogV1Disabled: true,
      plannerFanoutV1Disabled: true,
      subagentFanoutV1Disabled: true,
    });
  });
});
