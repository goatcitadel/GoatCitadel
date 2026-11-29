import {
  CHANGE_PLAN_RUNTIME_FEATURE_FLAG_LABELS,
  type ChangePlanRecord,
  type RuntimeRepairAutomaticStatus,
} from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { Button } from "../../ui/Button";
import { Switch } from "../../ui/Switch";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { useGovernedSettingsQuery } from "../settings/governed-settings-query";
import { useGovernedRuntimeSetting } from "../settings/use-governed-runtime-setting";
import {
  GovernedSettingChangeStatus,
  GovernedSettingDraftState,
  GovernedSettingLoadState,
} from "../settings/GovernedSettingParts";
import { presentAutomaticRepairs } from "./repairs-page-model";

export const AUTOMATIC_REPAIRS_ANCHOR = "automatic-repairs";
const FLAG = "runtimeRepairSweepV1Enabled";
const SWITCH_LABEL = "Retry stopped runs automatically";

/** Plain names for the workflows the dead-letter recipe may retry; ids stay in technical details. */
const WORKFLOW_NAMES: Readonly<Record<string, string>> = {
  "chat.turn.execute": "chats",
  "memory.maintenance": "memory maintenance",
  "curator.tick": "curator runs",
};

const onOff = (value: boolean) => (value ? "On" : "Off");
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

function listWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** What the switch does, in the limits the sweep reported (or its defaults before it reports). */
export function automaticRepairFacts(status: RuntimeRepairAutomaticStatus | undefined): string[] {
  const workflows = (status?.workflows ?? Object.keys(WORKFLOW_NAMES)).map((id) => WORKFLOW_NAMES[id] ?? id);
  const perRun = status?.maxPerRun ?? 1;
  const hours = status?.maxAgeHours ?? 24;
  return [
    workflows.length
      ? [
          `Only ${listWords(workflows)}. Message and webhook deliveries are never retried.`,
          // A retried chat turn starts again, and its tool calls can run again.
          (status?.workflows ?? Object.keys(WORKFLOW_NAMES)).includes("chat.turn.execute")
            ? "A retried chat starts its turn again and can repeat tool calls it made."
            : "",
        ]
          .filter(Boolean)
          .join(" ")
      : "No kinds of runs are allowed in the config file, so nothing is retried.",
    `${perRun === 1 ? "Once" : `Up to ${plural(perRun, "time")}`} per run, at most ${plural(status?.maxPerHour ?? 5, "repair")} an hour, and only runs that stopped in the last ${hours === 1 ? "hour" : plural(hours, "hour")}.`,
    "It never answers approvals or changes settings. Every repair is listed on this page.",
  ];
}

/**
 * Where the saved switch and the sweep disagree for now: the sweep reads the switch on its next check, and a
 * hardened installation never repairs. Empty when they agree.
 */
export function automaticRepairPendingNote(saved: boolean, status: RuntimeRepairAutomaticStatus | undefined): string {
  if (!status) return "";
  if (status.blockedBy === "remote_hardened") {
    return "This installation uses the hardened remote profile, so it only watches whatever this switch says.";
  }
  if (saved && !status.enabled && status.blockedBy === "flag_off") {
    return "Repairs start at the next check, within 5 minutes.";
  }
  if (!saved && status.enabled) return "Repairs stop at the next check, within 5 minutes.";
  return "";
}

/** The governed `runtimeRepairSweepV1Enabled` switch, on System › Repairs where its effects are listed. */
export function RepairsAutomaticControl({ status }: { status: RuntimeRepairAutomaticStatus | undefined }) {
  const query = useGovernedSettingsQuery();
  const governed = useGovernedRuntimeSetting<boolean>({
    settings: query,
    draftKey: "features:system:automatic-repairs",
    draftLabel: "Automatic repairs",
    recovery: { path: "/system/repairs", anchor: AUTOMATIC_REPAIRS_ANCHOR },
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
  const { settings, ready, current, draft } = governed;
  const pending = ready ? automaticRepairPendingNote(current, status) : "";

  return (
    <section
      id={AUTOMATIC_REPAIRS_ANCHOR}
      aria-labelledby="automatic-repairs-title"
      className="border-t border-line-subtle pt-4"
    >
      <h2 id="automatic-repairs-title" className="text-md font-semibold text-fg">
        {CHANGE_PLAN_RUNTIME_FEATURE_FLAG_LABELS[FLAG]?.label ?? "Automatic repairs"}
      </h2>
      <p className="mt-1 text-sm text-fg-secondary">
        Off by default. When on, GoatCitadel retries a stopped run by itself when its failure looks temporary, such as a
        rate limit or a timeout, within the limits below.
      </p>
      <p className="mt-1 text-sm text-fg-secondary">Now: {presentAutomaticRepairs(status).note}</p>
      <GovernedSettingLoadState
        governed={governed}
        loading="Loading setting…"
        incomplete="GoatCitadel did not report this setting. Try again, or update GoatCitadel, before changing it."
      />
      {ready ? (
        <>
          <p className="mt-3 text-xs text-fg-muted">Current: {onOff(current)}</p>
          {pending ? <p className="mt-1 text-xs text-fg-muted">{pending}</p> : null}
          <TechnicalDetails>
            <p className="break-all font-mono text-xs">
              features.{FLAG} · Settings version {settings.data?.revision}
              {status ? ` · workflows ${status.workflows.join(", ") || "none"}` : ""}
            </p>
          </TechnicalDetails>
          <div className="mt-3 flex items-center gap-3 text-sm text-fg-secondary">
            <Switch
              checked={draft.value}
              onCheckedChange={(next) => {
                governed.clearNotice();
                draft.setValue(next);
              }}
              label={SWITCH_LABEL}
              disabled={governed.locked && !governed.busy}
              pending={governed.busy}
              describedBy="automatic-repairs-facts"
            />
            {/* The switch is named by its label; this is the same words for sighted operators. */}
            <span aria-hidden="true">{SWITCH_LABEL}</span>
          </div>
          <ul id="automatic-repairs-facts" className="mt-2 list-inside list-disc space-y-1 text-xs text-fg-muted">
            {automaticRepairFacts(status).map((fact) => (
              <li key={fact}>{fact}</li>
            ))}
          </ul>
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
        owner="automatic-repairs"
        recoveryLabel="Inspect automatic repairs setting activity"
      />
    </section>
  );
}
