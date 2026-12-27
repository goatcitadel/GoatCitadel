import { useRef } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { formatMoney, plural } from "@goatcitadel/mission-control-shared/content/format";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useModelLabel } from "../../data/use-model-label";
import { CALLS_TO_CHECK_HREF, useUncheckedModelCallCount } from "../../data/use-unchecked-model-calls";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { cockpitInputClass } from "../../ui/input-class";
import { AutomaticWorkControl } from "./AutomaticWorkControl";
import {
  GovernedSettingChangeStatus,
  GovernedSettingDraftState,
  GovernedSettingLoadState,
} from "./GovernedSettingParts";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";

// Keep the current cap exact when comparing a draft with the Gateway approval summary.
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 20 });
export const formatExactCap = (amount: number) => (amount > 0 && amount < 1e-20 ? `$${amount}` : usd.format(amount));

export function isValidCap(value: string) {
  const amount = Number(value);
  if (!value.trim() || !Number.isFinite(amount) || amount < 0) return false;
  // A nonzero mantissa can underflow to zero when entered with an exponent.
  return amount !== 0 || !/[1-9]/.test(value.split(/[eE]/, 1)[0] ?? "");
}

const reasons: Record<string, string> = {
  autonomy_disabled: "Automatic work is paused.",
  provider_unavailable: "Choose a model for background work in Settings › Models.",
  background_budget_exhausted: "Today's background allowance is used or reserved. Eligible local models can still run.",
  installation_budget_exhausted: "The installation's daily spending limit has been reached.",
  pricing_unavailable: "Choose a background model with a known price in Settings › Models.",
};

/**
 * A call with an unknown outcome keeps its share of the budget until the operator says it never went out. `onRead` runs
 * when a failed read worked at last, because the button that asked for it then leaves the page.
 */
function CallsToCheck({ onRead }: { onRead: () => void }) {
  const { activeWorkspaceId } = useUiPreferences();
  const calls = useUncheckedModelCallCount(activeWorkspaceId ?? "default");
  const readAgain = async () => {
    if ((await calls.refetch()).isSuccess) onRead();
  };
  if (calls.isError) {
    return (
      <div className="mt-3 space-y-2 text-sm text-fg-secondary">
        <p>
          GoatCitadel couldn't read whether model calls in this workspace need checking.{" "}
          {describeApiError(calls.error).summary}
        </p>
        <Button size="sm" loading={calls.isFetching} onClick={() => void readAgain()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!calls.data) return null;
  return (
    <div className="mt-3 space-y-1 text-sm text-fg-secondary">
      <p>
        {plural(calls.data, "model call")} in this workspace {calls.data === 1 ? "needs" : "need"} checking. Budget held
        for a call is released once you say it never reached the provider.
      </p>
      <NativeOwnerLink
        href={CALLS_TO_CHECK_HREF}
        scope="automatic-background-budget"
        className="inline-flex items-center max-sm:min-h-11"
      >
        Check calls in System › Spend
      </NativeOwnerLink>
    </div>
  );
}

/** Whether GoatCitadel does automatic work, then what that work may spend. */
export function AutomaticBackgroundBudgetControl({ settings }: { settings: UseQueryResult<RuntimeSettingsResponse> }) {
  return (
    <>
      <AutomaticWorkControl settings={settings} />
      <BackgroundBudget settings={settings} />
    </>
  );
}

function BackgroundBudget({ settings }: { settings: UseQueryResult<RuntimeSettingsResponse> }) {
  const governed = useGovernedRuntimeSetting<string>({
    settings,
    draftKey: "budget:system:automatic-background",
    draftLabel: "Automatic background budget",
    recovery: { path: "/settings/safety", anchor: "automatic-background-budget" },
    read: ({ automaticBackgroundUsdCap: cap }) =>
      typeof cap === "number" && Number.isFinite(cap) && cap >= 0 ? String(cap) : undefined,
    fallback: "",
    isValid: isValidCap,
    normalize: (value) => String(Number(value)),
    patch: (value) => ({ automaticBackgroundUsdCap: Number(value) }),
    operation: "automatic_background_budget",
    matchesPlan: (plan, submitted) =>
      plan.kind === "runtime_configuration" &&
      plan.request.kind === "runtime_configuration" &&
      plan.target.ownerId === "runtime_settings" &&
      plan.target.resourceId === "automatic_background_budget" &&
      plan.request.change.operation === "automatic_background_budget" &&
      plan.request.change.limitUsd === Number(submitted),
    copy: {
      saved: "Automatic background budget saved.",
      staleDraft: "The spending limit changed. Review the updated amount before saving.",
      changedElsewhere: "The spending limit changed elsewhere. Your draft is available for review.",
    },
  });
  const stats = settings.data?.automaticBackground;
  const modelLabel = useModelLabel(stats?.model?.providerId, stats?.model?.model, Boolean(stats?.model), {
    showIdWhenUnnamed: false,
  });
  const draft = governed.draft.value;
  const section = useRef<HTMLElement>(null);
  return (
    <section
      ref={section}
      id="automatic-background-budget"
      tabIndex={-1}
      aria-labelledby="automatic-background-budget-title"
      className="mt-4 border-t border-line-subtle pt-4"
    >
      <h3 id="automatic-background-budget-title" className="text-md font-semibold text-fg">
        Automatic background budget
      </h3>
      <p className="mt-1 text-sm text-fg-secondary">
        Limit what GoatCitadel can use on automatic background model calls each UTC day. The daily spending limit above
        also applies. Learning on a ChatGPT or Claude subscription counts here at API prices and uses your plan's
        limits.
      </p>
      {stats ? (
        <div className="mt-3 space-y-1 break-words text-sm text-fg-secondary">
          <p>
            {stats.utcDay} UTC · {formatMoney(stats.spentUsd)} used · {formatMoney(stats.reservedUsd)} reserved for{" "}
            {stats.pendingCount} pending {stats.pendingCount === 1 ? "call" : "calls"}
          </p>
          <p>Effective daily limit {formatMoney(stats.limitUsd)}</p>
          {stats.model ? (
            <>
              <p>Background model · {modelLabel}</p>
              <TechnicalDetails>
                <code className="break-all">
                  {stats.model.providerId} / {stats.model.model}
                </code>
              </TechnicalDetails>
            </>
          ) : null}
          {stats.limitUsd === 0 ? (
            <p>Paid and subscription background calls are off.</p>
          ) : stats.reason ? (
            <p>{reasons[stats.reason] ?? "Background work needs attention."}</p>
          ) : null}
          <NativeOwnerLink
            href="/settings/models"
            scope="automatic-background-budget"
            className="inline-flex items-center max-sm:min-h-11"
          >
            Open model settings
          </NativeOwnerLink>
        </div>
      ) : settings.data ? (
        <p className="mt-2 text-sm text-fg-muted">Today's background usage is unavailable.</p>
      ) : null}
      <CallsToCheck onRead={() => section.current?.focus()} />
      <GovernedSettingLoadState
        governed={governed}
        loading="Loading spending limit…"
        incomplete="The spending limit is unavailable. Refresh Settings to try again."
      />
      {governed.ready ? (
        <>
          <div className="mt-3 max-w-sm">
            <Field
              label="Daily cap in US dollars"
              help="Set zero to stop paid and subscription background calls. Eligible local models remain available."
              error={governed.draft.isDirty && !isValidCap(draft) ? "Enter an amount of zero or more." : undefined}
            >
              {(props) => (
                <input
                  {...props}
                  className={cockpitInputClass}
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="any"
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
            unsaved="Unsaved spending limit"
            currentLabel={formatExactCap(Number(governed.current))}
          />
          <Button variant="primary" className="mt-3" disabled={!governed.canSave} onClick={() => void governed.save()}>
            {governed.busy ? "Saving…" : "Save daily cap"}
          </Button>
        </>
      ) : null}
      <GovernedSettingChangeStatus
        governed={governed}
        owner="automatic-background-budget"
        recoveryLabel="Inspect spending limit activity"
      />
    </section>
  );
}
