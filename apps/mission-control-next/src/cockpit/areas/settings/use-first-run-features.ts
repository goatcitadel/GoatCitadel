import {
  firstRunFeatureChoices,
  type ChangePlanRecord,
  type ChangePlanRuntimeFeatureFlag,
} from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";

export type FeatureChoices = Partial<Record<ChangePlanRuntimeFeatureFlag, boolean>>;

const CHOICES = firstRunFeatureChoices();
const FLAGS = CHOICES.map((choice) => choice.flag);

/**
 * The governed setting hook drafts one string or boolean, so the step's switches travel as one string: each flag the
 * Gateway reported, in step order, as `flag:1` or `flag:0`. A flag the Gateway did not report is left out, never off.
 */
export function encodeFeatureChoices(values: FeatureChoices): string {
  return FLAGS.filter((flag) => typeof values[flag] === "boolean")
    .map((flag) => `${flag}:${values[flag] ? 1 : 0}`)
    .join(",");
}

export function decodeFeatureChoices(value: string): FeatureChoices {
  const result: FeatureChoices = {};
  for (const part of value ? value.split(",") : []) {
    const [flag, bit] = part.split(":");
    if ((FLAGS as string[]).includes(flag ?? "")) result[flag as ChangePlanRuntimeFeatureFlag] = bit === "1";
  }
  return result;
}

/** Reads the reported first-run switches; `undefined` when the Gateway reported none of them. */
export function readFeatureChoices(settings: RuntimeSettingsResponse): string | undefined {
  const features = (settings.features ?? {}) as Record<string, unknown>;
  const reported: FeatureChoices = {};
  for (const flag of FLAGS) if (typeof features[flag] === "boolean") reported[flag] = features[flag] as boolean;
  const encoded = encodeFeatureChoices(reported);
  return encoded ? encoded : undefined;
}

/** The switches the draft changes from the saved values; only these go into the plan. */
export function changedFeatureChoices(draft: string, saved: string): FeatureChoices {
  const next = decodeFeatureChoices(draft);
  const current = decodeFeatureChoices(saved);
  const changed: FeatureChoices = {};
  for (const flag of FLAGS) {
    if (typeof next[flag] === "boolean" && typeof current[flag] === "boolean" && next[flag] !== current[flag]) {
      changed[flag] = next[flag];
    }
  }
  return changed;
}

function planMatches(plan: ChangePlanRecord, submitted: string): boolean {
  if (plan.kind !== "runtime_configuration" || plan.request.kind !== "runtime_configuration") return false;
  if (plan.target.ownerId !== "runtime_settings") return false;
  const wanted = decodeFeatureChoices(submitted);
  const change = plan.request.change;
  if (change.operation === "feature_flag") return wanted[change.flag] === change.enabled;
  if (change.operation !== "feature_flags") return false;
  return Object.entries(change.flags).every(
    ([flag, enabled]) => wanted[flag as ChangePlanRuntimeFeatureFlag] === enabled,
  );
}

/** The draft and one-approval save behind first run's "Choose what's on" step. */
export function useFirstRunFeatures(onApplied: () => void) {
  const query = useGovernedSettingsQuery();
  return useGovernedRuntimeSetting<string>({
    settings: query,
    draftKey: "features:system:first-run-features",
    draftLabel: "First-run feature choices",
    recovery: { path: "/settings/first-run", anchor: "features" },
    read: readFeatureChoices,
    fallback: "",
    patch: (value) => ({
      features: changedFeatureChoices(value, query.data ? (readFeatureChoices(query.data) ?? "") : ""),
    }),
    onSaved: onApplied,
    operation: "feature_flags",
    matchesPlan: planMatches,
    copy: {
      staleDraft: "Settings changed. Apply your choices to the latest version before trying again.",
      changedElsewhere: "Settings changed elsewhere. Your choices are kept for review.",
      saved: "Your choices are applied.",
    },
  });
}
