import { presentErrorText } from "../../../lib/present-error";
import { computePassReadiness } from "../../../../features/prompt-packs/PromptPacksWorkbenchPage.helpers";
import { Section } from "../../../ui/Section";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import { TimeText } from "../../../ui/TimeText";
import { Button } from "../../../ui/Button";
import { TABLE } from "./prompt-pack-classes";
import { modelName, type PromptPacksState } from "./prompt-pack-state";
import { outOf100 } from "./prompt-pack-words";

const percent = (rate: number) => `${(rate * 100).toFixed(1)}%`;
const signed = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(2)}`;

/** What the whole pack's results add up to: scores, trends, the last comparison and the last repeat. */
export function PromptPackResults({ state, packId }: { state: PromptPacksState; packId: string }) {
  const summary = state.report?.summary;
  const readiness = computePassReadiness(summary);
  const comparison = state.benchmarkStatus?.run.packId === packId ? state.benchmarkStatus : null;
  const repeated = state.regressionStatus?.run.packId === packId ? state.regressionStatus : null;
  const saved = state.exportInfo?.packId === packId && state.exportInfo.exists ? state.exportInfo : null;
  return (
    <div className="space-y-4 text-sm text-fg-secondary">
      <p>
        {summary?.autoScoredRuns
          ? `Average score ${outOf100(summary.averageWeightedScore)}. A prompt passes at ${state.passThreshold}.`
          : `No scores yet. A prompt passes at ${state.passThreshold}.`}
      </p>
      {summary ? (
        <TechnicalDetails>
          <p>
            Scored pass rate {percent(summary.effectivePassRate)}. Review rate {percent(summary.reviewRate ?? 0)}.
            {readiness.complete ? "" : ` Not a full pass: ${readiness.blockers.join(", ")}.`}
          </p>
        </TechnicalDetails>
      ) : null}
      {state.trendSeries.length ? (
        <Section title="Trends" headingLevel={3}>
          <ul className="space-y-1">
            {state.trendSeries.map((series) => (
              <li key={series.capability}>
                {series.capability}: {series.points.at(-1)?.value.toFixed(2) ?? "no data"}
                {series.breached ? " · below its limit" : ""}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {comparison?.modelSummaries.length ? (
        <Section title="Latest run, by model" headingLevel={3}>
          {comparison.run.error ? <p>{presentErrorText(comparison.run.error).summary}</p> : null}
          <div className="overflow-x-auto">
            <table className={TABLE}>
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Passed</th>
                  <th>To review</th>
                  <th>Average</th>
                  <th>Did not finish</th>
                </tr>
              </thead>
              <tbody>
                {comparison.modelSummaries.slice(0, 10).map((item) => (
                  <tr key={`${item.providerId}/${item.model}`}>
                    <td className="text-fg">{modelName(state, item.providerId, item.model)}</td>
                    <td>{percent(item.passRate)}</td>
                    <td>{percent(item.reviewRate)}</td>
                    <td>{item.averageWeightedScore.toFixed(1)}</td>
                    <td>{item.runFailures}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ) : null}
      {repeated?.results.length ? (
        <Section title="Latest repeat" headingLevel={3} description="How each answer changed from the old run.">
          <div className="overflow-x-auto">
            <table className={TABLE}>
              <thead>
                <tr>
                  <th>Prompt</th>
                  <th>Skill tested</th>
                  <th>Score</th>
                  <th>Pass rate</th>
                  <th>Time</th>
                </tr>
              </thead>
              <tbody>
                {repeated.results.slice(0, 12).map((item) => (
                  <tr key={item.resultId}>
                    <td className="text-fg">{item.testCode}</td>
                    <td>{item.capability}</td>
                    <td>{signed(item.scoreDelta)}</td>
                    <td>{signed(item.passDelta)}</td>
                    <td>{Math.round(item.latencyDeltaMs)} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ) : null}
      {saved ? (
        <div className="space-y-2">
          <p className="wrap-anywhere">
            Last report: {saved.latestSnapshotPath ?? saved.path}
            {saved.updatedAt ? (
              <>
                {" · "}
                <TimeText value={saved.updatedAt} prefix="Saved" />
              </>
            ) : null}
          </p>
          <Button size="sm" onClick={() => void state.copyExportPath()}>
            Copy report location
          </Button>
        </div>
      ) : null}
    </div>
  );
}
