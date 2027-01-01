import { useEffect } from "react";
import type { useProviderModelCatalog } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { isLikelyLocalProviderBaseUrl } from "../../../features/native-routes/settings/helpers/provider-format";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { useChatModelLabels } from "../chat/use-chat-model-labels";

export type ModelCatalog = ReturnType<typeof useProviderModelCatalog>;
type Provider = ModelCatalog["providers"][number];
export interface ModelChoice {
  providerId: string;
  model: string;
}

export const isLocalProvider = (provider: Provider | undefined) => isLikelyLocalProviderBaseUrl(provider?.baseUrl);
const isSetUp = (provider: Provider) =>
  (provider.hasApiKey === true || isLocalProvider(provider)) && Boolean(provider.defaultModel || provider.models[0]);

/** A provider and one of its models. The saved pair stays in both lists even when it can't be used any more. */
export function AgentModelPicker({
  catalog,
  chosen,
  onChange,
  noneLabel,
  providerLabel,
  modelLabel,
  taken = [],
  disabled,
}: {
  catalog: ModelCatalog;
  chosen: ModelChoice | undefined;
  onChange: (choice: ModelChoice | undefined) => void;
  noneLabel: string;
  providerLabel: string;
  modelLabel: string;
  /** Pairs used elsewhere in the same order of models, which may hold each one once. */
  taken?: readonly ModelChoice[];
  disabled: boolean;
}) {
  const providerId = chosen?.providerId;
  const { providers, loadModelsForProvider } = catalog;
  const provider = providers.find((entry) => entry.providerId === providerId);
  const offered = providers.filter((entry) => entry === provider || isSetUp(entry));
  const isTaken = (id: string | undefined, model: string | undefined) =>
    taken.some((entry) => entry.providerId === id && entry.model === model);
  const labelOf = useChatModelLabels(providerId);
  useEffect(() => {
    if (providerId) void loadModelsForProvider(providerId);
  }, [loadModelsForProvider, providerId]);
  const models = [...new Set([...(provider?.models ?? []), provider?.defaultModel, chosen?.model])].filter(
    (model): model is string => Boolean(model) && (model === chosen?.model || !isTaken(providerId, model)),
  );
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label={providerLabel}>
        {(props) => (
          <select
            {...props}
            className={cockpitInputClass}
            disabled={disabled}
            value={providerId ?? ""}
            onChange={({ target: { value } }) => {
              const next = offered.find((entry) => entry.providerId === value);
              const first = next?.defaultModel || next?.models[0];
              const model = [first, ...(next?.models ?? [])].find((entry) => entry && !isTaken(value, entry)) ?? first;
              onChange(next && model ? { providerId: next.providerId, model } : undefined);
            }}
          >
            <option value="">{noneLabel}</option>
            {providerId && !provider ? <option value={providerId}>{providerId} (not set up)</option> : null}
            {offered.map((entry) => (
              <option key={entry.providerId} value={entry.providerId}>
                {entry.label}
              </option>
            ))}
          </select>
        )}
      </Field>
      {chosen ? (
        <Field label={modelLabel}>
          {(props) => (
            <select
              {...props}
              className={cockpitInputClass}
              disabled={disabled}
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
    </div>
  );
}
