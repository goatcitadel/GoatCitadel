import type { PromptPackExecutionStyle } from "@goatcitadel/contracts";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { PromptPackCheckbox } from "./PromptPackCheckbox";
import { modelName, type PromptPacksState } from "./prompt-pack-state";

export function PromptPackRunSettings({ state }: { state: PromptPacksState }) {
  const models = state.providerOptions.find((item) => item.providerId === state.selectedProviderId)?.models ?? [];
  const last = state.lastSuccessfulModel;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label="Provider">
          {(props) => (
            <select
              {...props}
              className={cockpitInputClass}
              value={state.selectedProviderId}
              onChange={(event) => {
                const next = state.providerOptions.find((item) => item.providerId === event.target.value);
                state.setReuseLastModel(false);
                state.setSelectedProviderId(event.target.value);
                state.setSelectedModel(next?.models[0] ?? "");
              }}
            >
              {state.providerOptions.map((provider) => (
                <option key={provider.providerId} value={provider.providerId}>
                  {provider.label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Model">
          {(props) => (
            <select
              {...props}
              className={cockpitInputClass}
              value={state.selectedModel}
              onChange={(event) => {
                state.setReuseLastModel(false);
                state.setSelectedModel(event.target.value);
              }}
            >
              {models.map((model) => (
                <option key={model}>{model}</option>
              ))}
            </select>
          )}
        </Field>
        <Field label="How it runs">
          {(props) => (
            <select
              {...props}
              className={cockpitInputClass}
              value={state.executionStyle}
              onChange={(event) => state.setExecutionStyle(event.target.value as PromptPackExecutionStyle)}
            >
              <option value="single_turn_harness">One answer per prompt</option>
              <option value="agentic_surface">Full agent, with tools</option>
            </select>
          )}
        </Field>
      </div>
      <div>
        <PromptPackCheckbox
          label={
            last
              ? `Use the model that last worked (${modelName(state, last.providerId, last.model)})`
              : "Use the model that last worked"
          }
          checked={state.reuseLastModel}
          onChange={state.setReuseLastModel}
        />
        <PromptPackCheckbox
          label="Score each answer after it runs"
          checked={state.autoScoreOnRun}
          onChange={state.setAutoScoreOnRun}
        />
      </div>
    </div>
  );
}
