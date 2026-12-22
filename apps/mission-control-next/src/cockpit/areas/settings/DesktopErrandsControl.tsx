import { FIRST_RUN_OPT_IN_FEATURE_CONTROLS, type ChangePlanRecord } from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { GovernedSwitchRow } from "./GovernedSwitchRow";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";

const FLAG = "desktopErrandsV1Enabled";
const choice = FIRST_RUN_OPT_IN_FEATURE_CONTROLS[FLAG];
const readFlag = (settings: RuntimeSettingsResponse) => settings.features?.[FLAG];
const matchesPlan = (plan: ChangePlanRecord, submitted: boolean) =>
  plan.kind === "runtime_configuration" &&
  plan.request.kind === "runtime_configuration" &&
  plan.request.change.operation === "feature_flag" &&
  plan.request.change.flag === FLAG &&
  plan.request.change.enabled === submitted &&
  plan.target.ownerId === "runtime_settings" &&
  plan.target.resourceId === `feature:${FLAG}`;

export function DesktopErrandsControl() {
  const query = useGovernedSettingsQuery();
  const governed = useGovernedRuntimeSetting<boolean>({
    settings: query,
    draftKey: "features:system:desktop-errands",
    draftLabel: choice.label,
    recovery: { path: "/settings/safety", anchor: choice.slug },
    read: readFlag,
    fallback: choice.defaultEnabled,
    patch: (enabled) => ({ features: { [FLAG]: enabled } }),
    operation: "feature_flag",
    matchesPlan,
    copy: {
      staleDraft: "Settings changed. Apply your draft to the latest version before retrying.",
      changedElsewhere: "Settings changed elsewhere. Your draft is preserved for review.",
      saved: "Setting saved.",
    },
  });

  return (
    <GovernedSwitchRow
      governed={governed}
      label={choice.label}
      description={
        <span id="desktop-errands-note">
          Desktop errands require the local Windows host. For each errand, choose a monitor and app on the PC. Risky
          steps still ask for approval.
        </span>
      }
      anchor={choice.slug}
      owner="desktop-errands"
      details={{ flag: FLAG, usedIn: choice.usedIn }}
    />
  );
}
