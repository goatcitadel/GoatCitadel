import { useState } from "react";
import { Button } from "../../../ui/Button";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { PromptPackCheckbox } from "./PromptPackCheckbox";
import { isPackBusy, type PromptPacksState } from "./prompt-pack-state";

export function PromptPackCompare({ state }: { state: PromptPacksState }) {
  // Run all uses the same request. Only a comparison started here is shown on this button.
  const [asked, setAsked] = useState(false);
  const comparing = asked && state.benchmarkPending;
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
          disabled={isPackBusy(state) && !comparing}
          onClick={() => {
            setAsked(true);
            void state.runBenchmark().finally(() => setAsked(false));
          }}
        >
          Compare models
        </Button>
        <Button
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
