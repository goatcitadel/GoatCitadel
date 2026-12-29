import { lazy } from "react";
import { Activity } from "lucide-react";
import { chatToolDisplayName } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-display-name";
import { presentRunStatus } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { presentErrorText } from "../../lib/present-error";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { StatusBadge } from "../../ui/StatusBadge";
import { TimeText } from "../../ui/TimeText";
import { Button } from "../../ui/Button";
import { presentToolRunStatus } from "./chat-vocabulary";
import { DeferredChatLeaf } from "./DeferredChatLeaves";
import { link, section } from "./current-work-styles";
import type { CurrentWork, WorkActions } from "./chat-current-work";

// A waiting decision can open automatically without the optional plan, browser and source viewers.
const CurrentWorkDetails = lazy(async () => ({ default: (await import("./CurrentWorkDetails")).CurrentWorkDetails }));

export function CurrentWorkPanel({ current, actions }: { current: CurrentWork | null; actions: WorkActions }) {
  if (!current) return <p className="text-fg-muted">No work details are available for this conversation.</p>;
  const { title, turn, status, steps, review, tools, coding, browser } = current;
  const { turnId, trace, citations, generatedArtifacts } = turn;
  const durable = trace.durable;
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
      {steps.length || browser || coding || generatedArtifacts?.length || citations.length ? (
        <DeferredChatLeaf label="Work details" identity={current.key}>
          <CurrentWorkDetails current={current} actions={actions} />
        </DeferredChatLeaf>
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
