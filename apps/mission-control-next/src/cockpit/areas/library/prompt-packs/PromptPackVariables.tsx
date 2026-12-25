import type { RunVariableField } from "@goatcitadel/contracts";
import { normalizePromptPlaceholderKey } from "@goatcitadel/mission-control-shared/pages/prompt-lab/prompt-lab-helpers";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { Section } from "../../../ui/Section";
import { PromptPackCheckbox } from "./PromptPackCheckbox";
import type { PromptPacksState } from "./prompt-pack-state";
import { fillInName } from "./prompt-pack-words";

/** What a prompt asks the operator to fill in before it runs. Values stay in this browser session. */
export function PromptPackVariables({ state }: { state: PromptPacksState }) {
  const fields = state.selectedPack?.runVariableSchema?.fields;
  if (!fields && !state.selectedPlaceholders.length) return null;
  const missing = state.selectedMissingPlaceholders;
  return (
    <Section title="Fill in before you run" description="Kept in this browser until you close it.">
      <div data-prompt-pack-fill-in className="space-y-3">
        {fields
          ? fields.map((field) => <Variable key={field.id} field={field} state={state} />)
          : state.selectedPlaceholders.map((name) => {
              const key = normalizePromptPlaceholderKey(name);
              return (
                <Field key={name} label={fillInName(name)} required>
                  {(props) => (
                    <input
                      {...props}
                      className={cockpitInputClass}
                      value={state.placeholderValues[key] ?? ""}
                      onChange={(event) => {
                        const { value } = event.target;
                        state.setPlaceholderValues((current) => ({ ...current, [key]: value }));
                      }}
                    />
                  )}
                </Field>
              );
            })}
        {missing.length ? (
          <p className="text-sm text-fg-secondary">Still needed: {missing.map(fillInName).join(", ")}.</p>
        ) : null}
      </div>
    </Section>
  );
}

function Variable({ field, state }: { field: RunVariableField; state: PromptPacksState }) {
  const value = state.runVariableBindings[field.id];
  const change = (next: string | number | boolean | undefined) => state.setRunVariableBindings(field.id, next);
  if (field.type === "boolean")
    return (
      <div>
        <PromptPackCheckbox label={field.label} checked={value === true} onChange={change} />
        {field.description ? <p className="text-sm text-fg-secondary">{field.description}</p> : null}
      </div>
    );
  const text = typeof value === "string" || typeof value === "number" ? value : "";
  return (
    <Field label={field.label} help={field.description} required={field.required}>
      {(props) =>
        field.type === "multiline" ? (
          <textarea
            {...props}
            rows={4}
            className={cockpitInputClass}
            value={text}
            minLength={field.minLength}
            maxLength={field.maxLength}
            onChange={(event) => change(event.target.value || undefined)}
          />
        ) : field.type === "select" ? (
          <select
            {...props}
            className={cockpitInputClass}
            value={text}
            onChange={(event) => change(event.target.value || undefined)}
          >
            <option value="">Choose…</option>
            {field.options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        ) : (
          <input
            {...props}
            type={field.type === "number" || field.type === "url" || field.type === "date" ? field.type : "text"}
            className={cockpitInputClass}
            value={text}
            min={field.type === "number" ? field.minimum : undefined}
            max={field.type === "number" ? field.maximum : undefined}
            placeholder={field.type === "datetime" ? "2026-07-28T09:30:00-07:00" : undefined}
            onChange={(event) => {
              const raw = event.target.value;
              change(field.type === "number" && raw !== "" ? Number(raw) : raw || undefined);
            }}
          />
        )
      }
    </Field>
  );
}
