import { useEffect, useRef, useState } from "react";
import type { AgentDraftSuggestion } from "@goatcitadel/contracts";
import { draftAgent } from "@goatcitadel/mission-control-shared/api/agent-sharing";
import { getGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { formatMoney } from "@goatcitadel/mission-control-shared/content/format";
import { useProviderModelCatalog } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { useSessionViewState } from "../../../../hooks/use-session-view-state";
import { Button } from "../../../ui/Button";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import { useModelLabel } from "../../../data/use-model-label";
import { AgentModelPicker, type ModelChoice } from "../AgentModelPicker";
import type { AgentDraft } from "../agent-draft";
import { ActionError } from "../testing/ActionError";
import { useTestAction } from "../testing/use-test-action";
import { DraftReview } from "./DraftReview";
import { draftFromSuggestion } from "./starting-drafts";

interface AgentDescription {
  text: string;
  /** What a model made of it. It may have cost something, so it stays until it is used or discarded. */
  suggestion?: AgentDraftSuggestion;
}
const NOTHING: AgentDescription = { text: "" };

/** In memory only, and apart for each person and Gateway. A look at another tab doesn't lose it. */
export const useAgentDescription = () =>
  useSessionViewState(`cockpit-agent-description:${getGatewayApiBaseUrl()}:${getGatewayCallerScope()}`, NOTHING);

/** One model turns a description into a draft. The description goes to that model only, and isn't kept. */
export function DescribeAgent({
  workspaceId,
  onContinue,
}: {
  workspaceId: string;
  onContinue: (draft: AgentDraft) => void;
}) {
  const catalog = useProviderModelCatalog("system");
  const action = useTestAction("describe");
  const [{ text: description, suggestion }, setDescribed] = useAgentDescription();
  const [model, setModel] = useState<ModelChoice>();
  const [justWritten, setJustWritten] = useState(false);
  const call = useRef<AbortController>(undefined);
  const field = useRef<HTMLTextAreaElement>(null);
  const stopped = useRef(false);
  useEffect(() => () => call.current?.abort(), []);

  async function write() {
    const controller = new AbortController();
    call.current = controller;
    try {
      return await draftAgent({ workspaceId, description, ...model }, { signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) return undefined;
      throw new Error(refusalOf(error) ?? describeApiError(error).summary, { cause: error });
    }
  }
  const busy = Boolean(action.busy);
  useEffect(() => {
    if (busy || !stopped.current) return;
    stopped.current = false;
    // The Stop button is gone, so focus goes back to the text.
    field.current?.focus();
  }, [busy]);
  function discard() {
    setDescribed({ text: description });
    field.current?.focus();
  }
  const draft = suggestion && draftFromSuggestion(suggestion);
  const writer = suggestion?.writer;
  const writerName = useModelLabel(writer?.providerId, writer?.model, Boolean(writer));
  return (
    <>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void action.run("draft", write, (written) => {
            if (!written) return;
            setJustWritten(true);
            setDescribed({ text: description, suggestion: written });
          });
        }}
      >
        <Field
          label="What should this agent do?"
          help="Leave out passwords and private details. Your description goes to the model below and isn't saved."
        >
          {(props) => (
            <textarea
              {...props}
              ref={field}
              className={cockpitInputClass}
              rows={5}
              disabled={busy}
              value={description}
              placeholder="Check our release notes against what really changed, and list what's missing."
              onChange={(event) => setDescribed((current) => ({ ...current, text: event.target.value }))}
            />
          )}
        </Field>
        <AgentModelPicker
          catalog={catalog}
          chosen={model}
          onChange={setModel}
          noneLabel="Your default model"
          providerLabel="Written by"
          modelLabel="Model"
          disabled={busy}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            variant={suggestion ? "secondary" : "primary"}
            loading={busy}
            loadingLabel="Writing…"
            disabled={!description.trim()}
          >
            {suggestion ? "Draft again" : "Write a draft"}
          </Button>
          {busy ? (
            <Button
              onClick={() => {
                stopped.current = true;
                call.current?.abort();
              }}
            >
              Stop
            </Button>
          ) : null}
        </div>
      </form>
      <ActionError error={action.error} />
      {suggestion && draft && !busy ? (
        <DraftReview
          title={suggestion.name}
          description={`Written by ${writerName}. ${describeCost(suggestion.writer.costUsd)} Check it: a model can get things wrong. Nothing is saved yet.`}
          draft={draft}
          workspaceId={workspaceId}
          continueLabel="Continue with this draft"
          discardLabel="Discard draft"
          focusFirst={justWritten}
          onContinue={() => onContinue(draft)}
          onDiscard={discard}
        >
          <TechnicalDetails>
            <p className="wrap-anywhere font-mono">
              {suggestion.writer.providerId}/{suggestion.writer.model}
            </p>
          </TechnicalDetails>
        </DraftReview>
      ) : null}
    </>
  );
}

/** A model, a Ward or a spending limit said no, and the Gateway says which. The usual words for these codes don't. */
function refusalOf(error: unknown): string | undefined {
  if (!isApiRequestError(error)) return undefined;
  const body = error.body as { code?: unknown; error?: unknown } | undefined;
  if (typeof body?.code !== "string" || typeof body.error !== "string") return undefined;
  return body.code === "BUDGET_EXCEEDED" || [403, 409, 502].includes(error.status ?? 0) ? body.error : undefined;
}

const describeCost = (costUsd: number | undefined) =>
  costUsd === undefined ? "Its cost isn't known." : costUsd ? `It cost ${formatMoney(costUsd)}.` : "It cost nothing.";
