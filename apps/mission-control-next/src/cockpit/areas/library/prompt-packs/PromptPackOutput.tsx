import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { formatPromptPackExecutionStyle } from "../../../../features/prompt-packs/PromptPacksWorkbenchPage.helpers";
import { Callout } from "../../../ui/Callout";
import { presentErrorText } from "../../../lib/present-error";
import { MetricList } from "../../../ui/MetricList";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import { TimeText } from "../../../ui/TimeText";
import { LibraryKnowledgeFold as Fold } from "../LibraryKnowledgeFold";
import { PAPER } from "./prompt-pack-classes";
import { modelName, type PromptPacksState } from "./prompt-pack-state";

const STYLE: Readonly<Record<string, string>> = {
  single_turn_harness: "One answer per prompt",
  agentic_surface: "Full agent, with tools",
};

const SHORT: Readonly<Record<string, string>> = {
  truncated: "This answer was cut short, so it may be incomplete.",
  interrupted: "This answer was interrupted, so it may be incomplete.",
};

const CHECKED = { valid: "Complete", invalid: "Did not pass", unknown: "Not known" } as const;

export function PromptPackOutput({ state, running }: { state: PromptPacksState; running: boolean }) {
  const run = state.selectedRun;
  if (!run)
    return (
      <p className="text-fg-secondary">
        {running ? "Running. The answer appears here." : "Not run yet. The answer appears here."}
      </p>
    );
  const failure = presentErrorText(run.error);
  const usage = state.selectedRunModelUsage;
  const style = run.executionStyle ?? "single_turn_harness";
  return (
    <div className="space-y-4">
      {run.status === "failed" ? (
        <Callout announce={false} tone="error">
          <p>{failure.summary}</p>
          {failure.detail ? (
            <TechnicalDetails>
              <pre className="mt-2 whitespace-pre-wrap break-words">{failure.detail}</pre>
            </TechnicalDetails>
          ) : null}
        </Callout>
      ) : null}
      {run.status === "approval_paused" ? (
        <Callout announce={false}>
          {/user input/iu.test(run.error ?? "")
            ? "This run is waiting for your answer to a question. Choose More, then Open conversation, to answer."
            : "This run is waiting for your approval. Choose More, then Open conversation, to decide."}
        </Callout>
      ) : null}
      {SHORT[run.integrity?.completionStatus ?? ""] ? (
        <Callout announce={false} tone="warning">
          {SHORT[run.integrity?.completionStatus ?? ""]}
        </Callout>
      ) : run.integrity?.validationStatus === "invalid" ? (
        <Callout announce={false} tone="warning">
          This answer did not pass its own checks, so it may be incomplete.
        </Callout>
      ) : null}
      {run.responseText ? (
        <pre aria-label="Answer" className={PAPER}>
          {run.responseText}
        </pre>
      ) : run.status === "completed" ? (
        <p className="text-fg-secondary">The model finished without an answer.</p>
      ) : null}
      <Fold title="Run details" description="Model, tools, sources and times">
        <div className="space-y-3">
          <MetricList
            label="Run details"
            items={[
              { term: "Asked for", value: modelName(state, usage.requestedProviderId, usage.requestedModel) },
              { term: "Answered by", value: modelName(state, usage.actualProviderId, usage.actualModel) },
              { term: "How it ran", value: STYLE[style] ?? formatPromptPackExecutionStyle(style) },
              { term: "Tools used", value: run.trace?.toolRuns.length ?? 0 },
              { term: "Sources", value: run.citations?.length ?? 0 },
              { term: "Answer check", value: CHECKED[run.integrity?.validationStatus ?? "unknown"] },
              ...(run.integrity?.outputTokenCount === undefined
                ? []
                : [{ term: "Answer length", value: plural(run.integrity.outputTokenCount, "token") }]),
              { term: "Started", value: <TimeText value={run.startedAt} /> },
              ...(run.finishedAt ? [{ term: "Finished", value: <TimeText value={run.finishedAt} /> }] : []),
            ]}
          />
          {usage.fallbackUsed ? (
            <p className="text-sm text-fg-secondary">
              Another model stepped in: {modelName(state, usage.fallbackProviderId, usage.fallbackModel)}.
              {usage.fallbackReason ? ` Reason: ${usage.fallbackReason}` : ""}
            </p>
          ) : null}
        </div>
      </Fold>
    </div>
  );
}
