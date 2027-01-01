import { useState } from "react";
import type { AgentTestReview, AgentTestRun } from "@goatcitadel/contracts";
import { askAgentTestOpinion } from "@goatcitadel/mission-control-shared/api/agent-tests";
import { formatMoney } from "@goatcitadel/mission-control-shared/content/format";
import { useProviderModelCatalog } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { useModelLabel } from "../../../data/use-model-label";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { Section } from "../../../ui/Section";
import { AgentModelPicker, type ModelChoice } from "../AgentModelPicker";
import { answerName } from "./TestAnswer";
import { useTestAction } from "./use-test-action";

/** A model's scores for the same answers. Only offered once names are shown, so it can't sway a hidden review. */
export function TestOpinion({ run, onChanged }: { run: AgentTestRun; onChanged: (run: AgentTestRun) => void }) {
  const action = useTestAction("opinion-" + run.runId);
  const [asking, setAsking] = useState(false);
  const opinions = run.reviews.filter(({ kind }) => kind === "model");
  return (
    <Section
      title="A model's opinion"
      description="One model scores the answers without seeing who wrote them. It can be wrong."
      actions={
        asking ? null : (
          <Button size="sm" onClick={() => setAsking(true)}>
            {opinions.length ? "Ask another model" : "Ask a model"}
          </Button>
        )
      }
    >
      <div className="grid gap-4">
        {asking ? (
          <AskForm
            busy={Boolean(action.busy)}
            error={action.error}
            onCancel={() => setAsking(false)}
            onAsk={(judge) =>
              void action.run(
                "ask",
                () => askAgentTestOpinion(run.runId, judge),
                (next) => {
                  onChanged(next);
                  setAsking(false);
                },
              )
            }
          />
        ) : null}
        {[...opinions].reverse().map((opinion) => (
          <Opinion key={opinion.reviewId} run={run} opinion={opinion} />
        ))}
      </div>
    </Section>
  );
}

function AskForm({
  busy,
  error,
  onAsk,
  onCancel,
}: {
  busy: boolean;
  error?: string;
  onAsk: (judge: ModelChoice) => void;
  onCancel: () => void;
}) {
  const catalog = useProviderModelCatalog("system");
  const [judge, setJudge] = useState<ModelChoice>();
  return (
    <div className="grid gap-3">
      <AgentModelPicker
        catalog={catalog}
        chosen={judge}
        onChange={setJudge}
        noneLabel="Choose a provider"
        providerLabel="Provider"
        modelLabel="Model"
        disabled={busy}
      />
      <p className="text-sm text-fg-muted">
        The assignment and the answers are sent to this model. Its use may cost money.
      </p>
      {error ? <Callout tone="error">{error}</Callout> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={!judge}
          loading={busy}
          loadingLabel="Asking…"
          onClick={() => judge && onAsk(judge)}
        >
          Ask for its opinion
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Opinion({ run, opinion }: { run: AgentTestRun; opinion: AgentTestReview }) {
  const { judge, scores } = opinion;
  const model = useModelLabel(judge?.providerId, judge?.model);
  return (
    <div className="grid gap-2">
      <h3 className="text-base font-semibold text-fg">
        Opinion of {model}{" "}
        <span className="text-sm font-normal text-fg-muted">
          {judge?.costUsd === undefined ? "cost unknown" : `cost ${formatMoney(judge.costUsd)}`}
        </span>
      </h3>
      <ul className="grid gap-3 text-sm">
        {run.results.flatMap((result) => {
          const entry = scores.find(({ resultId }) => resultId === result.resultId);
          if (!entry) return [];
          return [
            <li key={result.resultId} className="grid gap-0.5">
              <span className="font-medium text-fg">{answerName(result)}</span>
              <span className="text-fg-secondary">
                {run.criteria
                  .flatMap(({ id, label }) => (entry.scores[id] ? [`${label}: ${entry.scores[id]} of 4`] : []))
                  .join(" · ")}
              </span>
              {entry.note ? <span className="text-fg-muted wrap-anywhere">{entry.note}</span> : null}
            </li>,
          ];
        })}
      </ul>
    </div>
  );
}
