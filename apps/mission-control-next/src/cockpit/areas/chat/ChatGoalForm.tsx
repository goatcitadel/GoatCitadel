import { useEffect, useRef, useState, type FormEvent } from "react";
import { CHAT_GOAL_COMMAND_MAX, CHAT_GOAL_TEXT_MAX, type ChatGoalRunStartInput } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { cockpitInputClass } from "../../ui/input-class";
import { parseGoalLimit } from "./chat-goal-text";

const COMMAND_HELP =
  "GoatCitadel runs exactly this command after each reply. Starting the goal allows it for this goal only.";

const LIMIT_HELP =
  "Leave empty for no limit. Subscription use counts at API prices. Models with no known price don’t count.";
const LIMIT_ERROR = "Enter an amount such as 5 or 2.50, or leave it empty for no limit.";

export function ChatGoalForm({
  checksAvailable,
  pending,
  scope,
  onStart,
  onCancel,
}: {
  checksAvailable: boolean;
  pending: boolean;
  scope: string;
  onStart: (input: ChatGoalRunStartInput) => void;
  onCancel: () => void;
}) {
  const [goal, setGoal] = useState("");
  const [command, setCommand] = useState("");
  const [limit, setLimit] = useState("");
  const [limitError, setLimitError] = useState<string>();
  const goalInput = useRef<HTMLTextAreaElement>(null);
  const limitInput = useRef<HTMLInputElement>(null);
  useEffect(() => goalInput.current?.focus(), []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pending || !goal.trim()) return;
    const parsed = parseGoalLimit(limit);
    if (!parsed.ok) {
      setLimitError(LIMIT_ERROR);
      limitInput.current?.focus();
      return;
    }
    const { budgetUsd } = parsed;
    const checkCommand = checksAvailable ? command.trim() : "";
    onStart({
      goal: goal.trim(),
      ...(checkCommand ? { checkCommand } : {}),
      ...(budgetUsd === undefined ? {} : { budgetUsd }),
    });
  };

  return (
    <form
      aria-label="Work until this is done"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || pending) return;
        event.stopPropagation();
        onCancel();
      }}
      className="grid min-w-0 gap-3 rounded-md border border-line bg-raised p-3 text-sm"
    >
      <h3 className="font-medium text-fg">Work until this is done</h3>
      <Field label="Goal">
        {(field) => (
          <textarea
            {...field}
            ref={goalInput}
            rows={2}
            maxLength={CHAT_GOAL_TEXT_MAX}
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            className={cockpitInputClass}
          />
        )}
      </Field>
      <Field
        label="Command that must pass (optional)"
        help={checksAvailable ? COMMAND_HELP : "This needs Shell commands in Chat, which is off."}
      >
        {(field) => (
          <input
            {...field}
            type="text"
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            maxLength={CHAT_GOAL_COMMAND_MAX}
            disabled={!checksAvailable}
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            className={`${cockpitInputClass} font-mono`}
          />
        )}
      </Field>
      {checksAvailable ? null : (
        <NativeOwnerLink href="/settings/safety#shell-commands" scope={scope}>
          Open Shell commands in Chat
        </NativeOwnerLink>
      )}
      <Field label="Use at most, in dollars (optional)" help={LIMIT_HELP} error={limitError}>
        {(field) => (
          <input
            {...field}
            ref={limitInput}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            maxLength={20}
            value={limit}
            onChange={(event) => {
              setLimit(event.target.value);
              setLimitError(undefined);
            }}
            className={cockpitInputClass}
          />
        )}
      </Field>
      <div className="flex justify-end gap-2">
        <Button size="sm" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={!goal.trim()}
          loading={pending}
          loadingLabel="Starting…"
        >
          Start
        </Button>
      </div>
    </form>
  );
}
