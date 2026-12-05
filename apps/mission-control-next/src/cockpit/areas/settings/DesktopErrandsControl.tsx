import { FIRST_RUN_OPT_IN_FEATURE_CONTROLS, type ChangePlanRecord } from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { Button } from "../../ui/Button";
import { Switch } from "../../ui/Switch";
import {
  GovernedSettingChangeStatus,
  GovernedSettingDraftState,
  GovernedSettingLoadState,
} from "./GovernedSettingParts";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";

const FLAG = "desktopErrandsV1Enabled";
const choice = FIRST_RUN_OPT_IN_FEATURE_CONTROLS[FLAG];
const onOff = (value: boolean) => (value ? "On" : "Off");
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
    recovery: { path: "/settings/tools", anchor: choice.slug },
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
  const { ready, current, draft } = governed;

  return (
    <section id={choice.slug} aria-labelledby="desktop-errands-title" className="mt-4 border-t border-line-subtle pt-4">
      <h3 id="desktop-errands-title" className="text-md font-semibold text-fg">
        {choice.label}
      </h3>
      <p id="desktop-errands-note" className="mt-1 text-sm text-fg-secondary">
        Desktop errands require the local Windows host. For each errand, choose a monitor and app on the PC. Risky steps
        still ask for approval.
      </p>
      <GovernedSettingLoadState
        governed={governed}
        loading="Loading setting…"
        incomplete="GoatCitadel did not report this setting. Try again, or update GoatCitadel before changing it."
      />
      {ready ? (
        <>
          <p className="mt-3 text-xs text-fg-muted">Current: {onOff(current)}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
            <Switch
              label="Allow desktop errands"
              checked={draft.value}
              onText=""
              offText=""
              disabled={governed.locked && !governed.busy}
              pending={governed.busy}
              describedBy="desktop-errands-note"
              onCheckedChange={(enabled) => {
                governed.clearNotice();
                draft.setValue(enabled);
              }}
            />
            <span aria-hidden="true">Allow desktop errands</span>
          </div>
          <GovernedSettingDraftState
            governed={governed}
            unsaved={`Unsaved draft: ${onOff(draft.value)}`}
            currentLabel={onOff(current)}
          />
          <Button variant="primary" className="mt-3" disabled={!governed.canSave} onClick={() => void governed.save()}>
            {governed.busy ? "Saving…" : "Save setting"}
          </Button>
        </>
      ) : null}
      <GovernedSettingChangeStatus
        governed={governed}
        owner="desktop-errands"
        recoveryLabel="Inspect Desktop errands setting activity"
      />
    </section>
  );
}
