import { SHIPPED_FEATURE_CONTROLS, type ChangePlanRecord } from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";
import { GovernedSwitchRow } from "./GovernedSwitchRow";

export const CLAUDE_CLI_TOOL_BRIDGE_ANCHOR = "claude-cli-tool-bridge";
const FLAG = "claudeCliToolBridgeEnabled";
// The warm-continuation switch by the name its own Settings card shows (#496).
const WARM_CONTINUATION_LABEL = SHIPPED_FEATURE_CONTROLS.claudeCliWarmContinuationEnabled.label;
/**
 * What the switch changes today. Tools run in the Gateway's governed runner, and a tool step starts
 * its own `claude -p` run unless warm continuation reuses the turn's process for an exact
 * continuation, so the copy must not suggest Claude Code runs or isolates the tools.
 */
const BRIDGE_FACTS = [
  "Tools run in GoatCitadel, not inside Claude Code. Your permissions, tool grants and approvals still decide what may run.",
  `Each tool step starts a new claude -p run with your own Claude sign-in, unless ${WARM_CONTINUATION_LABEL} is on and the step continues the previous one exactly. A turn that uses tools counts more against your Claude subscription.`,
  "Tools are not sandboxed by this setting. It is a GoatCitadel option, not an Anthropic feature.",
];
const readFlag = (settings: RuntimeSettingsResponse) => {
  const value = settings.features?.[FLAG];
  return typeof value === "boolean" ? value : undefined;
};
/** Only a plan for this exact flag and value settles this draft. */
const matchesPlan = (plan: ChangePlanRecord, submitted: boolean) =>
  plan.kind === "runtime_configuration" &&
  plan.request.kind === "runtime_configuration" &&
  plan.request.change.operation === "feature_flag" &&
  plan.request.change.flag === FLAG &&
  plan.request.change.enabled === submitted &&
  plan.target.ownerId === "runtime_settings";

export function ClaudeCliToolBridgeControl() {
  const query = useGovernedSettingsQuery();
  const governed = useGovernedRuntimeSetting<boolean>({
    settings: query,
    draftKey: "features:system:claude-cli-tool-bridge",
    draftLabel: "Claude Code CLI tools",
    recovery: { path: "/settings/models", anchor: CLAUDE_CLI_TOOL_BRIDGE_ANCHOR },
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

  return (
    <GovernedSwitchRow
      governed={governed}
      label={SHIPPED_FEATURE_CONTROLS[FLAG].label}
      description="Experimental and on by default. When on, Chat turns on the Claude Code CLI provider can ask for GoatCitadel tools. Turn it off to stop offering GoatCitadel tools to the Claude Code CLI."
      anchor={CLAUDE_CLI_TOOL_BRIDGE_ANCHOR}
      owner="claude-cli-tool-bridge"
      details={{ flag: FLAG, usedIn: SHIPPED_FEATURE_CONTROLS[FLAG].usedIn }}
    >
      <ul id="claude-cli-tool-bridge-facts" className="list-inside list-disc space-y-1">
        {BRIDGE_FACTS.map((fact) => (
          <li key={fact}>{fact}</li>
        ))}
      </ul>
    </GovernedSwitchRow>
  );
}
