import { FeaturePreferenceReviewControl } from "./FeaturePreferenceReviewControl";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { ChangePlanRecord } from "@goatcitadel/contracts";
import { fetchSettings } from "@goatcitadel/mission-control-shared/api/client";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { Button } from "../../ui/Button";
import { DisclosureSummary } from "../../ui/DisclosureSummary";
import { GovernedSwitchRow } from "./GovernedSwitchRow";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";
import {
  FEATURE_SWITCHES,
  FEATURE_SWITCHES_ANCHOR,
  isFeatureSwitchHash,
  type FeatureSwitchDefinition,
  type FeatureSwitchFlag,
} from "./feature-switches";
import { MORE_FEATURES, SHOWN_FEATURE_GROUPS } from "./feature-switch-groups";

/**
 * Brings the switch a "Turn it on" link names into view, once per link and only after the settings read has filled the
 * rows, so nothing above it moves afterwards. Returns the row to mark for the cockpit's page scroller, which would
 * otherwise put a page back to its earlier position.
 */
function useLinkedSwitch(rowsFilled: boolean): string | undefined {
  const { hash } = useCockpitRoute();
  const id = hash.replace(/^#/u, "");
  // The section's own address is the top of the page, where a page already opens.
  const linked = id !== FEATURE_SWITCHES_ANCHOR && isFeatureSwitchHash(id) ? id : undefined;
  const aligned = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!linked) aligned.current = undefined;
    if (!linked || !rowsFilled || aligned.current === linked) return;
    aligned.current = linked;
    const row = document.getElementById(linked);
    // A link to a feature in the closed group opens that group.
    const group = row?.closest("details");
    if (group) group.open = true;
    row?.scrollIntoView?.({ block: "start" });
  }, [linked, rowsFilled]);
  return rowsFilled ? linked : undefined;
}

type ReportUnsettled = (flag: FeatureSwitchFlag, unsettled: boolean) => void;

/** How many switches have a change that is waiting or unconfirmed, so a closed group can say so on its own line. */
function useUnsettledCount(): [number, ReportUnsettled] {
  const [flags, setFlags] = useState<ReadonlySet<FeatureSwitchFlag>>(new Set());
  const report = useCallback<ReportUnsettled>((flag, unsettled) => {
    setFlags((held) => {
      if (held.has(flag) === unsettled) return held;
      return new Set(unsettled ? [...held, flag] : [...held].filter((entry) => entry !== flag));
    });
  }, []);
  return [flags.size, report];
}

/** Settings › Advanced › Features: installation-wide features and governed upgrade decisions. */
export function FeatureSwitchesSettings() {
  const settings = useQuery({
    queryKey: ["system", "settings-feature-switches"],
    queryFn: fetchSettings,
    refetchInterval: 60_000,
  });
  const linked = useLinkedSwitch(settings.data !== undefined || settings.isError);
  const [unsettled, reportUnsettled] = useUnsettledCount();
  const rows = (features: readonly FeatureSwitchDefinition[], onUnsettled?: ReportUnsettled) =>
    features.map((definition) => (
      <FeatureSwitchControl
        key={definition.flag}
        definition={definition}
        settings={settings}
        onUnsettled={onUnsettled}
      />
    ));
  return (
    <section
      id={FEATURE_SWITCHES_ANCHOR}
      aria-labelledby="feature-switches-title"
      data-cockpit-scroll-target={linked}
      className="mt-4"
    >
      {/* The selected tab already names this section on screen. */}
      <h3 id="feature-switches-title" className="sr-only">
        Features
      </h3>
      <p className="max-w-2xl text-sm text-fg-secondary">
        Each switch turns a feature on or off for the whole installation as soon as you flip it. GoatCitadel asks for
        your approval first, unless you&apos;ve chosen to apply Settings changes without asking.
      </p>
      {settings.isError ||
      (settings.data && FEATURE_SWITCHES.some((item) => typeof settings.data.features?.[item.flag] !== "boolean")) ? (
        <Button size="sm" className="mt-3" disabled={settings.isFetching} onClick={() => void settings.refetch()}>
          Try again
        </Button>
      ) : null}
      {settings.data?.featurePreferences?.upgradeReview.length ? (
        <FeaturePreferenceReviewControl settings={settings} flags={settings.data.featurePreferences.upgradeReview} />
      ) : null}
      {SHOWN_FEATURE_GROUPS.map((group) => (
        <section
          key={group.id}
          aria-labelledby={`feature-group-${group.id}`}
          className="mt-4 border-t border-line-subtle pt-4"
        >
          <h3 id={`feature-group-${group.id}`} className="text-md font-semibold text-fg">
            {group.label}
          </h3>
          {rows(group.features)}
        </section>
      ))}
      <details className="mt-4 border-t border-line-subtle pt-4">
        <DisclosureSummary className="cursor-pointer text-md font-semibold text-fg">
          More features ({MORE_FEATURES.length})
          {unsettled ? <span className="text-sm text-status-waiting"> · {unsettled} waiting</span> : null}
          <span className="mt-1 block text-sm font-normal text-fg-secondary">
            Switches for features used in Chat, Capabilities, Library, Work, System and Settings.
          </span>
        </DisclosureSummary>
        {rows(MORE_FEATURES, reportUnsettled)}
      </details>
    </section>
  );
}

export function FeatureSwitchControl({
  definition,
  settings: query,
  onUnsettled,
}: {
  definition: FeatureSwitchDefinition;
  settings: UseQueryResult<RuntimeSettingsResponse>;
  onUnsettled?: ReportUnsettled;
}) {
  const { flag, label, description, anchor, usedIn, setup } = definition;
  const governed = useGovernedRuntimeSetting<boolean>({
    settings: query,
    draftKey: `features:system:${flag}`,
    draftLabel: label,
    recovery: { path: "/settings/advanced", anchor },
    read: (settings) => {
      const value = settings.features?.[flag];
      return typeof value === "boolean" ? value : undefined;
    },
    fallback: false,
    patch: (value) => ({ features: { [flag]: value } }),
    operation: "feature_flag",
    // Only a plan for this exact flag and value settles this draft.
    matchesPlan: (plan: ChangePlanRecord, submitted: boolean) =>
      plan.kind === "runtime_configuration" &&
      plan.request.kind === "runtime_configuration" &&
      plan.request.change.operation === "feature_flag" &&
      plan.request.change.flag === flag &&
      plan.request.change.enabled === submitted &&
      plan.target.ownerId === "runtime_settings",
    copy: {
      staleDraft:
        "Settings changed. Your draft started from an older version. Review the current setting, then apply your draft to the latest version before retrying.",
      changedElsewhere: "Settings changed elsewhere. Your draft is preserved for review.",
      saved: "Setting saved.",
    },
  });
  const unsettled = Boolean(governed.visitChange?.blocking || governed.waiting || governed.outcomeUncertain);
  useEffect(() => onUnsettled?.(flag, unsettled), [flag, onUnsettled, unsettled]);
  return (
    <GovernedSwitchRow
      governed={governed}
      label={label}
      description={description}
      anchor={anchor}
      owner="feature-switch"
      details={{ flag, usedIn, setup }}
      inList
      tryAgain={false}
    />
  );
}
