import { useState } from "react";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { PromptPackCheckbox } from "./PromptPackCheckbox";
import { PromptPackComparisonList } from "./PromptPackComparisonList";
import type { PromptPackGo } from "./PromptPackLink";
import { isPackBusy, type PromptPacksState } from "./prompt-pack-state";
import { useStartComparison } from "./use-prompt-pack-comparisons";

export function PromptPackCompare(props: {
  state: PromptPacksState;
  workspaceId: string;
  packId: string;
  go: PromptPackGo;
}) {
  const { state } = props;
  // Run all uses the same request. Only a comparison started here is shown on this button.
  const [asked, setAsked] = useState(false);
  const comparing = asked && state.benchmarkPending;
  const judged = useStartComparison(props);
  return (
    <div className="space-y-3">
      <Field label="Prompts" help="Their codes, separated by commas. A prompt's page shows its code.">
        {(props) => (
          <textarea
            {...props}
            rows={2}
            className={cockpitInputClass}
            value={state.benchmarkTestCodes}
            onChange={(event) => state.setBenchmarkTestCodes(event.target.value)}
          />
        )}
      </Field>
      <Field label="Models" help="One per line, as provider/model.">
        {(props) => (
          <textarea
            {...props}
            rows={3}
            className={cockpitInputClass}
            value={state.benchmarkProvidersInput}
            onChange={(event) => state.setBenchmarkProvidersInput(event.target.value)}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button
          loading={comparing}
          disabled={(isPackBusy(state) && !comparing) || judged.starting}
          onClick={() => {
            setAsked(true);
            void state.runBenchmark().finally(() => setAsked(false));
          }}
        >
          Score them for me
        </Button>
        <Button
          loading={judged.starting}
          loadingLabel="Starting…"
          disabled={isPackBusy(state)}
          onClick={() => void judged.start()}
        >
          Judge them myself
        </Button>
        <Button
          variant="ghost"
          loading={state.regressionPending}
          loadingLabel="Repeating…"
          disabled={state.running}
          onClick={() => void state.runRegression()}
        >
          Repeat old runs
        </Button>
        {state.benchmarkRunId || state.regressionRunId ? (
          <Button
            variant="ghost"
            onClick={() => {
              state.refreshBenchmark();
              state.refreshRegression();
            }}
          >
            Check progress
          </Button>
        ) : null}
      </div>
      {judged.problem ? <Callout tone="error">{judged.problem}</Callout> : null}
      <p className="text-xs text-fg-muted">
        &quot;Judge them myself&quot; runs each prompt once per model, then shows you the answers without the
        models&apos; names. Answers this pack already has are used again.
      </p>
      <PromptPackComparisonList {...props} />
    </div>
  );
}

export function PromptPackClear({ state }: { state: PromptPacksState }) {
  // Once asked, the button that comes back takes the keyboard position its question had.
  const [asked, setAsked] = useState(false);
  return (
    <div className="space-y-3">
      <div>
        <PromptPackCheckbox label="Runs" checked={state.resetClearRuns} onChange={state.setResetClearRuns} />
        <PromptPackCheckbox label="Scores" checked={state.resetClearScores} onChange={state.setResetClearScores} />
      </div>
      {state.confirmResetArmed ? (
        <div
          role="group"
          aria-label="Clear what you ticked for this pack? You cannot get it back."
          className="space-y-2"
        >
          <p>Clear what you ticked for this pack? You cannot get it back.</p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="danger"
              loading={state.resetting}
              loadingLabel="Clearing…"
              onClick={() => void state.confirmResetPack()}
            >
              Yes, clear them
            </Button>
            <Button autoFocus disabled={state.resetting} onClick={() => state.setConfirmResetArmed(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button
          variant="danger"
          disabled={isPackBusy(state)}
          autoFocus={asked}
          onClick={() => {
            setAsked(true);
            state.setConfirmResetArmed(true);
          }}
        >
          Clear results
        </Button>
      )}
    </div>
  );
}
