import { useState, type FormEvent } from "react";
import { Clock } from "lucide-react";
import {
  isBackgroundChatUserInputPrompt,
  type ChatUserInputPromptRecord,
  type ChatUserInputPromptResponse,
} from "@goatcitadel/contracts";
import { useHeldDraft } from "../../lib/use-held-draft";
import { Button } from "../../ui/Button";

export function ChatPendingQuestion({
  draftKey,
  prompt,
  pending,
  onSubmit,
  onSkip,
}: {
  /** Names this question in this conversation, so a typed answer returns there and nowhere else. */
  draftKey: string;
  prompt: ChatUserInputPromptRecord;
  pending: boolean;
  onSubmit: (response: ChatUserInputPromptResponse) => void;
  /** Only an optional background question can be skipped; the prompt stays with the Gateway. */
  onSkip?: () => void;
}) {
  const secure = Boolean(prompt.secureConfiguration);
  // An answer survives leaving the chat and coming back. A secret is never held.
  const [secret, setSecret] = useState("");
  const [answer, setAnswer] = useHeldDraft(`question:${draftKey}`);
  const value = secure ? secret : answer;
  const setValue = secure ? setSecret : setAnswer;
  const background = isBackgroundChatUserInputPrompt(prompt);
  const canSubmit = !pending && (secure ? value.length > 0 : value.trim().length > 0);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    if (secure) {
      setSecret("");
      onSubmit({ kind: "secure_configuration", secret });
    } else if (prompt.kind === "single_select") onSubmit({ kind: "single_select", optionId: value });
    else onSubmit({ kind: "text", text: value.trim() });
  };
  return (
    <form
      onSubmit={submit}
      className="mt-3 border-t border-line-subtle pt-3 text-sm"
      aria-label="Pending question"
      tabIndex={-1}
      data-chat-waiting-decision=""
    >
      <h3 className="flex items-start gap-2 font-semibold text-fg">
        <Clock aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-status-waiting" />
        {prompt.title || "Your input is needed"}
      </h3>
      {background ? (
        <p role="status" aria-live="polite" className="mt-1 text-xs text-fg-muted">
          Optional · Work continues
        </p>
      ) : null}
      <p className="mt-1 text-fg-secondary">{prompt.question}</p>
      {background ? (
        <p className="mt-1 text-xs text-fg-muted">
          Answer while this turn is active. Your reply is saved and can be used at the next model step. Do not enter
          credentials here.
        </p>
      ) : null}
      {prompt.secureConfiguration ? (
        <>
          <label className="mt-2 block text-xs text-fg-secondary">
            {prompt.secureConfiguration.secretFieldLabel}
            <input
              type="password"
              autoComplete="new-password"
              value={value}
              disabled={pending}
              onChange={(event) => setValue(event.target.value)}
              className="mt-1 block min-h-9 w-full rounded-md border border-line-control bg-canvas px-2 text-md sm:text-sm text-fg"
            />
          </label>
          <p className="mt-1 text-xs text-fg-muted">
            Your answer is sent to GoatCitadel, checked and stored in the OS keychain. It is kept out of Chat, model
            context and memory.
          </p>
        </>
      ) : prompt.kind === "single_select" ? (
        <div role="radiogroup" aria-label={prompt.question} className="mt-2 divide-y divide-line-subtle">
          {(prompt.options ?? []).map((option) => (
            <label key={option.optionId} className="flex items-start gap-2 py-2 text-fg-secondary">
              <input
                type="radio"
                name={`prompt-${prompt.promptId}`}
                value={option.optionId}
                checked={value === option.optionId}
                disabled={pending}
                onChange={() => setValue(option.optionId)}
                className="mt-1"
              />
              <span>
                <strong className="block text-fg">{option.label}</strong>
                {option.description ? <span className="block text-xs text-fg-muted">{option.description}</span> : null}
              </span>
            </label>
          ))}
        </div>
      ) : (
        <label className="mt-2 block text-xs text-fg-secondary">
          Your response
          {prompt.multiline ? (
            <textarea
              value={value}
              disabled={pending}
              placeholder={prompt.placeholder}
              onChange={(event) => setValue(event.target.value)}
              className="mt-1 block min-h-20 w-full rounded-md border border-line-control bg-canvas p-2 text-md sm:text-sm text-fg"
            />
          ) : (
            <input
              type="text"
              value={value}
              disabled={pending}
              placeholder={prompt.placeholder}
              onChange={(event) => setValue(event.target.value)}
              className="mt-1 block min-h-9 w-full rounded-md border border-line-control bg-canvas px-2 text-md sm:text-sm text-fg"
            />
          )}
        </label>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={!canSubmit}>
          {pending ? "Submitting…" : prompt.submitLabel?.trim() || "Submit response"}
        </Button>
        {background && onSkip ? (
          <Button type="button" size="sm" disabled={pending} onClick={onSkip}>
            Skip question
          </Button>
        ) : null}
      </div>
    </form>
  );
}
