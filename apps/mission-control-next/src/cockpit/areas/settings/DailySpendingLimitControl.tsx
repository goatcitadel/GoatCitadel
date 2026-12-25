import type { UseQueryResult } from "@tanstack/react-query";
import type { DailySpendingStatus } from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { formatClockTime, formatMoney } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { formatExactCap, isValidCap } from "./AutomaticBackgroundBudgetControl";
import {
  GovernedSettingChangeStatus,
  GovernedSettingDraftState,
  GovernedSettingLoadState,
} from "./GovernedSettingParts";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";

/** An empty box is a choice: no limit. */
const toLimit = (value: string) => (value.trim() ? Number(value) : null);
const isValidLimit = (value: string) => !value.trim() || (/^[\d.eE+-]+$/.test(value.trim()) && isValidCap(value));

export function DailySpendingLimitControl({ settings }: { settings: UseQueryResult<RuntimeSettingsResponse> }) {
  const governed = useGovernedRuntimeSetting<string>({
    settings,
    draftKey: "budget:system:daily-spending-limit",
    draftLabel: "Daily spending limit",
    recovery: { path: "/settings/safety", anchor: "daily-spending-limit" },
    read: ({ dailyUsdLimit: limit }) =>
      limit === null
        ? ""
        : typeof limit === "number" && Number.isFinite(limit) && limit >= 0
          ? String(limit)
          : undefined,
    fallback: "",
    isValid: isValidLimit,
    normalize: (value) => String(toLimit(value) ?? ""),
    patch: (value) => ({ dailyUsdLimit: toLimit(value) }),
    operation: "daily_spending_limit",
    matchesPlan: (plan, submitted) =>
      plan.kind === "runtime_configuration" &&
      plan.request.kind === "runtime_configuration" &&
      plan.target.ownerId === "runtime_settings" &&
      plan.target.resourceId === "daily_spending_limit" &&
      plan.request.change.operation === "daily_spending_limit" &&
      plan.request.change.limitUsd === toLimit(submitted),
    copy: {
      saved: "Daily spending limit saved.",
      staleDraft: "The daily spending limit changed. Review the updated amount before saving.",
      changedElsewhere: "The daily spending limit changed elsewhere. Your draft is available for review.",
    },
  });
  const today = settings.data?.dailySpending;
  const draft = governed.draft.value;
  return (
    <section
      id="daily-spending-limit"
      tabIndex={-1}
      aria-labelledby="daily-spending-limit-title"
      className="mt-4 border-t border-line-subtle pt-4"
    >
      <h3 id="daily-spending-limit-title" className="text-md font-semibold text-fg">
        Daily spending limit
      </h3>
      <p className="mt-1 text-sm text-fg-secondary">
        No paid model calls start after today's cost reaches this amount. Subscriptions and local models keep working.
      </p>
      {today ? (
        <TodaysSpending today={today} />
      ) : settings.data ? (
        <p className="mt-2 text-sm text-fg-muted">Today's cost is unavailable.</p>
      ) : null}
      <GovernedSettingLoadState
        governed={governed}
        loading="Loading daily spending limit…"
        incomplete="The daily spending limit is unavailable. Refresh Settings to try again."
      />
      {governed.ready ? (
        <>
          <div className="mt-3 max-w-sm">
            <Field
              label="Limit in US dollars"
              help="Leave empty for no limit."
              error={
                governed.draft.isDirty && !isValidLimit(draft)
                  ? "Enter an amount of zero or more, or leave it empty."
                  : undefined
              }
            >
              {(props) => (
                // Not a number input: that one reports unreadable text as empty, which here means "no limit".
                <input
                  {...props}
                  className={cockpitInputClass}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  value={draft}
                  onChange={(event) => {
                    governed.clearNotice();
                    governed.draft.setValue(event.currentTarget.value);
                  }}
                  disabled={governed.locked}
                />
              )}
            </Field>
          </div>
          <GovernedSettingDraftState
            governed={governed}
            unsaved="Unsaved daily spending limit"
            currentLabel={governed.current ? formatExactCap(Number(governed.current)) : "no limit"}
          />
          <Button variant="primary" className="mt-3" disabled={!governed.canSave} onClick={() => void governed.save()}>
            {governed.busy ? "Saving…" : "Save limit"}
          </Button>
        </>
      ) : null}
      <GovernedSettingChangeStatus
        governed={governed}
        owner="daily-spending-limit"
        recoveryLabel="Inspect daily spending limit activity"
      />
    </section>
  );
}

function TodaysSpending({ today }: { today: DailySpendingStatus }) {
  const { limitUsd, spentUsd, unpricedCalls, resetsAt } = today;
  return (
    <div className="mt-3 space-y-1 break-words text-sm text-fg-secondary">
      <p>
        Today: {formatMoney(spentUsd)} · starts again at {formatClockTime(resetsAt)}
      </p>
      {limitUsd !== null && spentUsd >= limitUsd ? (
        <p className="text-status-waiting">The limit is reached, so paid model calls are stopped.</p>
      ) : null}
      {unpricedCalls > 0 ? (
        <p>
          {unpricedCalls === 1
            ? "1 call today has no known price and is not counted."
            : `${unpricedCalls} calls today have no known price and are not counted.`}
        </p>
      ) : null}
      <p>Live voice with OpenAI is not counted{unpricedCalls > 0 ? " either" : ""}.</p>
    </div>
  );
}
