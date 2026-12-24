import { FileText, RefreshCw } from "lucide-react";
import { HeaderAction } from "../../ui/HeaderAction";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CuratorSkillStatusItem } from "@goatcitadel/contracts";
import {
  archiveCuratorSkill,
  fetchCuratorStatus,
  listCuratorArchived,
  runCurator,
} from "@goatcitadel/mission-control-shared/api/platform";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useSessionViewState } from "../../../hooks/use-session-view-state";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { RiskBadge } from "../../ui/RiskBadge";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { TimeText } from "../../ui/TimeText";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { curatorRecommendationLabel, skillStateLabel } from "./capability-vocabulary";
import { SKILLS_HREF, skillItemHref } from "../capabilities/skills/skill-links";
import { useLibraryOperation } from "./use-library-operation";
import { LIBRARY_SECTION_LABELS } from "./library-sections";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";

type Sort = "usage" | "score" | "name";
const SORTS: Record<Sort, { label: string; heading: string }> = {
  usage: { label: "Usage", heading: "Skills, most used first" },
  score: { label: "Score", heading: "Skills, highest score first" },
  name: { label: "Name", heading: "Skills, A to Z" },
};
type Outcome = { error: boolean; text: string };
const ARCHIVE_REASON = "manual archive from Mission Control";
// Flat, hairline-separated regions (DESIGN.md › Page anatomy).
const CARD =
  "grid min-w-0 grid-cols-1 content-start gap-3 border-t border-line-subtle pt-4 first:border-t-0 first:pt-0";

const humanize = curatorRecommendationLabel;
const validTime = (iso?: string): iso is string => Boolean(iso && Number.isFinite(Date.parse(iso)));
const statusOf = (item: CuratorSkillStatusItem) =>
  item.immune
    ? `Immune: ${item.immunityReason ?? "protected"}`
    : item.archived
      ? "Archived"
      : skillStateLabel(item.state);

function sortSkills(items: CuratorSkillStatusItem[], sort: Sort) {
  return [...items].sort((a, b) =>
    sort === "name"
      ? a.name.localeCompare(b.name)
      : sort === "score"
        ? b.score.mean - a.score.mean
        : b.usageCount - a.usageCount,
  );
}

/** Proposal-only skill grading. Archive is the only mutation and always needs review. */
export function LibraryCurator({ workspaceId }: { workspaceId: string }) {
  const route = useCockpitRoute();
  const selectedId = new URLSearchParams(route.search).get("skillId") ?? "";
  const operation = useLibraryOperation(JSON.stringify(["curator", workspaceId]));
  const [sort, setSort] = useSessionViewState<Sort>(operation.key + ":sort", "usage");
  const [outcome, setOutcome] = useSessionViewState<Outcome | undefined>(operation.key + ":outcome", undefined);
  const [review, setReview] = useSessionViewState<CuratorSkillStatusItem | undefined>(
    operation.key + ":review",
    undefined,
  );
  const [pending, setPending] = useSessionViewState<CuratorSkillStatusItem | undefined>(
    operation.key + ":pending",
    undefined,
  );
  const [busy, setBusy] = useState(false);
  const status = useQuery({
    queryKey: ["library", "curator", workspaceId, operation.identity],
    queryFn: () => fetchCuratorStatus(),
    staleTime: 0,
  });
  const archived = useQuery({
    queryKey: ["library", "curator-archived", workspaceId, operation.identity],
    queryFn: () => listCuratorArchived(),
    staleTime: 0,
  });
  const ranked = sortSkills(status.data?.items ?? [], sort);
  const selected = status.data?.items.find((item) => item.skillId === selectedId);
  const select = (skillId: string) => route.navigate(`/library/curator?skillId=${encodeURIComponent(skillId)}`);
  const refresh = async () => {
    await Promise.all([status.refetch(), archived.refetch()]);
  };

  async function generate() {
    if (busy || !operation.current()) return;
    setBusy(true);
    setOutcome(undefined);
    try {
      const result = await runCurator({ sync: true, dryRun: true });
      if (!operation.current()) return;
      setOutcome({
        error: false,
        text: result.report
          ? `Curator report ready: ${plural(result.report.proposalCount, "archive proposal")}, ${result.report.immuneCount} immune. Nothing was archived.`
          : `Curator report scheduled. Refresh to see its results. Nothing was archived.`,
      });
      await refresh();
    } catch (cause) {
      if (operation.current()) setOutcome({ error: true, text: describeApiError(cause).summary });
    } finally {
      if (operation.current()) setBusy(false);
    }
  }

  async function confirmArchive(replay = false) {
    const target = review;
    if (!target || busy || !operation.current()) return;
    if (replay ? pending?.skillId !== target.skillId || operation.attempt?.phase !== "uncertain" : operation.locked)
      return;
    setBusy(true);
    setOutcome(undefined);
    try {
      const receipt = await operation.run(
        `archive:${target.skillId}`,
        async () => undefined,
        async () => {
          if (!replay) setPending(target);
          return await archiveCuratorSkill({ skillId: target.skillId, confirm: true, reason: ARCHIVE_REASON });
        },
        (value) => {
          if (value.skillId !== target.skillId || !value.archived)
            throw new Error("The archive receipt does not confirm this skill was archived.");
        },
        replay,
      );
      if (!receipt || !operation.current()) return;
      setPending(undefined);
      setReview(undefined);
      setOutcome({
        error: false,
        text: receipt.alreadyArchived
          ? `${target.name} was already archived; nothing changed.`
          : `${target.name} archived. It is disabled until its state is changed in Capabilities › Skills.`,
      });
      await refresh();
    } catch (cause) {
      if (operation.current()) setOutcome({ error: true, text: describeApiError(cause).summary });
    } finally {
      if (operation.current()) setBusy(false);
    }
  }

  function closeReview() {
    if (busy) return;
    const wasPending = pending && pending.skillId === review?.skillId;
    setReview(undefined);
    if (!wasPending) setOutcome({ error: false, text: "Cancelled. Nothing was archived." });
  }

  const canReplay = Boolean(review && pending?.skillId === review.skillId && operation.attempt?.phase === "uncertain");
  return (
    <div className={`${AREA_PAGE} min-w-0`}>
      <AreaHeader
        title={LIBRARY_SECTION_LABELS.curator}
        description="Grades installed skills by usage and proposes archives. Reports never change a skill; archiving is a separate, reviewed action that disables a skill installation-wide."
        actions={
          <>
            <HeaderAction
              icon={FileText}
              label="Generate report"
              size="sm"
              disabled={busy || status.isError}
              onClick={() => void generate()}
            />
            <HeaderAction
              icon={RefreshCw}
              label="Refresh"
              size="sm"
              disabled={busy || status.isFetching}
              onClick={() => void refresh()}
            />
          </>
        }
      />
      <div className="grid min-w-0 gap-2 empty:hidden">
        {operation.locked && operation.attempt?.message ? (
          <Callout tone="warning">{operation.attempt.message}</Callout>
        ) : null}
        {operation.locked && pending ? (
          <div>
            <Button onClick={() => setReview(pending)}>Review pending archive</Button>
          </div>
        ) : null}
        {outcome && !review ? <Callout tone={outcome.error ? "error" : "info"}>{outcome.text}</Callout> : null}
        {status.isPending ? <p role="status">Reading curator status…</p> : null}
        {status.error ? <Callout tone="error">{describeApiError(status.error).summary}</Callout> : null}
      </div>
      {status.data ? (
        <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-3">
          <section className={CARD} aria-label="Curated skills">
            <h2 className="text-base font-semibold">{SORTS[sort].heading}</h2>
            <p className="text-sm text-fg-secondary">
              {plural(status.data.items.length, "skill")} · {status.data.cycleDays}-day cycle ·{" "}
              <TimeText prefix="graded" value={status.data.generatedAt} />
            </p>
            <Field label="Sort skills">
              {(props) => (
                <select
                  {...props}
                  className="w-full min-w-0 rounded-md border border-line bg-raised p-2"
                  value={sort}
                  onChange={(event) => setSort(event.target.value as Sort)}
                >
                  {(Object.keys(SORTS) as Sort[]).map((key) => (
                    <option key={key} value={key}>
                      {SORTS[key].label}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {!ranked.length ? <p className="text-sm text-fg-muted">No skills are installed.</p> : null}
            <ul className="grid min-w-0 grid-cols-1 gap-2">
              {ranked.map((item) => (
                <li key={item.skillId} data-curator-skill={item.skillId} className="min-w-0">
                  <button
                    type="button"
                    aria-current={item.skillId === selectedId ? "true" : undefined}
                    onClick={() => select(item.skillId)}
                    className="grid min-h-11 w-full min-w-0 gap-1 rounded-md border border-line p-2 text-left wrap-anywhere aria-[current=true]:border-accent"
                  >
                    <strong>{item.name}</strong>
                    <span className="text-sm text-fg-secondary">
                      {plural(item.usageCount, "use")} · {humanize(item.recommendation)} · {statusOf(item)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
          <div className="grid min-w-0 grid-cols-1 content-start gap-4 lg:col-span-2">
            {selected ? (
              <section className={CARD} aria-label={`Skill ${selected.name}`}>
                <h2 className="text-base font-semibold wrap-anywhere">{selected.name}</h2>
                <dl className="grid min-w-0 grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="font-medium">Status</dt>
                    <dd>{statusOf(selected)}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">Recommendation</dt>
                    <dd>{humanize(selected.recommendation)}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">Usage</dt>
                    <dd>
                      {plural(selected.usageCount, "use")} ·{" "}
                      {validTime(selected.lastUsedAt) ? (
                        <TimeText prefix="last used" value={selected.lastUsedAt} />
                      ) : (
                        "last use never recorded"
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium">Score</dt>
                    <dd>
                      {selected.score.mean.toFixed(2)} · age {selected.ageDays} days
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium">Source</dt>
                    <dd>
                      {selected.source}
                      {selected.pinned ? " · pinned" : ""}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium">Signals</dt>
                    <dd className="wrap-anywhere">{selected.signals.join(", ") || "None"}</dd>
                  </div>
                </dl>
                <TechnicalDetails label="Curator record">
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-sunken p-2 font-mono text-xs">
                    {JSON.stringify(selected, null, 2)}
                  </pre>
                </TechnicalDetails>
                {!selected.immune && !selected.archived ? (
                  <div>
                    <Button
                      variant="secondary"
                      disabled={busy || operation.locked}
                      onClick={() => {
                        setOutcome(undefined);
                        setReview(selected);
                      }}
                    >
                      Review archive
                    </Button>
                  </div>
                ) : null}
              </section>
            ) : selectedId ? (
              <Callout tone="warning">
                This skill is not in the current curator report. Refresh, or choose another skill.
              </Callout>
            ) : (
              <p className="text-sm text-fg-secondary">Select a skill to review its grade and supporting details.</p>
            )}
            <section className={CARD} aria-label="Archived skills">
              <h2 className="text-base font-semibold">Archived skills</h2>
              {archived.error ? <Callout tone="error">{describeApiError(archived.error).summary}</Callout> : null}
              {archived.data && !archived.data.items.length ? (
                <p className="text-sm text-fg-muted">No skills are archived by the curator.</p>
              ) : null}
              <ul className="grid min-w-0 grid-cols-1 gap-1 text-sm">
                {archived.data?.items.map((item) => (
                  <li key={item.skillId} className="wrap-anywhere">
                    {item.name} · {item.source}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </div>
      ) : null}
      <Dialog
        open={Boolean(review)}
        onOpenChange={(open) => {
          if (!open) closeReview();
        }}
        title="Review skill archive"
        description="Archiving is the only curator action that changes a skill."
      >
        {review ? (
          <div className="grid min-w-0 grid-cols-1 gap-3 text-sm wrap-anywhere">
            <p>
              <strong>Skill:</strong> {review.name} · {review.source} · {plural(review.usageCount, "use")} ·
              recommendation {humanize(review.recommendation)}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <RiskBadge risk="caution" />
              <span>Disables this skill installation-wide, in every workspace.</span>
            </div>
            <p>
              GoatCitadel records the disable through its governed skill-state path and Journey. Curator has no restore:
              re-enabling is a governed state change in Capabilities › Skills, which may need approval.
            </p>
            <NativeOwnerLink scope={workspaceId} href={review.skillId ? skillItemHref(review.skillId) : SKILLS_HREF}>
              Open this skill in Capabilities › Skills
            </NativeOwnerLink>
            {outcome ? <Callout tone={outcome.error ? "error" : "info"}>{outcome.text}</Callout> : null}
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost" disabled={busy} onClick={closeReview}>
                {canReplay ? "Close" : "Cancel"}
              </Button>
              {canReplay ? (
                <Button disabled={busy} onClick={() => void confirmArchive(true)}>
                  Retry the exact archive request
                </Button>
              ) : (
                <Button variant="primary" disabled={busy || operation.locked} onClick={() => void confirmArchive()}>
                  Archive skill
                </Button>
              )}
            </div>
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}
