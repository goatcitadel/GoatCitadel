import { useState } from "react";
import type { AgentTestCriterion, AgentTestLevel, AgentTestResult } from "@goatcitadel/contracts";
import { formatDuration, formatMoney } from "@goatcitadel/mission-control-shared/content/format";
import { useModelLabel } from "../../../data/use-model-label";
import { presentErrorText } from "../../../lib/present-error";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { Dialog } from "../../../ui/Dialog";
import { DisclosureSummary } from "../../../ui/DisclosureSummary";
import { StatusBadge } from "../../../ui/StatusBadge";
import { NativeMessageRenderer } from "../../chat/NativeMessageRenderer";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import { TestApproval } from "./TestApproval";
import { describeTools, isActive, OUTDATED, resultStatus } from "./test-words";

const SCORES = [1, 2, 3, 4] as const;
export type Scores = Readonly<Record<string, number>>;

/** Tells two versions of one agent apart. */
export const answerName = (result: AgentTestResult) =>
  result.candidate
    ? [result.candidate.name, describeCandidate(result)].filter(Boolean).join(", ")
    : `Answer ${result.label}`;

/** One agent's answer. Without a candidate, the Gateway is still hiding who wrote it. */
export function TestAnswer({
  result,
  level,
  workspaceId,
  criteria,
  scores,
  onScore,
  onChanged,
}: {
  result: AgentTestResult;
  level: AgentTestLevel;
  workspaceId: string;
  criteria: readonly AgentTestCriterion[];
  scores: Scores;
  /** Missing until every agent has ended. */
  onScore?: (criterionId: string, score: number | undefined) => void;
  onChanged: () => void;
}) {
  const { candidate, answer, error, outdated, approvalId } = result;
  const name = answerName(result);
  const failure = error ? presentErrorText(error) : undefined;
  return (
    <article
      aria-label={name}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-line-subtle bg-raised p-4"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-semibold text-fg wrap-anywhere">{candidate?.name ?? name}</h3>
          {candidate ? <p className="text-sm text-fg-muted">{describeCandidate(result)}</p> : null}
        </div>
        <span className="flex flex-wrap gap-1">
          {outdated ? <StatusBadge status={{ label: "Older version", tone: "neutral" }} /> : null}
          <StatusBadge status={resultStatus(result.status)} />
        </span>
      </div>
      {outdated ? <p className="text-sm text-fg-muted">{OUTDATED[outdated]}</p> : null}
      {approvalId ? (
        <TestApproval approvalId={approvalId} workspaceId={workspaceId} label={name} onDecided={onChanged} />
      ) : null}
      {failure ? (
        <Callout announce={false} tone="error">
          {failure.summary}
          {failure.detail ? <TechnicalDetails>{failure.detail}</TechnicalDetails> : null}
        </Callout>
      ) : null}
      {answer ? (
        <div className="cockpit-chat-content min-w-0 flex-1 text-base">
          <NativeMessageRenderer role="assistant" content={answer} running={false} />
        </div>
      ) : isActive(result) || failure ? null : (
        <p className="flex-1 text-sm text-fg-muted">There is no answer.</p>
      )}
      {candidate && !isActive(result) ? <Facts result={result} level={level} name={name} /> : null}
      {onScore && answer ? (
        <div className="grid gap-2 border-t border-line-subtle pt-3">
          {criteria.map(({ id, label }) => (
            <ScoreRow key={id} label={label} about={name} value={scores[id]} onChange={(score) => onScore(id, score)} />
          ))}
        </div>
      ) : null}
    </article>
  );
}

function describeCandidate({ candidate }: AgentTestResult): string {
  switch (candidate?.kind) {
    case "none":
      return "No agent";
    case "draft":
      return "Unsaved draft";
    default:
      return candidate?.revision ? `Version ${candidate.revision}` : "";
  }
}

function Facts({ result, level, name }: { result: AgentTestResult; level: AgentTestLevel; name: string }) {
  const { inputTokens, outputTokens, toolCalls = [], skills = [], instructions } = result;
  const model = useModelLabel(result.providerId, result.model, Boolean(result.model));
  const [reading, setReading] = useState(false);
  const tokens =
    inputTokens === undefined && outputTokens === undefined
      ? "Unknown"
      : `${inputTokens?.toLocaleString() ?? "unknown"} in, ${outputTokens?.toLocaleString() ?? "unknown"} out`;
  const facts = [
    ["Model", result.model ? model : "Unknown"],
    ["Time", result.latencyMs === undefined ? "Unknown" : formatDuration(result.latencyMs)],
    ["Tokens", tokens],
    ["Cost", result.costIsListPrice ? `${formatMoney(result.costUsd)} at list price` : formatMoney(result.costUsd)],
    ["Tools", describeTools(result, level)],
    ["Skills", skills.length ? skills.map((id) => id.slice(id.lastIndexOf(":") + 1)).join(", ") : "None used"],
  ] as const;
  return (
    <div className="grid gap-2 border-t border-line-subtle pt-3 text-sm">
      <dl className="grid gap-1">
        {facts.map(([term, value]) => (
          <div key={term} className="flex gap-3">
            <dt className="w-14 shrink-0 text-fg-muted">{term}</dt>
            <dd className="min-w-0 text-fg tabular-nums wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
      {toolCalls.length ? (
        <details>
          <DisclosureSummary className="w-fit cursor-pointer py-3 text-accent sm:py-0.5">
            Each tool call
          </DisclosureSummary>
          <ul className="mt-1 grid gap-1 text-fg-secondary">
            {toolCalls.map((call, index) => (
              <li key={index} className="wrap-anywhere">
                <code>{call.toolName}</code> {call.status}
                {call.reason ? `: ${call.reason}` : ""}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {instructions === undefined ? null : (
        <Button size="sm" variant="ghost" className="w-fit" onClick={() => setReading(true)}>
          See what the model got
        </Button>
      )}
      <Dialog open={reading} onOpenChange={setReading} title={`What ${name} was given`}>
        {instructions ? (
          <div className="grid gap-3">
            <p className="text-sm text-fg-secondary">
              These instructions were added to GoatCitadel&apos;s own rules, which always come first.
            </p>
            <pre
              tabIndex={0}
              aria-label="Instructions"
              className="max-h-80 overflow-auto rounded-md bg-sunken p-3 font-sans text-sm whitespace-pre-wrap text-fg wrap-anywhere"
            >
              {instructions}
            </pre>
          </div>
        ) : (
          <p className="text-sm text-fg-secondary">No agent instructions: only GoatCitadel&apos;s own rules.</p>
        )}
      </Dialog>
    </div>
  );
}

function ScoreRow({
  label,
  about,
  value,
  onChange,
}: {
  label: string;
  about: string;
  value?: number;
  onChange: (score: number | undefined) => void;
}) {
  return (
    <div role="group" aria-label={`${label}, ${about}`} className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm text-fg-secondary wrap-anywhere">{label}</span>
      <span className="flex gap-1">
        {SCORES.map((score) => (
          <button
            key={score}
            type="button"
            aria-label={`${score} out of 4`}
            aria-pressed={value === score}
            // Pressing the chosen score again takes it away.
            onClick={() => onChange(value === score ? undefined : score)}
            className="size-11 rounded-md border border-line-control text-sm text-fg tabular-nums hover:border-fg aria-pressed:border-accent aria-pressed:bg-accent aria-pressed:font-semibold aria-pressed:text-accent-ink sm:size-8"
          >
            {score}
          </button>
        ))}
      </span>
    </div>
  );
}
