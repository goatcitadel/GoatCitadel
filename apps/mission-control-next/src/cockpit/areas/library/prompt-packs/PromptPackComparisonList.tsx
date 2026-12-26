import { useState } from "react";
import type { ModelComparisonCandidate } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { TimeText } from "../../../ui/TimeText";
import { hasJudgmentDraft } from "./PromptPackJudgeForm";
import { PromptPackLink, type PromptPackGo } from "./PromptPackLink";
import { describeComparison } from "./prompt-pack-comparison";
import { modelName, type PromptPacksState } from "./prompt-pack-state";
import { useComparisons } from "./use-prompt-pack-comparisons";

const LATEST = 20;
/** The most one request can ask for. */
const ALL = 200;

/** A pack's comparisons to judge. There is nothing to say about them until there is one. */
export function PromptPackComparisonList({
  state,
  workspaceId,
  packId,
  go,
}: {
  state: PromptPacksState;
  workspaceId: string;
  packId: string;
  go: PromptPackGo;
}) {
  const [limit, setLimit] = useState(LATEST);
  const { data: runs = [], error, isFetching, refetch } = useComparisons(workspaceId, packId, limit);
  if (!runs.length && !error) return null;
  const nameOf = (candidate: ModelComparisonCandidate) => modelName(state, candidate.providerId, candidate.model);
  return (
    <section aria-label="Comparisons you judge" className="space-y-2 pt-2">
      <h3 className="font-semibold text-fg">Comparisons you judge</h3>
      {error ? (
        <div className="space-y-2">
          <p className="text-fg-secondary">Your comparisons could not be read.</p>
          <Button size="sm" loading={isFetching} onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      ) : null}
      {runs.length ? (
        <ul className="divide-y divide-line-subtle border-y border-line-subtle">
          {runs.map((run) => {
            const { label, dot } = describeComparison(run, nameOf);
            return (
              <li key={run.comparisonId}>
                <PromptPackLink
                  place={{ packId, comparisonId: run.comparisonId }}
                  go={go}
                  className="group flex min-h-15 min-w-0 flex-col justify-center gap-0.5 py-1.5 text-fg sm:min-h-12 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <span className="min-w-0">
                    <span className="block font-semibold group-hover:underline">
                      {plural(run.testIds.length, "prompt")}, {plural(run.candidates.length, "model")}
                    </span>
                    <TimeText value={run.createdAt} className="block text-xs text-fg-muted" />
                  </span>
                  <span className="flex min-w-0 items-center gap-2 text-xs text-fg-secondary">
                    <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dot)} />
                    <span className="min-w-0 break-words">
                      {label}
                      {hasJudgmentDraft(run) ? " · Unsaved choice" : ""}
                    </span>
                  </span>
                </PromptPackLink>
              </li>
            );
          })}
        </ul>
      ) : null}
      {limit === LATEST && runs.length >= LATEST ? (
        <Button size="sm" variant="ghost" onClick={() => setLimit(ALL)}>
          Show older comparisons
        </Button>
      ) : null}
    </section>
  );
}
