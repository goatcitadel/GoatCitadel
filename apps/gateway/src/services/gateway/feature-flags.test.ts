import { describe, expect, it } from "vitest";
import { FIRST_RUN_OPT_IN_FEATURE_CONTROLS } from "@goatcitadel/contracts";
import {
  buildUpdatedFeatureFlags,
  configurationFeatureFlags,
  resolveGatewayFeatureFlags,
  type GatewayFeatureFlags,
} from "./feature-flags.js";

describe("desktop errands default", () => {
  it("keeps Desktop errands off and places the opt-in in the first-run Computer use group", () => {
    const { desktopErrandsV1Enabled: choice } = FIRST_RUN_OPT_IN_FEATURE_CONTROLS;
    const defaults = resolveGatewayFeatureFlags(undefined, {});
    expect(defaults.desktopErrandsV1Enabled).toBe(false);
    expect(choice).toMatchObject({ defaultEnabled: false, firstRunGroup: "computer_use" });
    expect(buildUpdatedFeatureFlags(defaults, { desktopErrandsV1Enabled: true }).desktopErrandsV1Enabled).toBe(true);
    expect(
      resolveGatewayFeatureFlags({ desktopErrandsV1Enabled: false }, { desktopErrandsV1Enabled: true })
        .desktopErrandsV1Enabled,
    ).toBe(false);
  });
});

it("ships inbound triggers on and preserves explicit off settings", () => {
  expect(resolveGatewayFeatureFlags(undefined, {}).inboundTriggersV1Enabled).toBe(true);
  expect(resolveGatewayFeatureFlags(undefined, { inboundTriggersV1Enabled: false }).inboundTriggersV1Enabled).toBe(
    false,
  );
  expect(resolveGatewayFeatureFlags({ inboundTriggersV1Enabled: false }, {}).inboundTriggersV1Enabled).toBe(false);
});

describe("shipped assistant learning feature flags", () => {
  const defaults = resolveGatewayFeatureFlags(undefined, {});

  it.each([
    ["background skill drafts", "backgroundSkillDraftsV1Enabled"],
    ["learned skill switch-on", "learnedSkillsAutoActivateV1Enabled"],
    ["automatic fact saving", "learnedMemoryAutoSaveV1Enabled"],
    ["indexed corpus recall", "memoryCorpusRecallV1Enabled"],
  ] as const)("defaults %s on and respects independent changes", (_label, flag) => {
    const disabled = { ...defaults, [flag]: false };
    expect(defaults[flag]).toBe(true);
    expect(resolveGatewayFeatureFlags(undefined, { [flag]: false })).toEqual(disabled);
    expect(resolveGatewayFeatureFlags({ [flag]: false }, defaults)).toEqual(disabled);
    expect(buildUpdatedFeatureFlags(defaults, { [flag]: false })).toEqual(disabled);
    expect(resolveGatewayFeatureFlags({ [flag]: true }, disabled)).toEqual(defaults);
    expect(buildUpdatedFeatureFlags(disabled, { [flag]: true })).toEqual(defaults);
  });
});

describe("claudeCliToolBridgeEnabled feature flag", () => {
  const defaults = resolveGatewayFeatureFlags(undefined, {} as GatewayFeatureFlags);

  it("defaults on once its live proof passed, and still supports revocation", () => {
    expect(defaults.claudeCliToolBridgeEnabled).toBe(true);
    expect(buildUpdatedFeatureFlags(defaults, { claudeCliToolBridgeEnabled: false }).claudeCliToolBridgeEnabled).toBe(
      false,
    );
  });

  it("keeps an explicit off from configuration or a stored setting", () => {
    const configuredOff = { ...defaults, claudeCliToolBridgeEnabled: false };
    expect(resolveGatewayFeatureFlags(undefined, configuredOff).claudeCliToolBridgeEnabled).toBe(false);
    expect(resolveGatewayFeatureFlags({ claudeCliToolBridgeEnabled: false }, defaults).claudeCliToolBridgeEnabled).toBe(
      false,
    );
  });

  it("buildUpdatedFeatureFlags carries claudeCliToolBridgeEnabled", () => {
    const current: GatewayFeatureFlags = { ...defaults, claudeCliToolBridgeEnabled: true };
    expect(buildUpdatedFeatureFlags(current, {}).claudeCliToolBridgeEnabled).toBe(true);
    expect(buildUpdatedFeatureFlags(current, { claudeCliToolBridgeEnabled: false }).claudeCliToolBridgeEnabled).toBe(
      false,
    );
    expect(buildUpdatedFeatureFlags(defaults, { claudeCliToolBridgeEnabled: true }).claudeCliToolBridgeEnabled).toBe(
      true,
    );
  });

  it("restores a stored value over the configured default", () => {
    expect(resolveGatewayFeatureFlags({ claudeCliToolBridgeEnabled: true }, defaults).claudeCliToolBridgeEnabled).toBe(
      true,
    );
  });
});

describe("claudeCliWarmContinuationEnabled feature flag", () => {
  const defaults = resolveGatewayFeatureFlags(undefined, {} as GatewayFeatureFlags);

  it("warm continuation defaults on once its live proof passed, and still supports revocation", () => {
    expect(defaults.claudeCliWarmContinuationEnabled).toBe(true);
    expect(buildUpdatedFeatureFlags(defaults, {}).claudeCliWarmContinuationEnabled).toBe(true);
    expect(
      buildUpdatedFeatureFlags(defaults, { claudeCliWarmContinuationEnabled: false }).claudeCliWarmContinuationEnabled,
    ).toBe(false);
  });

  it("warm continuation keeps an explicit off from configuration or a stored setting", () => {
    const configuredOff = { ...defaults, claudeCliWarmContinuationEnabled: false };
    expect(resolveGatewayFeatureFlags(undefined, configuredOff).claudeCliWarmContinuationEnabled).toBe(false);
    expect(
      resolveGatewayFeatureFlags({ claudeCliWarmContinuationEnabled: false }, defaults)
        .claudeCliWarmContinuationEnabled,
    ).toBe(false);
  });

  it("warm continuation follows a stored true", () => {
    const stored = { claudeCliWarmContinuationEnabled: true };
    expect(resolveGatewayFeatureFlags(stored, defaults).claudeCliWarmContinuationEnabled).toBe(true);
    expect(buildUpdatedFeatureFlags(defaults, stored).claudeCliWarmContinuationEnabled).toBe(true);
  });
});

describe("codeModeHostSandboxEnabled feature flag", () => {
  const defaults = resolveGatewayFeatureFlags(undefined, {});

  it("defaults on and supports an explicit opt-out", () => {
    expect(defaults.codeModeHostSandboxEnabled).toBe(true);
    expect(buildUpdatedFeatureFlags(defaults, {}).codeModeHostSandboxEnabled).toBe(true);
    expect(buildUpdatedFeatureFlags(defaults, { codeModeHostSandboxEnabled: false }).codeModeHostSandboxEnabled).toBe(
      false,
    );
  });

  it("prefers a stored value over the configured default", () => {
    const configuredOff = { ...defaults, codeModeHostSandboxEnabled: false };
    expect(resolveGatewayFeatureFlags(undefined, configuredOff).codeModeHostSandboxEnabled).toBe(false);
    expect(
      resolveGatewayFeatureFlags({ codeModeHostSandboxEnabled: true }, configuredOff).codeModeHostSandboxEnabled,
    ).toBe(true);
  });

  it("keeps inherited Code Mode unavailable on an advisory-only host", () => {
    const advisory = configurationFeatureFlags({ profile: {}, environment: {}, sandboxRequired: false });
    expect(advisory.codeModeV1Enabled).toBe(false);
  });
});
