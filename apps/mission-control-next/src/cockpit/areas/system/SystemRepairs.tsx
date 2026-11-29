import { useQuery } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, Hand, RefreshCw, ShieldCheck, Wand2, type LucideIcon } from "lucide-react";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { fetchRuntimeRepairs } from "@goatcitadel/mission-control-shared/api/runtime-repairs";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { EmptyState } from "../../ui/EmptyState";
import { MetricList } from "../../ui/MetricList";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { Section } from "../../ui/Section";
import { StatusBadge } from "../../ui/StatusBadge";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { TimeText } from "../../ui/TimeText";
import {
  buildRepairsPage,
  type PresentedRepairCheck,
  type PresentedRepairFinding,
  type RepairBadgeKind,
} from "./repairs-page-model";
import { RepairsAutomaticControl } from "./RepairsAutomaticControl";
import { RepairsDesktopRestarts } from "./RepairsDesktopRestarts";

/** The sweep checks every 5 minutes; refreshing every minute shows a new check soon after it lands. */
const REFRESH_INTERVAL_MS = 60_000;

const BADGE_ICONS: Readonly<Record<Exclude<RepairBadgeKind, "cleared">, LucideIcon>> = {
  automatic: Wand2,
  automatic_off: Wand2,
  repaired: CircleCheck,
  manual: Hand,
  proposed: ShieldCheck,
  report: Hand,
};

/**
 * Runtime Repair Sweep (docs/RUNTIME_REPAIR_SWEEP.md). Repairs happen in GoatCitadel's own checks; this page lists
 * them and holds the governed automatic-repairs switch. Nothing here changes a run or approval.
 */
export function SystemRepairs() {
  const query = useQuery({
    queryKey: ["system", "runtime-repairs"],
    queryFn: fetchRuntimeRepairs,
    refetchInterval: REFRESH_INTERVAL_MS,
  });
  const page = query.data ? buildRepairsPage(query.data) : null;
  return (
    <section className={AREA_PAGE}>
      <AreaHeader
        title="Repairs"
        description="Stuck work GoatCitadel noticed, and what it fixed by itself."
        actions={
          <Button size="sm" disabled={query.isFetching} onClick={() => void query.refetch()}>
            <RefreshCw aria-hidden="true" className="size-4" /> Refresh repairs
          </Button>
        }
      >
        {page?.lastTickAt ? (
          <p className="mt-1 text-xs text-fg-muted">
            <TimeText value={page.lastTickAt} prefix="Checked" />
          </p>
        ) : null}
        {page?.settingsProblems.length ? (
          <div className="mt-2 text-sm text-status-failed">
            <p className="inline-flex items-center gap-1">
              <CircleAlert aria-hidden="true" className="size-4" />
              Some repair settings in the config file are invalid, so their defaults are in use.
            </p>
            <TechnicalDetails>
              <ul className="list-inside list-disc space-y-1 text-xs text-fg-secondary">
                {page.settingsProblems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            </TechnicalDetails>
          </div>
        ) : null}
      </AreaHeader>
      {query.isPending ? <p className="text-sm text-fg-muted">Loading repairs…</p> : null}
      {query.isRefetchError ? (
        <Callout tone="warning" announce={false}>
          Repairs couldn't refresh. Showing the last available results.
        </Callout>
      ) : null}
      {query.data ? <RepairsAutomaticControl status={query.data.automatic} /> : null}
      {query.isError && !page ? (
        <EmptyState
          tone="error"
          title="Repairs unavailable"
          description={describeApiError(query.error, "GoatCitadel didn't answer. Try again in a moment.").summary}
          action={<Button onClick={() => void query.refetch()}>Try again</Button>}
        />
      ) : null}
      {page?.state === "first_check_pending" ? (
        <>
          <EmptyState
            title="The first check hasn't run yet"
            description="It runs about a minute after GoatCitadel starts, then every 5 minutes."
          />
          {/* Right after the desktop app restarts GoatCitadel, the first check hasn't run, but the restart has. */}
          {page.desktopRestarts ? <RepairsDesktopRestarts restarts={page.desktopRestarts} /> : null}
        </>
      ) : null}
      {page?.state === "all_clear" ? (
        <>
          <EmptyState
            title="Nothing looks stuck"
            description="GoatCitadel checks every 5 minutes. Anything stuck shows up here, with a link to it."
          />
          {/* What cleared, including what was fixed automatically, stays listed after the last open finding goes. */}
          {page.cleared.length ? (
            <>
              <MetricList label="Repairs" items={page.metrics} />
              <ClearedSection cleared={page.cleared} />
            </>
          ) : null}
          {page.desktopRestarts ? <RepairsDesktopRestarts restarts={page.desktopRestarts} /> : null}
          <ChecksSection checks={page.checks} />
        </>
      ) : null}
      {page?.state === "findings" ? (
        <>
          <div className="space-y-3">
            <p className="text-base text-fg">{page.intro}</p>
            <MetricList label="Repairs" items={page.metrics} />
          </div>
          {page.open.length ? (
            <Section title="Open" description="Newest first.">
              <ul aria-label="Open problems" className="divide-y divide-line-subtle">
                {page.open.map((item) => (
                  <FindingRow key={item.findingId} item={item} />
                ))}
              </ul>
            </Section>
          ) : null}
          {page.cleared.length ? <ClearedSection cleared={page.cleared} /> : null}
          {page.desktopRestarts ? <RepairsDesktopRestarts restarts={page.desktopRestarts} /> : null}
          <ChecksSection checks={page.checks} />
        </>
      ) : null}
    </section>
  );
}

function FindingRow({ item, cleared = false }: { item: PresentedRepairFinding; cleared?: boolean }) {
  return (
    <li className="flex flex-wrap items-start gap-3 py-3">
      <div className="min-w-0 flex-1 space-y-1">
        <p className={cleared ? "text-sm text-fg-secondary" : "text-base text-fg"}>
          {cleared ? <CircleCheck aria-hidden="true" className="mr-1 inline size-4 text-status-done" /> : null}
          {item.summary}
        </p>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
          {item.badgeKind === "cleared" ? null : <StatusBadge status={item.badge} icon={BADGE_ICONS[item.badgeKind]} />}
          {item.detail ? <span>{item.detail}</span> : null}
          <TimeText value={item.firstSeenAt} prefix="First noticed" />
        </div>
        {item.repairNote ? <p className="text-sm text-fg-secondary">{item.repairNote}</p> : null}
        <TechnicalDetails>
          <dl className="space-y-1 text-xs">
            {item.technical.map(([term, value]) => (
              <div key={term} className="flex min-w-0 gap-3">
                <dt className="shrink-0 text-fg-muted">{term}</dt>
                <dd className="min-w-0 font-mono break-all text-fg-secondary">{value}</dd>
              </div>
            ))}
          </dl>
        </TechnicalDetails>
      </div>
      {item.link ? (
        <NativeOwnerLink
          href={item.link.href}
          scope="system-repairs"
          className="inline-flex min-h-8 items-center text-sm font-medium text-accent hover:underline"
        >
          {item.link.label}
        </NativeOwnerLink>
      ) : null}
    </li>
  );
}

function ClearedSection({ cleared }: { cleared: PresentedRepairFinding[] }) {
  return (
    <Section title="Cleared recently">
      <ul aria-label="Cleared problems" className="divide-y divide-line-subtle">
        {cleared.map((item) => (
          <FindingRow key={item.findingId} item={item} cleared />
        ))}
      </ul>
    </Section>
  );
}

function ChecksSection({ checks }: { checks: PresentedRepairCheck[] }) {
  return (
    <Section title="Checks" description="What GoatCitadel looks for on each check.">
      <ul aria-label="Checks" className="divide-y divide-line-subtle text-sm">
        {checks.map((check) => (
          <li key={check.label} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="text-fg">{check.label}</span>
            <span className={check.failed ? "inline-flex items-center gap-1 text-status-failed" : "text-fg-muted"}>
              {check.failed ? <CircleAlert aria-hidden="true" className="size-4" /> : null}
              {check.note}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}
