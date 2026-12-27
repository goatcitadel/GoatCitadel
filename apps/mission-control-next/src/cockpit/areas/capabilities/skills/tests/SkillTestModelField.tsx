import { useEffect, useState } from "react";
import {
  useProviderModelCatalog,
  type ProviderModelCatalogOption,
} from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { isLikelyLocalProviderBaseUrl } from "../../../../../features/native-routes/settings/helpers/provider-format";
import { useModelLabel } from "../../../../data/use-model-label";
import { DisclosureSummary } from "../../../../ui/DisclosureSummary";
import { Field } from "../../../../ui/Field";
import { cockpitInputClass } from "../../../../ui/input-class";
import { NativeOwnerLink } from "../../../../ui/NativeOwnerLink";
import { useChatModelLabels } from "../../../chat/use-chat-model-labels";

export interface ChosenModel {
  providerId: string;
  model: string;
}

/** Which model answers the tests and suggests new ones: what a new chat would use, until another one is picked. */
export function SkillTestModelField({
  chosen,
  onChange,
}: {
  chosen: ChosenModel | undefined;
  onChange: (chosen: ChosenModel | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const name = useModelLabel(chosen?.providerId, chosen?.model, Boolean(chosen));
  return (
    <details className="text-sm" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <DisclosureSummary className="w-fit cursor-pointer py-3.5 font-medium text-accent wrap-anywhere sm:py-1">
        Model: {chosen ? name : "same as a new chat"}
      </DisclosureSummary>
      {open ? <Picker chosen={chosen} onChange={onChange} /> : null}
    </details>
  );
}

function Picker({ chosen, onChange }: Parameters<typeof SkillTestModelField>[0]) {
  const { providers, loading, error, reload, loadModelsForProvider } = useProviderModelCatalog("system");
  const providerId = chosen?.providerId;
  const provider = providers.find((option) => option.providerId === providerId);
  // The one that was picked stays in the list when its key is gone since: the field must not show another choice.
  const ready = providers.filter((option) => option === provider || isSetUp(option));
  const labelOf = useChatModelLabels(providerId);
  useEffect(() => {
    if (providerId) void loadModelsForProvider(providerId);
  }, [loadModelsForProvider, providerId]);
  if (!providers.length) {
    return (
      <p className="py-2 text-fg-secondary">
        {loading ? "Reading your models…" : error ? "Your models couldn't be read. " : ""}
        {loading ? null : error ? (
          <button type="button" className="text-accent underline max-sm:min-h-11" onClick={() => void reload()}>
            Try again
          </button>
        ) : (
          <SetUpLink />
        )}
      </p>
    );
  }
  const models = [...new Set([...(provider?.models ?? []), provider?.defaultModel, chosen?.model])].filter(
    (model): model is string => Boolean(model),
  );
  return (
    <div className="grid gap-3 py-2 sm:grid-cols-2">
      <Field label="Provider" help="Answers the tests, and suggests new ones.">
        {(props) => (
          <select
            {...props}
            className={cockpitInputClass}
            value={providerId ?? ""}
            onChange={({ target: { value } }) => {
              const next = ready.find((option) => option.providerId === value);
              const model = next?.defaultModel || next?.models[0];
              onChange(next && model ? { providerId: next.providerId, model } : undefined);
            }}
          >
            <option value="">Same as a new chat</option>
            {ready.map((option) => (
              <option key={option.providerId} value={option.providerId}>
                {option.label}
              </option>
            ))}
          </select>
        )}
      </Field>
      {chosen ? (
        <Field label="Model">
          {(props) => (
            <select
              {...props}
              className={cockpitInputClass}
              value={chosen.model}
              onChange={({ target: { value } }) => onChange({ ...chosen, model: value })}
            >
              {models.map((model) => (
                <option key={model} value={model}>
                  {labelOf(model)}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      {ready.length ? null : (
        <p className="text-fg-secondary sm:col-span-2">
          <SetUpLink />
        </p>
      )}
    </div>
  );
}

function SetUpLink() {
  return (
    <>
      No other model is set up yet.{" "}
      <NativeOwnerLink scope="skill-test-models" href="/settings/models">
        Set one up in Settings › Models
      </NativeOwnerLink>
      .
    </>
  );
}

function isSetUp({ hasApiKey, baseUrl, defaultModel, models }: ProviderModelCatalogOption): boolean {
  return (hasApiKey === true || isLikelyLocalProviderBaseUrl(baseUrl)) && Boolean(defaultModel || models[0]);
}
