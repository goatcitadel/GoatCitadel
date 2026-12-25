import {
  DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
  firstRunFeatureChoices,
  firstRunMemorySearchChoice,
  firstRunMemorySearchConfig,
  type ChangePlanRecord,
  type ChangePlanRuntimeFeatureFlag,
  type FirstRunMemorySearchChoice,
} from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";

/** The step's one choice that is not a feature flag: whether memory search compares meaning on this computer. */
export const MEMORY_SEARCH_CHOICE = "memorySearch";
type FirstRunChoice = ChangePlanRuntimeFeatureFlag | typeof MEMORY_SEARCH_CHOICE;
export type FeatureChoices = Partial<Record<FirstRunChoice, boolean>>;

const FLAGS: readonly FirstRunChoice[] = [
  ...firstRunFeatureChoices().map((choice) => choice.flag),
  MEMORY_SEARCH_CHOICE,
];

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
    if ((FLAGS as readonly string[]).includes(flag ?? "")) result[flag as FirstRunChoice] = bit === "1";
  }
  return result;
}

/**
 * The saved memory search setting as this step's choice. A remote service, a local server of the operator's own or
 * another model gives nothing: the step can't describe it, so it must not offer to replace it. Neither does a local
 * setting that names no model, because llama.cpp's own setting may then choose another one.
 */
export function savedMemorySearchChoice(
  settings: RuntimeSettingsResponse | undefined,
): FirstRunMemorySearchChoice | undefined {
  const config = settings?.memory?.embeddings;
  if (config?.provider === "off") return "off";
  const managed = config?.provider === "local" && !config.url && config.model === DEFAULT_MEMORY_EMBEDDING_MODEL_ID;
  return managed ? "local" : undefined;
}

/** Reads the reported first-run switches; `undefined` when the Gateway reported none of them. */
export function readFeatureChoices(settings: RuntimeSettingsResponse): string | undefined {
  const features = (settings.features ?? {}) as Record<string, unknown>;
  const reported: FeatureChoices = {};
  for (const flag of FLAGS) if (typeof features[flag] === "boolean") reported[flag] = features[flag] as boolean;
  const memorySearch = savedMemorySearchChoice(settings);
  if (memorySearch) reported.memorySearch = memorySearch === "local";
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

/** The Settings save for these changes: features, the memory search choice, or both under one approval. */
export function featureChoicesPatch({ memorySearch, ...features }: FeatureChoices) {
  return {
    ...(Object.keys(features).length ? { features } : {}),
    ...(memorySearch === undefined
      ? {}
      : { memory: { embeddings: firstRunMemorySearchConfig(memorySearch ? "local" : "off") } }),
  };
}

// The switches each submitted draft changed, so a save is confirmed by those switches alone: another switch may have
// changed elsewhere (Settings › Advanced) while this change waited for approval. Session memory, like the change records.
const submittedChanges = new Map<string, FeatureChoices>();

/** A save is confirmed when every switch it changed holds the submitted value; other switches are read as saved. */
function confirmsSubmittedChanges(saved: string, submitted: string): boolean {
  const changes = submittedChanges.get(submitted);
  if (!changes) return saved === submitted;
  const now = decodeFeatureChoices(saved);
  return Object.entries(changes).every(([flag, enabled]) => now[flag as FirstRunChoice] === enabled);
}

/** Moves a stale draft onto the latest saved switches, keeping only the switches this draft changed. */
export function rebaseFeatureChoices(draft: string, baseline: string, latest: string): string {
  const saved = decodeFeatureChoices(latest);
  const edits = Object.entries(changedFeatureChoices(draft, baseline)).filter(
    ([flag]) => typeof saved[flag as FirstRunChoice] === "boolean",
  );
  return encodeFeatureChoices({ ...saved, ...Object.fromEntries(edits) });
}

/** The choices a plan sets, or nothing when it sets something this step can't. */
function plannedChoices(plan: ChangePlanRecord): FeatureChoices | undefined {
  if (plan.kind !== "runtime_configuration" || plan.request.kind !== "runtime_configuration") return undefined;
  if (plan.target.ownerId !== "runtime_settings") return undefined;
  const change = plan.request.change;
  if (change.operation === "feature_flag") return { [change.flag]: change.enabled };
  if (change.operation === "memory_embeddings_configuration") {
    const choice = firstRunMemorySearchChoice(change.config);
    return choice && { memorySearch: choice === "local" };
  }
  if (change.operation !== "feature_flags") return undefined;
  return {
    ...change.flags,
    ...(change.memorySearch === undefined ? {} : { memorySearch: change.memorySearch === "local" }),
  };
}

/**
 * Whether a plan is the one a submitted draft asked for: all it changed and nothing else. After a reload only the whole
 * draft is known, not which switches it changed, so a plan that agrees with it counts.
 */
export function firstRunPlanMatches(plan: ChangePlanRecord, submitted: string): boolean {
  const planned = plannedChoices(plan);
  if (!planned) return false;
  const changes = submittedChanges.get(submitted);
  const wanted = changes ?? decodeFeatureChoices(submitted);
  const entries = Object.entries(planned);
  return (
    entries.every(([flag, enabled]) => wanted[flag as FirstRunChoice] === enabled) &&
    (!changes || entries.length === Object.keys(changes).length)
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
    patch: (value) => {
      const changes = changedFeatureChoices(value, query.data ? (readFeatureChoices(query.data) ?? "") : "");
      submittedChanges.set(value, changes);
      return featureChoicesPatch(changes);
    },
    confirms: confirmsSubmittedChanges,
    rebase: rebaseFeatureChoices,
    onSaved: onApplied,
    operation: "feature_flags",
    matchesPlan: firstRunPlanMatches,
    copy: {
      staleDraft: "Settings changed. Apply your choices to the latest version before trying again.",
      changedElsewhere: "Settings changed elsewhere. Your choices are kept for review.",
      saved: "Your choices are applied.",
    },
  });
}
