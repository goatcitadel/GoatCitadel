import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import type { ProviderModelCatalogOption } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { useChatModelLabels } from "../use-chat-model-labels";
import { isSameModel, useReviewModelName } from "./ReviewModelName";
import { ReviewProblem } from "./ReviewProblem";
import { modelsHint } from "./review-text";

const MOST_MODELS = 6;

export interface ChosenModel {
  providerId: string;
  model: string;
}

/** Never fails. How it went is noted on the provider. */
export type LoadModels = (providerId: string, options?: { force?: boolean }) => Promise<unknown>;

/** The models of a review, in the order they read. */
export function ReviewModelsField({
  chosen,
  providers,
  loadModels,
  onChange,
}: {
  chosen: readonly ChosenModel[];
  /** Only those that are set up. */
  providers: readonly ProviderModelCatalogOption[];
  loadModels: LoadModels;
  onChange: (models: ChosenModel[]) => void;
}) {
  const id = useId();
  const [adding, setAdding] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const [lostFocus, setLostFocus] = useState(false);
  useEffect(() => {
    if (!lostFocus) return;
    setLostFocus(false);
    // Without the picker, "Add a model" comes last, or the last model's own button once no more can be added.
    const next =
      group.current?.querySelector("select") ?? [...(group.current?.querySelectorAll("button") ?? [])].at(-1);
    next?.focus();
  }, [lostFocus]);
  const close = () => {
    setAdding(false);
    setLostFocus(true);
  };
  return (
    <div ref={group} role="group" aria-labelledby={id} aria-describedby={`${id}-hint`} className="space-y-1 text-sm">
      <p id={id} className="font-medium text-fg-secondary">
        Models
      </p>
      <p id={`${id}-hint`} className="text-xs text-fg-muted">
        {modelsHint(chosen.length)}
      </p>
      <div className={cn(cockpitInputClass, "flex flex-wrap items-center gap-1.5 px-2 py-1.5 text-sm")}>
        {chosen.map((model) => (
          <ModelChip
            key={JSON.stringify([model.providerId, model.model])}
            model={model}
            among={chosen}
            onRemove={() => {
              onChange(chosen.filter((other) => !isSameModel(other, model)));
              setLostFocus(true);
            }}
          />
        ))}
        {!adding && chosen.length < MOST_MODELS ? (
          <Button size="sm" variant="ghost" onClick={() => setAdding(true)}>
            <Plus aria-hidden="true" className="size-4" />
            Add a model
          </Button>
        ) : null}
      </div>
      {adding ? (
        <ModelPicker
          chosen={chosen}
          providers={providers}
          loadModels={loadModels}
          onPick={(model) => {
            onChange([...chosen, model]);
            close();
          }}
          onCancel={close}
        />
      ) : null}
    </div>
  );
}

function ModelChip({
  model,
  among,
  onRemove,
}: {
  model: ChosenModel;
  among: readonly ChosenModel[];
  onRemove: () => void;
}) {
  const name = useReviewModelName(model, among);
  return (
    <span className="inline-flex min-w-0 items-center gap-1 rounded-full border border-line bg-sunken py-0.5 pr-0.5 pl-2.5 text-fg">
      <span className="min-w-0 wrap-anywhere">{name}</span>
      <button
        type="button"
        aria-label={`Remove ${name}`}
        onClick={onRemove}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-raised hover:text-fg max-sm:size-11"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </span>
  );
}

/** Reads a provider's models when it is picked, and again when the person asks for it. */
function useModelList(providerId: string, loadModels: LoadModels) {
  const [list, setList] = useState<{ of: string; step: "reading" | "trying again" | "done" }>();
  const read = useCallback(
    async (step: "reading" | "trying again") => {
      setList({ of: providerId, step });
      await loadModels(providerId, { force: step === "trying again" });
      // Another provider may have been picked in the meantime.
      setList((now) => (now?.of === providerId ? { of: providerId, step: "done" } : now));
    },
    [loadModels, providerId],
  );
  useEffect(() => void read("reading"), [read]);
  return { step: list?.of === providerId ? list.step : "reading", tryAgain: () => void read("trying again") };
}

/** Whether the provider itself said which models it has. */
function isListed({ modelProbeState, modelProbeSource }: ProviderModelCatalogOption): boolean {
  return modelProbeSource !== "error_fallback" && modelProbeState !== "error" && modelProbeState !== "not_checked";
}

function ModelPicker({
  chosen,
  providers,
  loadModels,
  onPick,
  onCancel,
}: {
  chosen: readonly ChosenModel[];
  providers: readonly ProviderModelCatalogOption[];
  loadModels: LoadModels;
  onPick: (model: ChosenModel) => void;
  onCancel: () => void;
}) {
  const isNew = ({ providerId }: ProviderModelCatalogOption) =>
    !chosen.some((model) => model.providerId === providerId);
  const [providerId, setProviderId] = useState((providers.find(isNew) ?? providers[0])?.providerId ?? "");
  const [picked, setPicked] = useState("");
  const provider = providers.find((option) => option.providerId === providerId);
  const labelOf = useChatModelLabels(providerId);
  const { step, tryAgain } = useModelList(providerId, loadModels);
  const models = [...new Set([provider?.defaultModel, ...(provider?.models ?? [])])].filter(
    (model): model is string => Boolean(model) && !chosen.some((other) => isSameModel(other, { providerId, model })),
  );
  const model = models.includes(picked) ? picked : models[0];
  const unread = models.length === 0 && step !== "reading" && provider !== undefined && !isListed(provider);
  return (
    <div role="group" aria-label="Add a model" className="grid gap-3 py-2 sm:grid-cols-2">
      <Field label="Provider">
        {(props) => (
          <select
            {...props}
            autoFocus
            className={cockpitInputClass}
            value={providerId}
            onChange={(event) => setProviderId(event.target.value)}
          >
            {providers.map((option) => (
              <option key={option.providerId} value={option.providerId}>
                {option.label}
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
            value={model ?? ""}
            onChange={(event) => setPicked(event.target.value)}
          >
            {models.length === 0 ? (
              <option value="">
                {step === "reading" ? "Reading the models…" : unread ? "Couldn't read the models" : "No other model"}
              </option>
            ) : null}
            {models.map((option) => (
              <option key={option} value={option}>
                {labelOf(option)}
              </option>
            ))}
          </select>
        )}
      </Field>
      {unread ? (
        <div className="sm:col-span-2">
          <ReviewProblem
            error={
              new Error(
                `GoatCitadel couldn't read which models ${provider.label} has. Check it in Settings › Models, then try again.`,
              )
            }
            retrying={step === "trying again"}
            onRetry={tryAgain}
          />
        </div>
      ) : null}
      <div className="flex gap-2 sm:col-span-2">
        <Button disabled={!model} onClick={() => model && onPick({ providerId, model })}>
          Add model
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
