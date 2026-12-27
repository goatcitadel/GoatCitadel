import { useCockpitRoute } from "../../app/use-cockpit-route";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchCostSummary } from "@goatcitadel/mission-control-shared/api/system";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import {
  projectProviderCostRows,
  projectUsageCostSummary,
} from "@goatcitadel/mission-control-shared/content/cost-summary";
import { formatAbsoluteTime, plural } from "@goatcitadel/mission-control-shared/content/format";
import { queryKeys } from "../../data/query-keys";
import { uncheckedModelCallsKey } from "../../data/use-unchecked-model-calls";
import { useGovernedSettingsQuery } from "../settings/governed-settings-query";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { SpendAttempts } from "./SpendAttempts";
import { SpendCallsToCheck } from "./SpendCallsToCheck";
import { BUDGET_MODE } from "./system-vocabulary";
import { SpendDailyChart } from "./SpendDailyChart";
import { AreaHeader } from "../../ui/AreaHeader";
import { PageRefresh } from "../../ui/PageRefresh";
import { AREA_PAGE } from "../../ui/area-layout";
import { MetricList } from "../../ui/MetricList";
import { Section } from "../../ui/Section";
import { SpendObservedModels } from "./SpendObservedModels";

export function SpendOverview() {
  const { activeWorkspaceId, activeCitadelId } = useUiPreferences();
  const location = useCockpitRoute();
  const costParameters = new URLSearchParams(location.search);
  costParameters.set("workspaceId", activeWorkspaceId ?? "default");
  if (activeCitadelId) costParameters.set("citadelId", activeCitadelId);
  costParameters.delete("shell");
  costParameters.delete("shellScope");
  const detailsHref = "/system/spend/details?" + costParameters + location.hash;
  const costs = useQuery({
    queryKey: queryKeys.costs(),
    queryFn: () => fetchCostSummary("day"),
    refetchInterval: 60_000,
  });
  const client = useQueryClient();
  const refresh = () => {
    void costs.refetch();
    void client.invalidateQueries({ queryKey: uncheckedModelCallsKey(activeWorkspaceId ?? "default") });
    void client.invalidateQueries({ queryKey: queryKeys.spendAttempts(activeWorkspaceId ?? "default") });
  };
  const settings = useGovernedSettingsQuery();
  const summary = costs.data;
  const projection = summary ? projectUsageCostSummary(summary) : null;
  const providers = summary ? projectProviderCostRows(summary) : [];
  const missingTokenDays = projection?.tokenCoverage.missingGroups ?? 0;
  const dates = summary ? [Date.parse(summary.from), Date.parse(summary.to)] : [];
  const period =
    dates.length === 2 && dates.every(Number.isFinite)
      ? `${formatAbsoluteTime(dates[0])} – ${formatAbsoluteTime(dates[1])} (local time)`
      : "Latest seven days";

  return (
    <section className={AREA_PAGE}>
      <AreaHeader
        title="Spend"
        description="Usage and known cost for the latest seven days."
        actions={<PageRefresh live={!costs.isError} busy={costs.isFetching} onRefresh={refresh} />}
      >
        {summary ? <p className="mt-1 text-xs text-fg-muted">Grouped by day (UTC) · {period} · currency USD</p> : null}
      </AreaHeader>

      {costs.isLoading ? (
        <p role="status" className="text-sm text-fg-muted">
          Loading usage and cost…
        </p>
      ) : null}
      {costs.isError ? (
        <EmptyState
          tone="error"
          title="Spend unavailable"
          description={describeApiError(costs.error).summary}
          action={<Button onClick={() => void costs.refetch()}>Try again</Button>}
        />
      ) : null}
      {summary && projection && !costs.isError ? (
        <>
          <div className="grid gap-3">
            <p className="text-sm text-fg">{projection.coverageDescription}</p>
            <MetricList
              label="Spend totals"
              items={[
                { term: "Known cost", value: projection.costLabel },
                { term: "Recorded tokens", value: projection.tokenLabel },
              ]}
            />
            <details className="text-xs text-fg-muted">
              <summary className="min-h-6 cursor-pointer font-medium text-fg-secondary">How this is counted</summary>
              <div className="mt-1 space-y-1">
                {missingTokenDays > 0 ? (
                  <p className="text-xs text-fg-muted">
                    {`Token counts are missing or partial for ${plural(missingTokenDays, "day")}, so the token total is a lower bound.`}
                  </p>
                ) : null}
                <p className="text-xs text-fg-muted">
                  Accounted cost may combine provider-reported amounts and GoatCitadel pricing estimates. Complete
                  coverage means all costs were accounted; it does not make an estimate a measured bill.
                </p>
              </div>
            </details>
          </div>
        </>
      ) : null}
      {/* Stays through a failed refresh of the totals, so a note being written here isn't lost. */}
      <SpendCallsToCheck key={activeWorkspaceId ?? "default"} workspaceId={activeWorkspaceId ?? "default"} />
      {summary && projection && !costs.isError ? (
        <>
          <Section
            title="Cost by day (UTC)"
            description="Bars show cost in USD recorded in UTC day buckets. The period above uses local time; these aggregates cannot be rebucketed into local days. “At least” marks a lower bound."
          >
            <SpendDailyChart summary={summary} />
          </Section>

          <SpendAttempts
            key={activeWorkspaceId ?? "default"}
            workspaceId={activeWorkspaceId ?? "default"}
            from={summary.from}
            to={summary.to}
          />

          <Section
            title="Provider attribution"
            description="Daily records identify providers and observed models. The API does not supply per-model cost totals."
          >
            {providers.length ? (
              <ul className="divide-y divide-line-subtle">
                {providers.map((provider) => (
                  <li key={provider.providerKey} className="py-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3 className="break-words text-sm font-semibold text-fg">{provider.label}</h3>
                        <p className="text-xs text-fg-muted">{plural(provider.tokenTotal, "recorded token")}</p>
                      </div>
                      <strong className="text-sm tabular-nums text-fg">{provider.costLabel}</strong>
                    </div>
                    <SpendObservedModels providerKey={provider.providerKey} models={provider.models} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-fg-muted">No provider segments were returned for this period.</p>
            )}
          </Section>

          <Section title="Budget settings">
            <p className="text-sm text-fg-secondary">
              {"Budget preference: "}
              <strong className="text-fg">
                {settings.data && !settings.isError
                  ? (BUDGET_MODE[settings.data.budgetMode] ?? "Unrecognized mode")
                  : "Unavailable"}
              </strong>
            </p>
            {settings.isError ? (
              <p role="alert" className="mt-2 text-xs text-status-failed">
                {describeApiError(settings.error).summary}
              </p>
            ) : null}
            <p className="mt-2 text-xs text-fg-muted">
              The mode is not a spend limit. The daily cap covers paid automatic background calls. Your daily spending
              limit, if you set one, covers all paid model calls.
            </p>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2 text-sm font-medium">
              <NativeOwnerLink scope="installation-budget" href="/settings/safety#budget-mode">
                Review budget preference
              </NativeOwnerLink>
              <NativeOwnerLink scope="daily-spending-limit" href="/settings/safety#daily-spending-limit">
                Review daily spending limit
              </NativeOwnerLink>
              <NativeOwnerLink scope="automatic-background-budget" href="/settings/safety#automatic-background-budget">
                Review automatic background budget
              </NativeOwnerLink>
            </div>
          </Section>

          <Section
            title="More cost detail"
            description="Detailed coverage and per-provider records are on the spend details page."
          >
            <NativeOwnerLink
              className="inline-block text-sm font-medium text-accent underline-offset-2 hover:underline"
              href={detailsHref}
              scope="installation-costs"
            >
              Open spend details
            </NativeOwnerLink>
          </Section>
        </>
      ) : null}
    </section>
  );
}
