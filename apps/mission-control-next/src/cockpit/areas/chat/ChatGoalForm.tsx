import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  CHAT_GOAL_BUDGET_CHOICES,
  CHAT_GOAL_COMMAND_MAX,
  CHAT_GOAL_STEP_CHOICES,
  CHAT_GOAL_TEXT_MAX,
  DEFAULT_CHAT_GOAL_BUDGET_USD,
  DEFAULT_CHAT_GOAL_STEPS,
  type ChatGoalRunStartInput,
} from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { cockpitInputClass } from "../../ui/input-class";
import { goalMoney } from "./chat-goal-text";

/** The default comes first, as the choice most goals keep. */
const defaultFirst = (choices: readonly number[], first: number) => [
  first,
  ...choices.filter((choice) => choice !== first),
];
const STEPS = defaultFirst(CHAT_GOAL_STEP_CHOICES, DEFAULT_CHAT_GOAL_STEPS);
const BUDGETS = defaultFirst(CHAT_GOAL_BUDGET_CHOICES, DEFAULT_CHAT_GOAL_BUDGET_USD);
const COMMAND_HELP =
  "GoatCitadel runs exactly this command after each step. Starting the goal allows it for this goal only.";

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
  const [maxSteps, setMaxSteps] = useState<number>(DEFAULT_CHAT_GOAL_STEPS);
  const [budgetUsd, setBudgetUsd] = useState<number>(DEFAULT_CHAT_GOAL_BUDGET_USD);
  const goalInput = useRef<HTMLTextAreaElement>(null);
  useEffect(() => goalInput.current?.focus(), []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pending || !goal.trim()) return;
    const checkCommand = checksAvailable ? command.trim() : "";
    onStart({ goal: goal.trim(), ...(checkCommand ? { checkCommand } : {}), maxSteps, budgetUsd });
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
      <div className="grid grid-cols-2 gap-3">
        <Field label="Stop after">
          {(field) => (
            <select
              {...field}
              value={maxSteps}
              onChange={(event) => setMaxSteps(Number(event.target.value))}
              className={cockpitInputClass}
            >
              {STEPS.map((steps) => (
                <option key={steps} value={steps}>
                  {plural(steps, "step")}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Spend at most">
          {(field) => (
            <select
              {...field}
              value={budgetUsd}
              onChange={(event) => setBudgetUsd(Number(event.target.value))}
              className={cockpitInputClass}
            >
              {BUDGETS.map((budget) => (
                <option key={budget} value={budget}>
                  {goalMoney(budget)}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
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
