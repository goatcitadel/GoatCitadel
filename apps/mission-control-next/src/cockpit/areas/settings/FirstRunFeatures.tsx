import { useEffect, useRef, useState } from "react";
import {
  FIRST_RUN_FEATURE_GROUPS,
  firstRunFeatureChoices,
  type ChangePlanRuntimeFeatureFlag,
  type FirstRunGroup,
} from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { Switch } from "../../ui/Switch";
import {
  GovernedSettingChangeStatus,
  GovernedSettingDraftState,
  GovernedSettingLoadState,
} from "./GovernedSettingParts";
import { FirstRunMemorySearchRow } from "./FirstRunMemorySearchRow";
import {
  changedFeatureChoices,
  decodeFeatureChoices,
  encodeFeatureChoices,
  MEMORY_SEARCH_CHOICE,
  useFirstRunFeatures,
  type FeatureChoices,
} from "./use-first-run-features";

export type FirstRunFeaturesChoice = "applied" | "kept" | "skipped";

interface FeatureRow {
  group: FirstRunGroup;
  flags: readonly ChangePlanRuntimeFeatureFlag[];
  label: string;
  detail: string;
  /** Setup that takes longer than a switch: a link now, or the Settings page to find it later. */
  setup?: { href: string; where: string };
}

/** The step's rows. A row may cover several features; "Customize each feature" lists them one by one. */
export const FIRST_RUN_FEATURE_ROWS: readonly FeatureRow[] = [
  {
    group: "chat",
    flags: ["canvasWidgetsV1Enabled"],
    label: "Canvas widgets",
    detail: "Show reports and interactive widgets in Chat.",
  },
  {
    group: "chat",
    flags: ["canvasHtmlWidgetsV1Enabled"],
    label: "Interactive HTML widgets",
    detail: "Run widgets in isolated frames.",
  },
  {
    group: "media",
    flags: ["chatImageGenerationToolV1Enabled"],
    label: "Image generation in Chat",
    detail: "Uses a provider you've set up.",
  },
  {
    group: "media",
    flags: ["chatVideoGenerationV1Enabled"],
    label: "Video generation in Chat",
    detail: "Needs a video provider.",
    setup: { href: "/settings/models#providers", where: "Settings › Models" },
  },
  {
    group: "voice",
    flags: ["voiceTalkLoopV1Enabled"],
    label: "Hands-free talk",
    detail: "Talk listens, sends what you say and reads the reply aloud.",
  },
  {
    group: "voice",
    flags: ["channelVoiceReplyV1Enabled", "channelVoiceInboundV1Enabled"],
    label: "Voice replies and incoming voice messages",
    detail: "On messaging channels set up for audio.",
  },
  {
    group: "memory",
    flags: ["memoryCorpusRecallV1Enabled"],
    label: "Memory library search",
    detail: "Lets Chat search your memory library.",
  },
  {
    group: "learning",
    flags: ["learnedSkillsAutoActivateV1Enabled"],
    label: "Switch on learned skills automatically",
    detail: "Each skill passes the safety checks first, and Chat offers Undo.",
  },
  {
    group: "learning",
    flags: ["learnedMemoryAutoSaveV1Enabled"],
    label: "Save ordinary facts automatically",
    detail: "From your own private chats. Personal details ask first, and Chat offers Undo.",
  },
  {
    group: "automation",
    flags: ["inboundTriggersV1Enabled"],
    label: "Inbound triggers",
    detail: "Signed webhooks and Gmail labels start reviewed jobs.",
  },
  {
    group: "computer_use",
    flags: ["browserErrandsEnabled"],
    label: "Browser errands",
    detail: "Uses its own Chrome window with your logins, and asks before spending or sending.",
  },
  {
    group: "computer_use",
    flags: ["desktopErrandsV1Enabled"],
    label: "Desktop errands",
    detail: "Off unless you choose it.",
    setup: { href: "/settings/safety#desktop-errands", where: "Settings › Safety › Errands and files" },
  },
];

const CHOICE_BY_FLAG = new Map(firstRunFeatureChoices().map((choice) => [choice.flag, choice]));

/** With Customize open, a row that covers several features becomes one row per feature. */
function visibleRows(customize: boolean): FeatureRow[] {
  if (!customize) return [...FIRST_RUN_FEATURE_ROWS];
  return FIRST_RUN_FEATURE_ROWS.flatMap((row) =>
    row.flags.length === 1
      ? [row]
      : row.flags.map((flag) => ({
          group: row.group,
          flags: [flag],
          label: CHOICE_BY_FLAG.get(flag)?.label ?? flag,
          detail: CHOICE_BY_FLAG.get(flag)?.description ?? "",
        })),
  );
}

/** First run's "Choose what's on": the new features with their recommended choices, applied in one approval. */
export function FirstRunFeatures({
  onDone,
  onMemorySearchRequested,
  onOpen,
}: {
  onDone: (choice: FirstRunFeaturesChoice) => void;
  /**
   * The operator asked for finding memories by meaning, so its model needs downloading once that is saved. Told on
   * asking, because an approval can be given after this step has closed, when nothing here is left to notice it.
   */
  onMemorySearchRequested: () => void;
  onOpen: (href: string) => void;
}) {
  // A save can finish after the operator moved to another step; it must not pull them back to Safety then.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const governed = useFirstRunFeatures(() => {
    if (mounted.current) onDone("applied");
  });
  const [customize, setCustomize] = useState(false);
  const { ready, current, draft } = governed;
  const values = decodeFeatureChoices(draft.value);
  const changes = changedFeatureChoices(draft.value, current);
  const changed = Object.keys(changes).length;
  const apply = () => {
    if (changes[MEMORY_SEARCH_CHOICE]) onMemorySearchRequested();
    void governed.save();
  };
  const setRow = (row: FeatureRow, enabled: boolean) => {
    governed.clearNotice();
    const next: FeatureChoices = { ...values };
    for (const flag of row.flags) if (typeof next[flag] === "boolean") next[flag] = enabled;
    draft.setValue(encodeFeatureChoices(next));
  };
  const memoryReported = Boolean(governed.settings.data?.memory?.embeddings);
  const rows = visibleRows(customize).filter((row) => row.flags.some((flag) => typeof values[flag] === "boolean"));
  // Locked while a change is being applied, waits for approval (its own or an earlier one) or is unconfirmed: skipping
  // or keeping then would misreport it.
  const settling = governed.locked || Boolean(governed.waiting);
  const skip = (
    <Button
      disabled={settling}
      onClick={() => {
        draft.discard();
        onDone("skipped");
      }}
    >
      Skip for now
    </Button>
  );
  return (
    <section id="features" aria-labelledby="first-run-features-title" className="space-y-3">
      <h2 id="first-run-features-title" className="text-lg font-semibold text-fg">
        Choose what's on
      </h2>
      <p id="first-run-features-note" className="text-sm text-fg-secondary">
        Your current choices are shown; a new install starts with the recommended ones. Change any of them now or later
        in Settings › Advanced › Features. Everything here still follows your approval rule.
      </p>
      <GovernedSettingLoadState
        governed={governed}
        loading="Loading your features…"
        incomplete="GoatCitadel did not report these features. Try again, or update GoatCitadel before choosing."
      />
      {ready ? (
        <>
          {FIRST_RUN_FEATURE_GROUPS.map((group) => {
            const groupRows = rows.filter((row) => row.group === group.id);
            const memorySearch = group.id === "memory" && memoryReported;
            if (!groupRows.length && !memorySearch) return null;
            return (
              <div key={group.id} role="group" aria-labelledby={`first-run-group-${group.id}`}>
                <h3 id={`first-run-group-${group.id}`} className="mt-3 text-sm font-semibold text-fg-secondary">
                  {group.label}
                </h3>
                <ul className="divide-y divide-line-subtle">
                  {memorySearch ? (
                    <FirstRunMemorySearchRow
                      saved={decodeFeatureChoices(current).memorySearch === true}
                      checked={values.memorySearch}
                      disabled={governed.locked && !governed.busy}
                      pending={governed.busy}
                      onCheckedChange={(enabled) => {
                        governed.clearNotice();
                        draft.setValue(encodeFeatureChoices({ ...values, memorySearch: enabled }));
                      }}
                      onOpen={onOpen}
                    />
                  ) : null}
                  {groupRows.map((row) => {
                    const known = row.flags.filter((flag) => typeof values[flag] === "boolean");
                    const checked = known.every((flag) => values[flag]);
                    const id = `first-run-feature-${row.flags.join("-")}`;
                    return (
                      <li key={row.flags.join(",")} className="flex items-start gap-3 py-2">
                        <div className="min-w-0 flex-1">
                          <p className="text-sm text-fg">{row.label}</p>
                          <p id={id} className="mt-0.5 break-words text-xs text-fg-secondary">
                            {row.detail}
                            {row.setup ? (
                              <>
                                {" "}
                                <button
                                  type="button"
                                  className="font-medium text-accent hover:underline"
                                  onClick={() => onOpen(row.setup!.href)}
                                >
                                  Set up now
                                </button>{" "}
                                or later in {row.setup.where}.
                              </>
                            ) : null}
                          </p>
                        </div>
                        <Switch
                          label={row.label}
                          checked={checked}
                          onText=""
                          offText=""
                          disabled={governed.locked && !governed.busy}
                          pending={governed.busy}
                          describedBy={id}
                          onCheckedChange={(enabled) => setRow(row, enabled)}
                        />
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
          <Button size="sm" variant="ghost" aria-expanded={customize} onClick={() => setCustomize((open) => !open)}>
            {customize ? "Show fewer rows" : "Customize each feature"}
          </Button>
          <GovernedSettingDraftState
            governed={governed}
            unsaved={changed ? `${changed} unsaved ${changed === 1 ? "change" : "changes"}` : ""}
            currentLabel="your saved choices"
          />
          <div className="flex flex-wrap items-center gap-2">
            {changed ? (
              <Button variant="primary" disabled={!governed.canSave} onClick={apply}>
                {governed.busy ? "Applying…" : `Apply ${changed} ${changed === 1 ? "change" : "changes"}`}
              </Button>
            ) : (
              <Button variant="primary" disabled={settling} onClick={() => onDone("kept")}>
                Keep these choices
              </Button>
            )}
            {skip}
            <span className="text-xs text-fg-muted">One approval covers every change.</span>
          </div>
        </>
      ) : (
        // Skip writes nothing, so it stays available when the features cannot be read; Finish needs this step.
        <div className="flex flex-wrap items-center gap-2">{skip}</div>
      )}
      <GovernedSettingChangeStatus
        governed={governed}
        owner="first-run-features"
        recoveryLabel="Inspect your feature choices"
      />
    </section>
  );
}
