import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ModelUsageEventListResponse, ModelUsageEventRecord } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { recordModelCallOutcome } from "@goatcitadel/mission-control-shared/api/model-call-checks";
import { formatAbsoluteTime } from "@goatcitadel/mission-control-shared/content/format";
import { queryKeys } from "../../data/query-keys";
import { useModelLabel } from "../../data/use-model-label";
import {
  CALLS_TO_CHECK_ID,
  uncheckedModelCallsKey,
  useUncheckedModelCalls,
} from "../../data/use-unchecked-model-calls";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { Section } from "../../ui/Section";
import { TimeText } from "../../ui/TimeText";
import { CALL_OUTCOMES, describeOutcomeEffect, describeUncertainty, type CallOutcome } from "./model-call-outcomes";
import { SystemOwnerLink } from "./SystemOwnerLink";

/** The longest note the Gateway keeps with an answer. */
const NOTE_LIMIT = 2_048;

/** The calls that may not have reached the provider, each with a way to say what happened. */
export function SpendCallsToCheck({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const calls = useUncheckedModelCalls(workspaceId);
  const [result, setResult] = useState<{ text: string }>();
  const resultLine = useRef<HTMLParagraphElement>(null);
  // What was pressed leaves the page with its call, so focus moves to the result, which is how it is read out.
  useEffect(() => resultLine.current?.focus(), [result]);
  const items = calls.data?.items ?? [];
  if (!items.length && !result && !calls.isError) return null;

  const settled = (eventId: string, text: string) => {
    const key = uncheckedModelCallsKey(workspaceId);
    client.setQueryData<ModelUsageEventListResponse>(
      key,
      (data) => data && { ...data, items: data.items.filter((item) => item.eventId !== eventId) },
    );
    setResult({ text });
    // The recent calls, the totals and the background budget all count this call.
    const counted = [["system", "spend-attempts"], queryKeys.costs(), ["system", "settings-governed"]];
    for (const queryKey of [key, ...counted]) void client.invalidateQueries({ queryKey });
  };
  return (
    <Section
      id={CALLS_TO_CHECK_ID}
      title="Calls to check"
      description={
        items.length
          ? "GoatCitadel can't tell whether these calls reached the provider, so their cost is unknown. Look for them on the provider's usage page, then say what happened. If you can't find out, you can leave them here."
          : undefined
      }
    >
      {result ? (
        <p ref={resultLine} tabIndex={-1} className="text-sm text-fg">
          {result.text}
          {items.length ? "" : " Nothing else needs checking."}
        </p>
      ) : null}
      {calls.isError ? (
        <div className="space-y-2 text-sm text-fg-secondary">
          <p>GoatCitadel couldn't read which calls need checking. {describeApiError(calls.error).summary}</p>
          <Button
            size="sm"
            loading={calls.isFetching}
            onClick={() =>
              void calls.refetch().then((read) => (read.isSuccess ? setResult({ text: "Read again." }) : undefined))
            }
          >
            Try again
          </Button>
        </div>
      ) : null}
      {items.length ? (
        <ol className="divide-y divide-line-subtle">
          {items.map((call) => (
            <CallToCheck key={call.eventId} call={call} workspaceId={workspaceId} onSettled={settled} />
          ))}
        </ol>
      ) : null}
      {calls.data?.nextCursor ? <p className="text-sm text-fg-muted">Older calls appear once these are done.</p> : null}
    </Section>
  );
}

interface CallProps {
  call: ModelUsageEventRecord;
  workspaceId: string;
  onSettled: (eventId: string, text: string) => void;
}

function CallToCheck({ call, workspaceId, onSettled }: CallProps) {
  const [answering, setAnswering] = useState(false);
  const formId = useId();
  const model = useModelLabel(
    call.effectiveProviderId ?? call.requestedProviderId,
    call.effectiveModelId ?? call.dispatchedModelId ?? call.requestedModelId,
  );
  return (
    <li className="grid gap-1 py-3 text-sm text-fg-secondary">
      <div className="flex flex-wrap justify-between gap-2">
        <strong className="break-words text-fg">{model}</strong>
        <TimeText value={call.startedAt} absolute />
      </div>
      <p>{describeUncertainty(call)}</p>
      {call.sessionId ? (
        <SystemOwnerLink
          href={`/chat?sessionId=${encodeURIComponent(call.sessionId)}&workspaceId=${encodeURIComponent(workspaceId)}`}
          scope={[workspaceId, call.eventId]}
        >
          Open conversation
        </SystemOwnerLink>
      ) : null}
      <Button
        size="sm"
        className="mt-1 justify-self-start"
        aria-label={`Say what happened: ${model}, ${formatAbsoluteTime(call.startedAt)}`}
        aria-expanded={answering}
        aria-controls={answering ? formId : undefined}
        onClick={() => setAnswering(!answering)}
      >
        Say what happened
      </Button>
      {answering ? (
        <AnswerForm id={formId} call={call} model={model} workspaceId={workspaceId} onSettled={onSettled} />
      ) : null}
    </li>
  );
}

function AnswerForm({ id, call, model, workspaceId, onSettled }: CallProps & { id: string; model: string }) {
  const [answer, setAnswer] = useState<CallOutcome>();
  const [note, setNote] = useState("");
  const problem = useRef<HTMLParagraphElement>(null);
  const save = useMutation({
    mutationFn: (outcome: CallOutcome) =>
      recordModelCallOutcome(workspaceId, call.eventId, { reconciliation: outcome.value, evidence: note.trim() }),
    onSuccess: (_record, outcome) => onSettled(call.eventId, `Saved. ${outcome.saved(model)}`),
    onError: (error) => {
      // The Gateway keeps the first answer, so this call is no longer open.
      if (isApiRequestError(error) && error.status === 409) {
        onSettled(
          call.eventId,
          `The call to ${model} was already settled somewhere else, so your answer wasn't saved.`,
        );
      }
    },
  });
  useEffect(() => {
    if (save.isError) problem.current?.focus();
  }, [save.isError]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (answer && note.trim() && !save.isPending) save.mutate(answer);
  };
  return (
    <form id={id} className="mt-2 grid max-w-2xl gap-3" onSubmit={submit}>
      <fieldset disabled={save.isPending} className="min-w-0">
        <legend className="pb-1 font-medium text-fg">What happened to this call?</legend>
        {CALL_OUTCOMES.map((outcome) => (
          <label key={outcome.value} className="flex min-w-0 items-start gap-2 py-1.5 max-sm:min-h-11">
            <input
              type="radio"
              name={`${id}-answer`}
              className="mt-0.5 shrink-0"
              checked={answer?.value === outcome.value}
              aria-labelledby={`${id}-${outcome.value}`}
              aria-describedby={`${id}-${outcome.value}-effect`}
              onChange={() => setAnswer(outcome)}
            />
            <span className="min-w-0">
              <span id={`${id}-${outcome.value}`} className="block text-fg">
                {outcome.choice}
              </span>
              <span id={`${id}-${outcome.value}-effect`} className="block text-fg-muted">
                {describeOutcomeEffect(outcome, call)}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <Field
        label="How do you know?"
        help="For example, what the provider's usage page shows for that time. Leave out keys and passwords."
        required
      >
        {(props) => (
          <textarea
            {...props}
            rows={2}
            maxLength={NOTE_LIMIT}
            className={cockpitInputClass}
            value={note}
            disabled={save.isPending}
            onChange={(event) => setNote(event.target.value)}
          />
        )}
      </Field>
      {save.isError ? (
        <p ref={problem} tabIndex={-1} className="text-status-failed">
          {describeApiError(save.error).summary}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          variant="primary"
          disabled={!answer || !note.trim()}
          loading={save.isPending}
          loadingLabel="Saving…"
        >
          Save answer
        </Button>
        <span className="text-fg-muted">You can't change your answer later.</span>
      </div>
    </form>
  );
}
