import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient, type InfiniteData } from "@tanstack/react-query";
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
  const list = useRef<HTMLOListElement>(null);
  const olderFrom = useRef<number>(undefined);
  /** Why older calls are missing. The query forgets which read failed as soon as it reads the list again. */
  const [olderError, setOlderError] = useState<Error | null>(null);
  // What was pressed leaves the page with its call, so focus moves to the result, which is how it is read out.
  useEffect(() => resultLine.current?.focus(), [result]);
  const items = calls.data?.pages.flatMap((part) => part.items) ?? [];
  // The save receipt stays visible while the list refreshes. Only a completed read can confirm there are no more calls.
  const allCallsChecked = calls.isSuccess && !calls.isFetching && !calls.hasNextPage && items.length === 0;
  const parts = calls.data?.pages.length;
  // The button that asked for older calls can leave the page with the last of them, so focus moves to the first one.
  useEffect(() => {
    if (olderFrom.current === undefined) return;
    list.current?.children[olderFrom.current]?.querySelector("button")?.focus();
    olderFrom.current = undefined;
  }, [parts]);
  if (!items.length && !result && !calls.isError && !calls.hasNextPage) return null;

  const showOlder = async () => {
    olderFrom.current = items.length;
    setOlderError(null);
    const older = await calls.fetchNextPage();
    if (older.isFetchNextPageError) setOlderError(older.error);
  };
  const settled = (eventId: string, text: string) => {
    const key = uncheckedModelCallsKey(workspaceId);
    const without = (part: ModelUsageEventListResponse) => ({
      ...part,
      items: part.items.filter((item) => item.eventId !== eventId),
    });
    client.setQueryData<InfiniteData<ModelUsageEventListResponse>>(
      key,
      (data) => data && { ...data, pages: data.pages.map(without) },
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
          {allCallsChecked ? " Nothing else needs checking." : ""}
        </p>
      ) : null}
      {calls.isError && !calls.isFetchNextPageError && calls.error !== olderError ? (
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
        <ol ref={list} className="divide-y divide-line-subtle">
          {items.map((call) => (
            <CallToCheck key={call.eventId} call={call} workspaceId={workspaceId} onSettled={settled} />
          ))}
        </ol>
      ) : null}
      {calls.hasNextPage ? (
        <OlderCalls error={olderError} loading={calls.isFetchingNextPage} onShow={() => void showOlder()} />
      ) : null}
    </Section>
  );
}

function OlderCalls({ error, loading, onShow }: { error: Error | null; loading: boolean; onShow: () => void }) {
  const problem = useRef<HTMLParagraphElement>(null);
  // Focus on the reason is how it is read out. The button to try again comes right after it.
  useEffect(() => problem.current?.focus(), [error]);
  return (
    <div className="space-y-2 text-sm text-fg-secondary">
      {error ? (
        <p ref={problem} tabIndex={-1}>
          GoatCitadel couldn't read the older calls. {describeApiError(error).summary}
        </p>
      ) : null}
      <Button size="sm" loading={loading} onClick={onShow}>
        Show older calls
      </Button>
    </div>
  );
}

interface CallProps {
  call: ModelUsageEventRecord;
  workspaceId: string;
  onSettled: (eventId: string, text: string) => void;
}

function CallToCheck({ call, workspaceId, onSettled }: CallProps) {
  /** Undefined until the form was opened once. From then on it stays, so closing it doesn't lose what was filled in. */
  const [answering, setAnswering] = useState<boolean>();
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
          className="-mx-1 mt-1 inline-flex min-h-8 items-center px-1 text-sm font-medium max-sm:min-h-11"
        >
          Open conversation
        </SystemOwnerLink>
      ) : null}
      <Button
        size="sm"
        className="mt-1 justify-self-start"
        aria-label={`Say what happened: ${model}, ${formatAbsoluteTime(call.startedAt)}`}
        aria-expanded={answering === true}
        aria-controls={answering ? formId : undefined}
        onClick={() => setAnswering(!answering)}
      >
        Say what happened
      </Button>
      {answering === undefined ? null : (
        <div id={formId} hidden={!answering}>
          <AnswerForm
            call={call}
            model={model}
            workspaceId={workspaceId}
            onSettled={onSettled}
            onProblem={() => setAnswering(true)}
          />
        </div>
      )}
    </li>
  );
}

/** `onProblem` shows the form again when it was closed while its answer was being saved, which failed. */
function AnswerForm({
  call,
  model,
  workspaceId,
  onSettled,
  onProblem,
}: CallProps & { model: string; onProblem: () => void }) {
  const id = useId();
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
      } else {
        onProblem();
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
    <form className="mt-2 grid max-w-2xl gap-3" onSubmit={submit}>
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
