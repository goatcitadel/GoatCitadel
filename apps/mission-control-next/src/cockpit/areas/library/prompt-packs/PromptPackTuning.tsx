import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../../ui/Button";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import type { PromptPacksState } from "./prompt-pack-state";

const STATUS: Readonly<Record<string, string>> = {
  draft: "Ready to measure normal variation",
  measuring_noise: "Measuring normal variation",
  ready: "Ready to try a change",
  running: "Trying a change",
  completed: "Finished",
  cancelled: "Cancelled",
  failed: "Did not finish",
};
const DECIDED: Readonly<Record<string, string>> = {
  pending: "not decided",
  kept: "kept",
  rejected: "rejected",
  inconclusive: "inconclusive",
};
const count = (text: string, by: RegExp) => Math.max(1, text.split(by).filter((part) => part.trim()).length);

/** Measures first: it fixes the prompts and models, measures normal variation, then tests a change against it. */
export function PromptPackTuning({ state }: { state: PromptPacksState }) {
  const campaign = state.retuneCampaign;
  const repeats = state.retuneRepeatCount;
  const cases = repeats * count(state.benchmarkTestCodes, /[\s,]+/u) * count(state.benchmarkProvidersInput, /\r?\n/u);
  return (
    <div className="space-y-3 text-sm text-fg-secondary">
      <p>
        Uses the prompts and models under Compare models. It first measures how much scores vary on their own, then
        checks whether a change beats that. It never edits a prompt.
      </p>
      {campaign ? (
        <Campaign state={state} campaign={campaign} />
      ) : (
        <>
          <Field label="Repeats" help="From 2 to 10.">
            {(props) => (
              <input
                {...props}
                type="number"
                min={2}
                max={10}
                className={`${cockpitInputClass} max-w-32`}
                value={repeats}
                onChange={(event) => state.setRetuneRepeatCount(Math.max(2, Math.min(10, Number(event.target.value))))}
              />
            )}
          </Field>
          <p>
            The first measurement asks for about {cases} answers. The whole test stops after {Math.max(4, repeats * 4)}{" "}
            runs. The cost depends on your provider, and your budgets still apply.
          </p>
          <Button loading={state.retunePending} onClick={() => void state.createRetuneCampaign()}>
            Start a tuning test
          </Button>
        </>
      )}
    </div>
  );
}

function Campaign({
  state,
  campaign,
}: {
  state: PromptPacksState;
  campaign: NonNullable<PromptPacksState["retuneCampaign"]>;
}) {
  const busy = state.retunePending;
  return (
    <>
      <p>
        <strong className="text-fg">{STATUS[campaign.status] ?? campaign.status}.</strong> {campaign.repeatCount}{" "}
        repeats, at most {campaign.maxBenchmarkRuns} runs.
        {campaign.noiseFloor
          ? ` Scores vary by ${campaign.noiseFloor.weightedScore.toFixed(2)} points on their own.`
          : ""}
      </p>
      <Field label="What changed, and why should it do better?">
        {(props) => (
          <input
            {...props}
            className={cockpitInputClass}
            value={state.retuneHypothesis}
            onChange={(event) => state.setRetuneHypothesis(event.target.value)}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || campaign.status !== "draft"} onClick={() => void state.measureRetuneNoise()}>
          Measure normal variation
        </Button>
        <Button
          disabled={busy || campaign.status !== "ready" || !state.retuneHypothesis.trim()}
          onClick={() => void state.runRetuneCandidate()}
        >
          Test the change
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => void state.refreshRetuneCampaign()}>
          Check progress
        </Button>
        <Button
          variant="ghost"
          disabled={busy || ["completed", "cancelled", "failed"].includes(campaign.status)}
          onClick={() => void state.cancelRetune()}
        >
          Cancel the test
        </Button>
      </div>
      <ul className="divide-y divide-line-subtle">
        {campaign.passes.map((pass) => (
          <li key={pass.passId} className="space-y-2 py-2">
            <p>
              <span className="text-fg">{pass.kind === "noise" ? "Normal variation" : pass.hypothesis}</span>
              {` · ${plural(pass.benchmarkRunIds.length, "run")}`}
              {pass.kind === "candidate"
                ? ` · ${pass.eligibility ?? "measuring"} · ${DECIDED[pass.disposition] ?? pass.disposition}`
                : ""}
            </p>
            {pass.kind === "candidate" && pass.finishedAt && pass.disposition === "pending" ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={busy || pass.eligibility !== "eligible"}
                  onClick={() => void state.dispositionRetunePass(pass.passId, "kept")}
                >
                  Keep
                </Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void state.dispositionRetunePass(pass.passId, "rejected")}
                >
                  Reject
                </Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void state.dispositionRetunePass(pass.passId, "inconclusive")}
                >
                  Can&apos;t tell
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      <TechnicalDetails>
        Test {campaign.campaignId}, prompts fixed at {campaign.baselineContentSha256.slice(0, 12)}
      </TechnicalDetails>
    </>
  );
}
