import { CHANGE_PLAN_RUNTIME_FEATURE_FLAG_LABELS, type ChangePlanRecord } from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { GovernedSwitchRow } from "./GovernedSwitchRow";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";

const FLAG = "shellCommandsInChatEnabled";
const ANCHOR = "shell-commands";
const LABEL = CHANGE_PLAN_RUNTIME_FEATURE_FLAG_LABELS[FLAG]?.label ?? "Shell commands in Chat";
const readFlag = (settings: RuntimeSettingsResponse) => settings.features?.[FLAG];
const matchesPlan = (plan: ChangePlanRecord, submitted: boolean) =>
  plan.kind === "runtime_configuration" &&
  plan.request.kind === "runtime_configuration" &&
  plan.request.change.operation === "feature_flag" &&
  plan.request.change.flag === FLAG &&
  plan.request.change.enabled === submitted &&
  plan.target.ownerId === "runtime_settings" &&
  plan.target.resourceId === `feature:${FLAG}`;

export function ShellCommandsControl() {
  const query = useGovernedSettingsQuery();
  const governed = useGovernedRuntimeSetting<boolean>({
    settings: query,
    draftKey: "features:system:shell-commands",
    draftLabel: LABEL,
    recovery: { path: "/settings/safety", anchor: ANCHOR },
    read: readFlag,
    fallback: false,
    patch: (enabled) => ({ features: { [FLAG]: enabled } }),
    operation: "feature_flag",
    matchesPlan,
  });
  const host = query.data?.shellCommandsHost;

  return (
    <GovernedSwitchRow
      governed={governed}
      label={LABEL}
      description="Let Chat ask to run commands on this computer. You approve each one unless you choose to remember it."
      anchor={ANCHOR}
      owner="shell-commands"
      details={{ flag: FLAG, usedIn: "Chat" }}
    >
      {host?.blockedByToolRules ? (
        <p>Your tool rules block shell commands, so Chat can’t run them even with this on.</p>
      ) : host?.allowedByPolicyFile ? (
        <p>
          This installation’s tool policy file already allows shell commands, so its rules apply whether this is on or
          off. Commands can be remembered only while it is on.
        </p>
      ) : governed.reported ? (
        <p>{governed.current ? "On. Chat asks before each command." : "Off. Chat can’t run shell commands."}</p>
      ) : null}
      <p className="mt-1">
        Commands run with your {host?.windows ? "Windows " : ""}account’s access and aren’t limited to your write
        folders. A remembered command runs whatever its scripts contain at that moment. Scheduled jobs, helpers,
        messaging channels and remote workers can’t use this.
      </p>
    </GovernedSwitchRow>
  );
}
