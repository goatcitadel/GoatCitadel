import { SHIPPED_FEATURE_CONTROLS, type ChangePlanRecord } from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";
import { GovernedSwitchRow } from "./GovernedSwitchRow";

export const CLAUDE_CLI_WARM_CONTINUATION_ANCHOR = "claude-cli-warm-continuation";
const FLAG = "claudeCliWarmContinuationEnabled";
const COPY =
  "When a tool step continues the previous one exactly, keeps that turn's Claude Code process running instead of starting a new one; any other step still starts a new one. Tools still run in GoatCitadel. Experimental and on by default. Turn it off to start a new Claude Code process for every tool step.";
const readFlag = (settings: RuntimeSettingsResponse) => {
  const value = settings.features?.[FLAG];
  return typeof value === "boolean" ? value : undefined;
};
/** The switch only applies to bridged tool steps, so it waits for the tool bridge to be reported on. */
const bridgeIsOn = (settings: RuntimeSettingsResponse | undefined) =>
  settings?.features?.claudeCliToolBridgeEnabled === true;
/** Only a plan for this exact flag and value settles this draft. */
const matchesPlan = (plan: ChangePlanRecord, submitted: boolean) =>
  plan.kind === "runtime_configuration" &&
  plan.request.kind === "runtime_configuration" &&
  plan.request.change.operation === "feature_flag" &&
  plan.request.change.flag === FLAG &&
  plan.request.change.enabled === submitted &&
  plan.target.ownerId === "runtime_settings";

export function ClaudeCliWarmContinuationControl() {
  const query = useGovernedSettingsQuery();
  const governed = useGovernedRuntimeSetting<boolean>({
    settings: query,
    draftKey: "features:system:claude-cli-warm-continuation",
    draftLabel: "Claude Code CLI faster tool steps",
    recovery: { path: "/settings/models", anchor: CLAUDE_CLI_WARM_CONTINUATION_ANCHOR },
    read: readFlag,
    fallback: false,
    patch: (value) => ({ features: { [FLAG]: value } }),
    operation: "feature_flag",
    matchesPlan,
    copy: {
      staleDraft:
        "Settings changed. Your draft started from an older version. Review the current setting, then apply your draft to the latest version before retrying.",
      changedElsewhere: "Settings changed elsewhere. Your draft is preserved for review.",
      saved: "Setting saved.",
    },
  });
  const bridgeOn = bridgeIsOn(governed.settings.data);

  return (
    <GovernedSwitchRow
      governed={governed}
      label={SHIPPED_FEATURE_CONTROLS[FLAG].label}
      description={COPY}
      anchor={CLAUDE_CLI_WARM_CONTINUATION_ANCHOR}
      owner="claude-cli-warm-continuation"
      details={{ flag: FLAG, usedIn: SHIPPED_FEATURE_CONTROLS[FLAG].usedIn }}
      // Only turning it on waits for the bridge; a stale On value can always be turned off.
      unavailable={!bridgeOn && !governed.current}
    >
      <p id="claude-cli-warm-continuation-note">
        {bridgeOn
          ? "Applies to Chat turns where the Claude Code CLI uses GoatCitadel tools."
          : `Turn on “${SHIPPED_FEATURE_CONTROLS.claudeCliToolBridgeEnabled.label}” first. This setting only applies to tool steps.`}
      </p>
    </GovernedSwitchRow>
  );
}
