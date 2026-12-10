import type { ChangePlanRuntimeFeatureFlag } from "./change-plan.js";
import {
  FIRST_RUN_OPT_IN_FEATURE_CONTROLS,
  SHIPPED_FEATURE_CONTROLS,
  type FirstRunGroup,
} from "./shipped-feature-defaults.js";

export type { FirstRunGroup } from "./shipped-feature-defaults.js";

/** The groups of first run's "Choose what's on" step, in the order the step shows them. */
export const FIRST_RUN_FEATURE_GROUPS: readonly { readonly id: FirstRunGroup; readonly label: string }[] = [
  { id: "chat", label: "Chat" },
  { id: "media", label: "Media" },
  { id: "voice", label: "Voice" },
  { id: "memory", label: "Memory" },
  { id: "learning", label: "Learning" },
  { id: "automation", label: "Automation" },
  { id: "computer_use", label: "Computer use" },
];

export interface FirstRunFeatureChoice {
  readonly flag: ChangePlanRuntimeFeatureFlag;
  readonly group: FirstRunGroup;
  readonly label: string;
  readonly description: string;
  /** The recommended choice; the step starts from the current value and offers this as the default. */
  readonly defaultEnabled: boolean;
}

/** Every feature first run offers, grouped in step order. All of them fit one `feature_flags` plan. */
export function firstRunFeatureChoices(): FirstRunFeatureChoice[] {
  const choices: FirstRunFeatureChoice[] = [];
  const add = (
    flag: string,
    control: { label: string; description: string; firstRunGroup?: FirstRunGroup },
    on: boolean,
  ) => {
    if (control.firstRunGroup) {
      choices.push({
        flag: flag as ChangePlanRuntimeFeatureFlag,
        group: control.firstRunGroup,
        label: control.label,
        description: control.description,
        defaultEnabled: on,
      });
    }
  };
  for (const [flag, control] of Object.entries(SHIPPED_FEATURE_CONTROLS)) add(flag, control, true);
  for (const [flag, control] of Object.entries(FIRST_RUN_OPT_IN_FEATURE_CONTROLS)) {
    add(flag, control, control.defaultEnabled);
  }
  const order = FIRST_RUN_FEATURE_GROUPS.map((group) => group.id);
  return choices.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
}
