import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { HookFailPolicy, HookRecord } from "@goatcitadel/contracts";
import {
  hookEditErrors,
  type HookEditForm as HookEdits,
} from "../../../features/native-routes/settings/sections/hooks-owner-binding";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { HOOK_FAIL_POLICY_LABELS, HOOK_MODE_LABELS, presentHookTrigger } from "./settings-vocabulary";

const FAIL_POLICIES = Object.keys(HOOK_FAIL_POLICY_LABELS) as HookFailPolicy[];

/** What can change on a saved hook. Its endpoint and secret are never read back, so both start empty and empty keeps them. */
export function HookEditForm({
  hook,
  form,
  locked,
  outcome,
  onChange,
  onReview,
  onClose,
}: {
  hook: HookRecord;
  form: HookEdits;
  locked: boolean;
  /** What the last action said, next to the button that caused it. */
  outcome: ReactNode;
  onChange: (form: HookEdits) => void;
  onReview: () => void;
  onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const editor = useRef<HTMLFormElement>(null);
  // Problems show once a review was asked for, then clear as each field is fixed.
  const [refused, setRefused] = useState(0);
  const errors = refused ? hookEditErrors(form) : {};
  useEffect(() => heading.current?.focus(), []);
  useEffect(() => {
    if (refused) editor.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refused]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (Object.keys(hookEditErrors(form)).length) setRefused((count) => count + 1);
    else onReview();
  };
  const webhook = hook.action.type === "webhook" ? hook.action.webhook : undefined;
  const set = (name: "label" | "priority" | "timeoutSeconds" | "url" | "secret") => ({
    className: cockpitInputClass,
    value: form[name],
    onChange: (event: { target: { value: string } }) => onChange({ ...form, [name]: event.target.value }),
  });
  return (
    <section aria-label="Edit hook" className="space-y-3 border-t border-line-subtle pt-4">
      <h4 ref={heading} tabIndex={-1} className="break-words text-md font-semibold">
        Edit {hook.label}
      </h4>
      <dl className="cockpit-definition-grid grid gap-x-3 gap-y-2 text-sm">
        <dt>Event</dt>
        <dd className="break-words">{presentHookTrigger(hook.trigger)}</dd>
        <dt>Mode</dt>
        <dd>{HOOK_MODE_LABELS[hook.mode] ?? "Unknown mode"}</dd>
        <dt>Payload</dt>
        <dd>Metadata only</dd>
      </dl>
      <p className="text-sm text-fg-secondary">
        A hook keeps its event and mode. To use others, register a new hook. Hooks can't send content yet, only
        metadata.
      </p>
      <form ref={editor} noValidate className="space-y-3" onSubmit={submit}>
        <fieldset disabled={locked} className="grid gap-3 sm:grid-cols-2">
          <legend className="sr-only">Hook settings</legend>
          <div className="sm:col-span-2">
            <Field label="Hook label" required error={errors.label}>
              {(props) => <input {...props} {...set("label")} />}
            </Field>
          </div>
          <Field label="Priority" help="Hooks with a higher number run first." error={errors.priority}>
            {(props) => <input {...props} {...set("priority")} type="number" step={1} />}
          </Field>
          <Field
            label="Timeout (seconds)"
            help={errors.timeoutSeconds ? undefined : "0.25 to 60 seconds."}
            error={errors.timeoutSeconds}
          >
            {(props) => <input {...props} {...set("timeoutSeconds")} type="number" step="any" />}
          </Field>
          <div className="sm:col-span-2">
            <Field
              label="Failure policy"
              help={hook.mode === "observe" ? "This hook only observes, so nothing stops when it fails." : undefined}
            >
              {(props) => (
                <select
                  {...props}
                  className={cockpitInputClass}
                  disabled={hook.mode === "observe"}
                  value={form.failPolicy}
                  onChange={(event) => onChange({ ...form, failPolicy: event.target.value as HookFailPolicy })}
                >
                  {FAIL_POLICIES.map((value) => (
                    <option key={value} value={value}>
                      {HOOK_FAIL_POLICY_LABELS[value]}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          {webhook ? (
            <>
              <div className="sm:col-span-2">
                <Field
                  label="New HTTPS endpoint"
                  help="The saved address isn't shown. Leave this empty to keep it."
                  error={errors.url}
                >
                  {(props) => <input {...props} {...set("url")} type="url" autoComplete="off" spellCheck={false} />}
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field
                  label="New signing secret"
                  help={
                    webhook.secretRef || webhook.secret
                      ? "The saved secret isn't shown. Leave this empty to keep it."
                      : "No secret is saved. This hook can't be turned on until you enter one."
                  }
                >
                  {(props) => <input {...props} {...set("secret")} type="password" autoComplete="new-password" />}
                </Field>
              </div>
            </>
          ) : null}
        </fieldset>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" disabled={locked}>
            Review changes
          </Button>
          <Button onClick={onClose}>Close editor</Button>
        </div>
      </form>
      {outcome}
    </section>
  );
}
