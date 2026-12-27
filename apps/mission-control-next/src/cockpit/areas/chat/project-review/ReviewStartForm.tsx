import { useRef, useState, type FormEvent } from "react";
import {
  useProviderModelCatalog,
  type ProviderModelCatalogOption,
} from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { isLikelyLocalProviderBaseUrl } from "../../../../features/native-routes/settings/helpers/provider-format";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";
import { parseGoalLimit } from "../chat-goal-text";
import { ReviewModelsField, type ChosenModel, type LoadModels } from "./ReviewModelsField";
import { ReviewProblem } from "./ReviewProblem";
import { useStartReview, type OpenProject } from "./review-queries";

const LIMIT_HELP =
  "In dollars. Subscription use counts at API prices, and a ChatGPT or Claude Code subscription can go well over the limit, because its answers can't be cut short. Models with no known price don't count.";
const LIMIT_ERROR = "Enter an amount such as 5 or 2.50, or leave it empty for no limit.";

/** Chat offers the same providers: those with a key, and those on this computer or its network. */
const isSetUp = ({ hasApiKey, baseUrl }: ProviderModelCatalogOption) =>
  hasApiKey === true || isLikelyLocalProviderBaseUrl(baseUrl);

export function ReviewStartForm({ project }: { project: OpenProject }) {
  const { config, providers, loading, error, reload, loadModelsForProvider } = useProviderModelCatalog("chat");
  const usable = providers.filter(isSetUp);
  if (!config)
    return error ? (
      <ReviewProblem error={new Error(error)} retrying={loading} onRetry={() => void reload()} />
    ) : (
      <p className="text-sm text-fg-muted">Reading which models are set up…</p>
    );
  if (usable.length === 0)
    return (
      <p className="text-sm text-fg-secondary">
        No model is set up yet.{" "}
        <NativeOwnerLink scope={["project-review", project.projectId]} href="/settings/models" className="underline">
          Set one up in Settings › Models
        </NativeOwnerLink>
      </p>
    );
  const { activeProviderId, activeModel } = config;
  const chatModel =
    activeProviderId && activeModel && usable.some(({ providerId }) => providerId === activeProviderId)
      ? [{ providerId: activeProviderId, model: activeModel }]
      : [];
  return <StartFields project={project} chatModel={chatModel} providers={usable} loadModels={loadModelsForProvider} />;
}

function StartFields({
  project,
  chatModel,
  providers,
  loadModels,
}: {
  project: OpenProject;
  chatModel: ChosenModel[];
  providers: readonly ProviderModelCatalogOption[];
  loadModels: LoadModels;
}) {
  const start = useStartReview(project);
  // Until the person picks, the choice follows the model that Chat uses.
  const [picked, setPicked] = useState<ChosenModel[]>();
  const [limit, setLimit] = useState("");
  const [limitError, setLimitError] = useState<string>();
  const limitInput = useRef<HTMLInputElement>(null);
  const models = picked ?? chatModel;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (start.isPending || models.length === 0) return;
    const parsed = parseGoalLimit(limit);
    if (!parsed.ok) {
      setLimitError(LIMIT_ERROR);
      limitInput.current?.focus();
      return;
    }
    const { budgetUsd } = parsed;
    start.mutate({ models, ...(budgetUsd === undefined ? {} : { costLimitUsd: budgetUsd }) });
  };

  return (
    <form aria-label="Review the changes" onSubmit={submit} className="grid gap-4">
      <ReviewModelsField
        chosen={models}
        providers={providers}
        loadModels={loadModels}
        onChange={(next) => {
          setPicked(next);
          if (start.isError) start.reset();
        }}
      />
      <Field label="Spending limit (optional)" help={LIMIT_HELP} error={limitError}>
        {(props) => (
          <input
            {...props}
            ref={limitInput}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            maxLength={20}
            placeholder="No limit"
            value={limit}
            onChange={(event) => {
              setLimit(event.target.value);
              setLimitError(undefined);
            }}
            className={cn(cockpitInputClass, "sm:max-w-56")}
          />
        )}
      </Field>
      {start.error && !start.isPending ? <ReviewProblem error={start.error} /> : null}
      <Button
        type="submit"
        variant="primary"
        className="justify-self-start"
        disabled={models.length === 0}
        loading={start.isPending}
        loadingLabel="Reading the changes…"
      >
        Review changes
      </Button>
    </form>
  );
}
