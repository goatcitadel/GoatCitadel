import { plural } from "@goatcitadel/mission-control-shared/content/format";
import type { StatusPresentation } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useWorkspaceNameLookup } from "../../data/use-workspace-name";
import type { ScheduleAction } from "../../../features/native-routes/ops/schedule-operation";
import type { CronJobRecordResponse } from "@goatcitadel/mission-control-shared/api/types";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { StatusBadge } from "../../ui/StatusBadge";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { TimeText } from "../../ui/TimeText";
import { CUSTOM_SCHEDULE, scheduleCadence, scheduleTimezoneSummary } from "./schedule-cadence";
import { presentScheduleAction, presentScheduleReason } from "./work-vocabulary";

/** A Gateway-reported schedule time, or a plain gap when the Gateway sent none. */
export function ScheduleTime({ value }: { value: string | undefined }) {
  return value ? <TimeText value={value} /> : <>Not reported</>;
}

const ENABLED_STATUS: StatusPresentation = { label: "Enabled", tone: "done" };
const PAUSED_STATUS: StatusPresentation = { label: "Paused", tone: "neutral" };

const OVERDUE_AFTER_MS = 60_000;

/** The next run of a schedule: paused, a time, overdue (the scheduler has not moved it on), or a gap. */
export function ScheduleNextRun({ job, now = Date.now() }: { job: CronJobRecordResponse; now?: number }) {
  if (!job.enabled) return <>Paused</>;
  const due = job.nextRunAt ? Date.parse(job.nextRunAt) : Number.NaN;
  if (Number.isFinite(due) && due < now - OVERDUE_AFTER_MS) {
    return (
      <>
        Overdue, was due <TimeText value={job.nextRunAt} />
      </>
    );
  }
  return (
    <>
      <ScheduleTime value={job.nextRunAt} />
      {job.nextRunAt && job.nextRunProjected ? " (from its schedule)" : ""}
    </>
  );
}

/**
 * The schedule in words. An expression the cockpit cannot word is the only description there is, so it stays
 * visible ("Custom schedule: *\/15 * * * *") instead of moving into technical details.
 */
function ScheduleWording({ expression, detail }: { expression: string; detail?: boolean }) {
  const cadence = scheduleCadence(expression);
  if (cadence !== CUSTOM_SCHEDULE) {
    return detail ? (
      <>
        {cadence}
        <TechnicalDetails label="Schedule expression">
          <p className="break-all font-mono text-xs">{expression}</p>
          <p className="mt-1 text-xs">{scheduleTimezoneSummary(expression)}</p>
        </TechnicalDetails>
      </>
    ) : (
      <>{cadence}</>
    );
  }
  return (
    <span title={expression}>
      {CUSTOM_SCHEDULE}: <span className="break-all font-mono">{expression}</span> ·{" "}
      {/* Only words name the zone, so an expression shown as written says where it runs. */}
      {scheduleTimezoneSummary(expression)}
    </span>
  );
}

const FAILED_FALLBACK = "The last run failed.";

/** Parses the Gateway-authored last run output; absent or malformed output yields undefined. */
function readLastRunOutput(job: CronJobRecordResponse): Record<string, unknown> | undefined {
  if (!job.lastRunOutput) return undefined;
  try {
    const parsed: unknown = JSON.parse(job.lastRunOutput);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function looksLikeJson(value: string): boolean {
  return /^\s*[[{"]/u.test(value);
}

/**
 * Where the next run of a Task schedule files its task, as the Gateway resolved it when it listed the schedule. A
 * schedule whose destination the Gateway could not read says so; the last run's destination is never used instead.
 */
export function TaskDestination({ job }: { job: CronJobRecordResponse }) {
  const { activeCitadelId } = useUiPreferences();
  const nameOf = useWorkspaceNameLookup(activeCitadelId);
  const workspaceId = job.taskDestinationWorkspaceId;
  if (!workspaceId) return <>could not be read.</>;
  const name = nameOf(workspaceId);
  if (name) return <>{name}&apos;s task list.</>;
  return workspaceId === "default" ? (
    <>the default workspace&apos;s task list.</>
  ) : (
    <>the task list of another workspace.</>
  );
}

export function lastRunOutcomeLabel(job: CronJobRecordResponse): string {
  if (job.lastRunStatus === "failed") return "Failed";
  if (job.lastRunStatus === "skipped") return "Skipped (no work done)";
  if (job.lastRunStatus === "ok") {
    return readLastRunOutput(job)?.result === "partial" ? "Partially completed" : "Succeeded";
  }
  return "Not reported";
}

export function lastRunSkipReason(job: CronJobRecordResponse): string | undefined {
  if (job.lastRunStatus !== "skipped") return undefined;
  return readNonEmptyString(readLastRunOutput(job)?.skipReason);
}

/** Present when a cleanly settled run stopped before finishing all of its work. */
export function lastRunPartial(job: CronJobRecordResponse): { reason?: string } | undefined {
  if (job.lastRunStatus !== "ok") return undefined;
  const output = readLastRunOutput(job);
  return output?.result === "partial" ? { reason: readNonEmptyString(output.partialReason) } : undefined;
}

/**
 * A human reason for a failed last run: the output's error or message field, plain text output as written, or a
 * plain fallback. The raw output belongs in technical details, never in the alert itself.
 */
export function lastRunFailureReason(job: CronJobRecordResponse): string {
  const output = readLastRunOutput(job);
  if (output) {
    const error = output.error;
    const nested = typeof error === "object" && error !== null ? (error as Record<string, unknown>).message : undefined;
    return (
      readNonEmptyString(error) ??
      readNonEmptyString(nested) ??
      readNonEmptyString(output.message) ??
      readNonEmptyString(output.failureMessage) ??
      readNonEmptyString(output.reason) ??
      FAILED_FALLBACK
    );
  }
  const text = readNonEmptyString(job.lastRunOutput);
  return text && !looksLikeJson(text) ? text : FAILED_FALLBACK;
}

/** The page notice; a run request links to its run page when the Gateway names one. */
export function WorkScheduleNotice({ message, runHref }: { message: string; runHref?: string }) {
  return (
    <p role="status" className="text-sm text-fg-secondary">
      {message}
      {runHref ? (
        <>
          {" "}
          <NativeOwnerLink href={runHref} scope={runHref} className="font-medium underline">
            Open run
          </NativeOwnerLink>
        </>
      ) : null}
    </p>
  );
}

export function WorkScheduleListItem({
  job,
  selected = false,
  onReview,
}: {
  job: CronJobRecordResponse;
  /** The schedule shown in the detail pane: marked in words and by a stronger border, never by colour alone. */
  selected?: boolean;
  onReview: () => void;
}) {
  return (
    <li aria-current={selected ? "true" : undefined} className="px-3 py-4 aria-[current=true]:bg-sunken">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-fg">{job.name}</h2>
          <p className="mt-1 text-xs text-fg-muted">{presentScheduleAction(job.action)}</p>
        </div>
        <StatusBadge status={job.enabled ? ENABLED_STATUS : PAUSED_STATUS} />
      </div>
      <p className="mt-2 text-sm text-fg-secondary">
        <ScheduleWording expression={job.schedule} />
        <br />
        Next run: <ScheduleNextRun job={job} />
      </p>
      <p className="mt-2 text-sm text-fg-secondary">
        Last outcome: {lastRunOutcomeLabel(job)}
        {job.failureCount ? ` · ${plural(job.failureCount, "recorded failure")}` : ""}
        {job.backoffUntil ? (
          <>
            {" · Backoff until "}
            <ScheduleTime value={job.backoffUntil} />
          </>
        ) : null}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" aria-label={"Review schedule: " + job.name} onClick={onReview}>
          Review schedule
        </Button>
        {selected ? <span className="text-xs font-medium text-fg-secondary">Shown in detail</span> : null}
      </div>
    </li>
  );
}

export function WorkScheduleRecordDetails({ selected }: { selected: CronJobRecordResponse }) {
  const skipReason = lastRunSkipReason(selected);
  const partial = lastRunPartial(selected);
  return (
    <>
      <dl className="grid gap-2 text-sm">
        <div>
          <dt className="text-fg-muted">Schedule</dt>
          <dd className="text-fg">
            <ScheduleWording expression={selected.schedule} detail />
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Next run</dt>
          <dd className="text-fg">
            <ScheduleNextRun job={selected} />
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Last run</dt>
          <dd className="text-fg">
            <ScheduleTime value={selected.lastRunAt} />
          </dd>
        </div>
        {selected.lastRunEvidenceEnvelopeId ? (
          <div>
            <dt className="text-fg-muted">Last run record</dt>
            <dd className="text-fg">Signed record saved</dd>
          </div>
        ) : null}
      </dl>
      {selected.lastRunStatus === "failed" ? (
        <p role="alert" className="text-sm text-status-failed">
          Last scheduled run failed. {lastRunFailureReason(selected)}
        </p>
      ) : null}
      {selected.lastRunStatus === "skipped" ? (
        <p className="text-sm text-status-waiting">
          Last run was skipped and did no work.{" "}
          {skipReason ? `Reason: ${presentScheduleReason(skipReason)}.` : "No skip reason was reported."}
        </p>
      ) : null}
      {partial ? (
        <p className="text-sm text-status-waiting">
          Last run stopped before finishing all of its work; the work it did is kept.{" "}
          {partial.reason
            ? `Reason: ${presentScheduleReason(partial.reason)}.`
            : "No reason was reported for why it stopped."}
        </p>
      ) : null}
      <p className="text-sm text-fg-secondary">
        {selected.citadelId ? "" : "Installation-wide · "}Action: {presentScheduleAction(selected.action)}. Destination:{" "}
        {selected.action === "task" ? <TaskDestination job={selected} /> : `${selected.workdir || "Not reported"}.`}{" "}
        Displayed dates use your browser timezone.
      </p>
      {selected.lastRunOutput || selected.lastRunEvidenceEnvelopeId ? (
        <TechnicalDetails label="Last run technical details">
          <dl className="grid gap-2 font-mono text-xs">
            {selected.lastRunEvidenceEnvelopeId ? (
              <div>
                <dt>Evidence envelope</dt>
                <dd className="break-all">{selected.lastRunEvidenceEnvelopeId}</dd>
              </div>
            ) : null}
            {selected.lastRunOutput ? (
              <div>
                <dt>Last run output</dt>
                <dd className="whitespace-pre-wrap break-all">{selected.lastRunOutput}</dd>
              </div>
            ) : null}
          </dl>
        </TechnicalDetails>
      ) : null}
    </>
  );
}

export function WorkScheduleActionButtons({
  enabled,
  disabled,
  warningId,
  onReview,
}: {
  enabled: boolean;
  disabled: boolean;
  warningId?: string;
  onReview: (action: ScheduleAction) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={disabled} aria-describedby={warningId} onClick={() => onReview("run")}>
        Run now
      </Button>
      <Button
        size="sm"
        disabled={disabled}
        aria-describedby={enabled ? undefined : warningId}
        onClick={() => onReview(enabled ? "pause" : "resume")}
      >
        {enabled ? "Pause" : "Resume"}
      </Button>
      <Button size="sm" variant="danger" disabled={disabled} onClick={() => onReview("cancel")}>
        Delete schedule…
      </Button>
    </div>
  );
}
