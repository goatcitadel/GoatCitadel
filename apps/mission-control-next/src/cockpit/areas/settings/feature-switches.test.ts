import { describe, expect, it } from "vitest";
import {
  FIRST_RUN_OPT_IN_FEATURE_CONTROLS,
  SHIPPED_FEATURE_CONTROLS,
  SHIPPED_FEATURE_FLAGS,
} from "@goatcitadel/contracts";
import { FEATURE_SWITCHES, featureSwitchHref, isFeatureSwitchFlag } from "./feature-switches";

describe("feature switches", () => {
  it("lists all switchable features in catalog order with plain labels and unique Settings anchors", () => {
    expect(FEATURE_SWITCHES.map((entry) => entry.flag)).toEqual(
      SHIPPED_FEATURE_FLAGS.filter((flag) => SHIPPED_FEATURE_CONTROLS[flag].switchable),
    );
    expect(FEATURE_SWITCHES).toHaveLength(58);
    const check = FEATURE_SWITCHES.find((entry) => entry.label === "Check finished work");
    expect(check?.description).toContain("one more model call per checked reply");
    expect(featureSwitchHref("chatFinishedWorkCheckV1Enabled")).toBe(
      "/settings/advanced#feature-switch-check-finished-work",
    );
    expect(isFeatureSwitchFlag("replayOverridesV1Enabled")).toBe(false);
    const establishedLabels = [
      "Memory administration",
      "Memory maintenance",
      "Skills in Chat",
      "Connectors in Chat",
      "Connector diagnostics",
      "Scheduler review",
      "Engineering learnings",
      "Provider fallback in Chat",
      "Subagents in Chat",
      "Utility model for background jobs",
    ];
    expect(FEATURE_SWITCHES.map((entry) => entry.label).filter((label) => establishedLabels.includes(label))).toEqual(
      establishedLabels,
    );
    expect(featureSwitchHref("memoryLifecycleAdminV1Enabled")).toBe(
      "/settings/advanced#feature-switch-memory-administration",
    );
    expect(featureSwitchHref("chatStaticMcpV1Enabled")).toBe("/settings/advanced#feature-switch-connectors-in-chat");
    expect(featureSwitchHref("codeModeV1Enabled")).toBe("/settings/advanced#feature-switch-code-mode");
    expect(featureSwitchHref("canvasWidgetsV1Enabled")).toBe("/settings/advanced#feature-switch-canvas-widgets");
    expect(featureSwitchHref("canvasHtmlWidgetsV1Enabled")).toBe(
      "/settings/advanced#feature-switch-canvas-html-widgets",
    );
    expect(featureSwitchHref("chatImageGenerationToolV1Enabled")).toBe(
      "/settings/advanced#feature-switch-chat-image-generation",
    );
    expect(featureSwitchHref("chatVideoGenerationV1Enabled")).toBe(
      "/settings/advanced#feature-switch-chat-video-generation",
    );
    expect(featureSwitchHref("inboundTriggersV1Enabled")).toBe("/settings/advanced#feature-switch-inbound-triggers");
    expect(isFeatureSwitchFlag("inboundTriggersV1Enabled")).toBe(true);
    expect(featureSwitchHref("voiceTalkLoopV1Enabled")).toContain("/settings/advanced#feature-switch-");
    expect(new Set(FEATURE_SWITCHES.map((entry) => entry.anchor)).size).toBe(FEATURE_SWITCHES.length);
    for (const entry of FEATURE_SWITCHES) {
      expect(entry.label).not.toMatch(/V1Enabled|Enabled$/);
      expect(entry.description.length).toBeGreaterThan(20);
    }
  });

  it("links each feature's setup to the page that has it, not to a section address", () => {
    const setups = Object.values({ ...SHIPPED_FEATURE_CONTROLS, ...FIRST_RUN_OPT_IN_FEATURE_CONTROLS }).flatMap(
      (entry) => ("setup" in entry ? [entry.setup.href as string] : []),
    );
    expect(setups).toContain("/settings/safety#browser-errands");
    expect(setups).toContain("/settings/safety#desktop-errands");
    expect(setups.filter((href) => /^\/settings\/(?:tools|runtime)\b/u.test(href))).toEqual([]);
  });

  it("accepts only listed flags", () => {
    expect(isFeatureSwitchFlag("chatSkillInstructionsV1Enabled")).toBe(true);
    expect(isFeatureSwitchFlag("codeModeV1Enabled")).toBe(true);
    expect(isFeatureSwitchFlag("computerUseGuardrailsV1Enabled")).toBe(false);
    expect(isFeatureSwitchFlag("unknownFlag")).toBe(false);
    expect(isFeatureSwitchFlag(undefined)).toBe(false);
  });
});
