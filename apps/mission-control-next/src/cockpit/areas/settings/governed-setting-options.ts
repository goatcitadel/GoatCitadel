import type { UseQueryResult } from "@tanstack/react-query";
import type { ChangePlanRecord } from "@goatcitadel/contracts";
import type { patchSettings } from "@goatcitadel/mission-control-shared/api/client";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import type { GovernedSettingValue } from "./use-governed-runtime-setting";

type SettingsPatch = Omit<Parameters<typeof patchSettings>[0], "expectedRevision">;

/** What a save says while its outcome is checked, and when it turns out not saved or stays unknown. */
export const SAVE_COPY = {
  checking: "Checking whether your change was saved…",
  notSaved: "Your change was not saved. Your draft is kept, so you can save it again.",
  unconfirmed:
    "GoatCitadel didn't answer, so this save isn't confirmed yet. Saving stays paused until it can be checked.",
} as const;

/** A change to the runtime settings through this operation, for a control that names no closer match of its own. */
export function isRuntimeSettingPlan(plan: ChangePlanRecord, operation: string): boolean {
  return (
    plan.kind === "runtime_configuration" &&
    plan.request.kind === "runtime_configuration" &&
    plan.request.change.operation === operation &&
    plan.target.ownerId === "runtime_settings"
  );
}

/** What each control supplies to `useGovernedRuntimeSetting`: its value, patch and copy. */
export interface GovernedSettingOptions<T extends GovernedSettingValue> {
  settings: UseQueryResult<RuntimeSettingsResponse>;
  draftKey: string;
  draftLabel: string;
  recovery: { path: string; anchor: string };
  /** Reads the saved value; `undefined` means the Gateway did not report a usable value. */
  read: (settings: RuntimeSettingsResponse) => T | undefined;
  fallback: T;
  patch: (value: T) => SettingsPatch;
  /** Applies to both the control's button and Save and continue when leaving a draft. */
  isValid?: (value: T) => boolean;
  /**
   * The form the Gateway stores a submitted value in when it tidies it, such as an address it lower-cases and drops a
   * trailing slash from. A save is confirmed when the saved value equals this form, and the draft then shows it.
   */
  normalize?: (submitted: T) => T;
  /**
   * Whether the saved value confirms a submitted one, for a control whose value bundles several settings that can also
   * change elsewhere: it checks only what the save changed, and the draft then takes the saved value as read.
   */
  confirms?: (saved: T, submitted: T) => boolean;
  /** How the draft moves onto a newer saved value (Apply draft to latest version); by default it is kept whole. */
  rebase?: (draft: T, baseline: T, latest: T) => T;
  /** Runs once for each save the saved settings confirm, with the value as saved, however long its approval took. */
  onSaved?: (saved: T) => void;
  operation: string;
  matchesPlan?: (plan: ChangePlanRecord, submitted: T) => boolean;
  /** What a save of a draft says. A switch saves as it is flipped and never keeps a draft, so it leaves this out. */
  copy?: { staleDraft: string; changedElsewhere: string; saved: string };
}
