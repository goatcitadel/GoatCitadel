import { useQuery } from "@tanstack/react-query";
import { Activity, BookOpen, Check, Circle, CircleAlert, Clock, FileText, Globe, Hand, ListChecks } from "lucide-react";
import type { BrowserErrandStatus } from "@goatcitadel/mission-control-shared/api/browser-errands";
import { chatToolDisplayName } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-display-name";
import {
  presentBrowserErrand,
  presentChatTurnStatus,
  presentRunStatus,
} from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { presentErrorText } from "../../lib/present-error";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { StatusBadge } from "../../ui/StatusBadge";
import { TimeText } from "../../ui/TimeText";
import { Button } from "../../ui/Button";
import { liveStepCopy } from "./ChatBrowserErrandCard";
import { presentStepRole, presentDelegationStepStatus, presentToolRunStatus } from "./chat-vocabulary";
import { SourcesPanel } from "./chat-inspector-evidence";
import type { CurrentWork, WorkActions } from "./chat-current-work";

const link =
  "inline-flex min-h-8 max-w-full items-center gap-2 text-left text-sm font-medium wrap-anywhere text-accent underline underline-offset-2 max-sm:min-h-11";
const section = "space-y-2 border-t border-line-subtle pt-4";
const heading = "flex items-center gap-2 font-semibold text-fg";
const markers = { done: Check, waiting: Hand, running: Clock, failed: CircleAlert, neutral: Circle };
const tones = {
  done: "text-status-done",
  waiting: "text-status-waiting",
  running: "text-status-running",
  failed: "text-status-failed",
  neutral: "text-fg-muted",
};

function WorkSteps({ work }: { work: CurrentWork }) {
  const { steps, planOnly } = work;
  const name = (step: CurrentWork["steps"][number]) =>
    "objective" in step ? step.objective : step.label || presentStepRole(step.role);
  const names = new Map(steps.map((step) => [step.stepId, name(step)]));
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className={heading}>
          <ListChecks aria-hidden="true" className="size-4 text-accent" />
          {planOnly ? "Proposed steps" : "Progress"}
        </h4>
        <span className="text-sm text-fg-muted">{work.progress}</span>
      </div>
      <ol>
        {steps.map((step) => {
          const status = planOnly
            ? { label: "Planned", tone: "neutral" as const }
            : "waitStatus" in step && step.waitStatus
              ? presentChatTurnStatus(step.waitStatus)
              : step.status === "running" && work.review
                ? { label: "In progress", tone: "waiting" as const }
                : presentDelegationStepStatus(step.status);
          const Icon = markers[status.tone];
          const role = "role" in step ? step.role : step.delegatedRole;
          const agent = role && presentStepRole(role);
          const deps =
            "dependsOnStepIds" in step && step.dependsOnStepIds?.map((id) => names.get(id) ?? "Unlisted step");
          return (
            <li key={step.stepId} className="group relative flex gap-3 pb-4 last:pb-0">
              <span
                aria-hidden="true"
                className="absolute top-5 bottom-0 left-2.5 border-l border-line group-last:hidden"
              />
              <span
                className={`flex size-5 shrink-0 items-center justify-center rounded-full border ${tones[status.tone]}`}
              >
                <Icon className="size-3" aria-hidden="true" />
              </span>
              <div className="min-w-0 space-y-1">
                <p className="font-medium text-fg">{name(step)}</p>
                <p className="text-sm text-fg-muted">
                  <span className={tones[status.tone]}>{status.label}</span>
                  {agent && agent !== name(step) ? " · " + agent : null}
                </p>
                {deps && deps.length ? <p className="text-xs text-fg-muted">Depends on {deps.join(", ")}</p> : null}
                {step.summary ? <p className="text-sm text-fg-secondary">{step.summary}</p> : null}
                {step.error ? (
                  <p className="text-sm text-status-failed">{presentErrorText(step.error).summary}</p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function BrowserProgress({
  tool,
  review,
}: {
  tool: NonNullable<CurrentWork["browser"]>;
  review: WorkActions["review"];
}) {
  // Subscribe to the transcript's query. Only its card polls and owns the intervention controls.
  const query = useQuery<BrowserErrandStatus>({
    queryKey: ["browser-errands", "status", tool.toolRunId],
    enabled: false,
  });
  const view = !query.isError && query.data?.toolRunId === tool.toolRunId ? query.data : undefined;
  return (
    <section className={section}>
      <h4 className={heading}>
        <Globe className="size-4" aria-hidden="true" />
        Browser errand
      </h4>
      {view ? (
        <>
          <StatusBadge status={presentBrowserErrand(view.state, view.outcome, !!view.research?.partial)} />
          <p className="text-sm">{view.state === "finished" ? view.summary : liveStepCopy(view)}</p>
        </>
      ) : (
        <p className="text-sm text-fg-muted">Live browser details are unavailable.</p>
      )}
      <button type="button" className={link} onClick={() => review({ browserId: tool.toolRunId })}>
        View browser in Chat
      </button>
    </section>
  );
}

export function CurrentWorkPanel({ current, actions }: { current: CurrentWork | null; actions: WorkActions }) {
  if (!current) return <p className="text-fg-muted">No work details are available for this conversation.</p>;
  const { title, turn, status, steps, review, tools, coding, browser } = current;
  const { turnId, trace, citations, generatedArtifacts } = turn;
  const durable = trace.durable;
  const test = coding?.latestTest;
  const question = trace.status === "waiting_for_user_input" && trace.pendingUserInput;
  return (
    <div key={current.key} className="min-w-0 space-y-5 p-1 text-base wrap-anywhere text-fg-secondary">
      <div className="space-y-2">
        <h3 className="text-md font-semibold text-fg">{title}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={status} />
          {current.approvalId || question ? (
            <Button
              size="sm"
              onClick={() => actions.review(current.approvalId ? { approvalId: current.approvalId } : { input: true })}
            >
              {review ? "Review in Chat" : question ? "Answer in Chat" : "View in Chat"}
            </Button>
          ) : null}
        </div>
        {review?.reason ? <p className="text-sm">{review.reason}</p> : null}
        {trace.failure?.message ? (
          <p className="text-sm text-status-failed">{presentErrorText(trace.failure.message).summary}</p>
        ) : null}
        {durable?.recoverySummary ? <p className="text-sm">{durable.recoverySummary}</p> : null}
      </div>
      {steps.length ? <WorkSteps work={current} /> : null}
      {browser ? <BrowserProgress tool={browser} review={actions.review} /> : null}
      {coding ? (
        <section className={section}>
          <h4 className={heading}>Code checks</h4>
          <p className="text-sm">
            {test ? (test.passed ? "Last test passed" : "Last test failed") : "No test result recorded"}
          </p>
          {test?.summary ? <p className="text-sm">{test.summary}</p> : null}
          {coding.latestFailure ? (
            <p className="text-sm text-status-failed">{presentErrorText(coding.latestFailure).summary}</p>
          ) : null}
          {coding.unmetCriteria?.map((item, i) => (
            <p key={i} className="text-sm">
              Still needed · {item}
            </p>
          ))}
        </section>
      ) : null}
      {generatedArtifacts?.length ? (
        <section className={section}>
          <h4 className={heading}>
            <FileText className="size-4" aria-hidden="true" />
            Files
          </h4>
          <ul>
            {generatedArtifacts.map((file) => (
              <li key={file.artifactId}>
                <button type="button" className={link} onClick={() => actions.artifact(turnId, file.artifactId)}>
                  <span className="min-w-0">Open {file.title.trim() || "file"}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {citations.length ? (
        <section className={section}>
          <h4 className={heading}>
            <BookOpen className="size-4" aria-hidden="true" />
            Sources
          </h4>
          <SourcesPanel turn={{ ...turn, citations: citations.slice(0, 3) }} />
          {citations.length > 3 ? (
            <button type="button" className={link} onClick={() => actions.inspect(turnId, "sources")}>
              View all sources ({citations.length})
            </button>
          ) : null}
        </section>
      ) : null}
      <section className={section}>
        <details open>
          <summary className="min-h-8 cursor-pointer py-1 max-sm:min-h-11 max-sm:py-3">
            <h4 className="inline font-semibold text-fg">
              <Activity className="mx-1 inline size-4 text-accent" aria-hidden="true" /> Activity
            </h4>
          </summary>
          <ul className="mt-3 space-y-2 text-sm">
            {!tools.length && !durable?.status ? (
              <li className="text-fg-muted">No tool or run activity was recorded for this response.</li>
            ) : null}
            {tools
              .slice(-5)
              .reverse()
              .map((tool) => (
                <li key={tool.toolRunId} className="flex flex-wrap items-center justify-between gap-1">
                  <span>
                    {chatToolDisplayName(tool)}
                    <TimeText value={tool.finishedAt ?? tool.startedAt} className="block text-xs text-fg-muted" />
                  </span>
                  <StatusBadge
                    status={
                      current.approvalId &&
                      tool.approvalId === current.approvalId &&
                      tool.status === "approval_required"
                        ? status
                        : presentToolRunStatus(tool)
                    }
                  />
                </li>
              ))}
            {durable?.status ? (
              <li>
                Run ·{" "}
                {durable.status === "backgrounded"
                  ? "In background"
                  : (presentRunStatus(durable.status)?.label ?? "Unknown")}
              </li>
            ) : null}
          </ul>
        </details>
        <div className="flex flex-wrap gap-x-4">
          <button type="button" className={link} onClick={() => actions.inspect(turnId, "turn")}>
            View message details
          </button>
          {current.delegation ? (
            <button type="button" className={link} onClick={() => actions.inspect(turnId, "run")}>
              Inspect run
            </button>
          ) : null}
          {durable?.runId ? (
            <>
              <NativeOwnerLink
                scope={[trace.sessionId, turnId, durable.runId]}
                href={`/work/runs/${encodeURIComponent(durable.runId)}`}
                className={link}
              >
                Open run in Work
              </NativeOwnerLink>
              <button type="button" className={link} onClick={() => actions.inspect(turnId, "background")}>
                Background tasks
              </button>
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}
