import {
  AgentSpecialistSchema,
  BUILTIN_AGENT_PROFILES,
  renderSpecialistInstructions,
  SPECIALIST_FIELD_LIMITS,
  type AgentSpecialist,
} from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";

const fields = [
  ["whenToUse", "When to use", "Which tasks benefit from this specialty?", 2],
  ["approach", "How to work", "Describe the steps this specialist should follow.", 4],
  ["verification", "What to verify", "What proof should it check before reporting success?", 4],
  ["boundaries", "Limits", "What should it leave to you or another role?", 4],
  ["handoff", "What to return", "Describe the result and what to flag if it is blocked.", 2],
] as const;
const blank: AgentSpecialist = { whenToUse: "", approach: "", verification: "", boundaries: "", handoff: "" };

export function LibraryAgentSpecialist({
  value,
  defaults,
  disabled,
  archived,
  workspaceId,
  onChange,
}: {
  value?: AgentSpecialist;
  defaults?: AgentSpecialist;
  disabled: boolean;
  archived: boolean;
  workspaceId: string;
  onChange: (value: AgentSpecialist | undefined) => void;
}) {
  const parsed = AgentSpecialistSchema.safeParse(value);
  const atDefaults = defaults && fields.every(([key]) => defaults[key] === value?.[key]);
  return (
    <section className="min-w-0 space-y-3" aria-label="Specialist instructions">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-md font-semibold">Specialist instructions</h3>
          {value && !disabled ? (
            <Button size="sm" variant="ghost" disabled={atDefaults} onClick={() => onChange(defaults)}>
              {defaults ? "Use built-in defaults" : "Remove instructions from draft"}
            </Button>
          ) : null}
        </div>
        <p className="text-sm text-fg-secondary">
          {archived ? (
            "Restore this profile before assigning it new work."
          ) : (
            <>
              In{" "}
              <NativeOwnerLink href="/chat" scope={workspaceId}>
                Chat
              </NativeOwnerLink>
              , choose this role under Conversation → Subagents and coding delegates. These instructions guide new tasks
              without changing tool access or approvals.
            </>
          )}
        </p>
      </div>
      {value ? (
        <>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            {fields.map(([key, label, placeholder, rows]) => {
              const limit = SPECIALIST_FIELD_LIMITS[key];
              const issue = parsed.error?.issues.find((error) => error.path[0] === key);
              const remaining = limit - value[key].length;
              return (
                <div
                  key={key}
                  className={key === "verification" || key === "boundaries" ? "min-w-0" : "min-w-0 sm:col-span-2"}
                >
                  <Field
                    label={label}
                    required
                    help={remaining < 60 ? `${plural(remaining, "character")} left` : undefined}
                    error={
                      issue && value[key] ? (value[key].trim() ? issue.message : "Enter more than spaces.") : undefined
                    }
                  >
                    {(props) => (
                      <textarea
                        {...props}
                        className="block min-h-16 max-h-72 w-full min-w-0 resize-y rounded-md border border-line bg-raised p-2 text-base text-fg [field-sizing:content]"
                        rows={rows}
                        maxLength={limit}
                        placeholder={placeholder}
                        disabled={disabled}
                        value={value[key]}
                        onChange={(event) => onChange({ ...value, [key]: event.target.value })}
                      />
                    )}
                  </Field>
                </div>
              );
            })}
          </div>
          {parsed.success ? (
            <details className="border-y border-line-subtle text-sm">
              <summary className="cursor-pointer py-3 font-medium">Preview delegated instructions</summary>
              <p className="wrap-anywhere whitespace-pre-wrap pb-3 text-fg-secondary">
                {renderSpecialistInstructions(parsed.data)}
              </p>
            </details>
          ) : (
            <p className="text-sm text-fg-secondary">
              Complete all five fields to preview and save these instructions.
            </p>
          )}
        </>
      ) : disabled ? (
        <p className="text-sm text-fg-muted">No specialist instructions saved.</p>
      ) : (
        <div className="flex flex-wrap items-end gap-3">
          <Button onClick={() => onChange(blank)}>Write instructions</Button>
          <Field label="Start from a built-in role">
            {(props) => (
              <select
                {...props}
                className="max-w-full rounded-md border border-line bg-raised p-2 text-fg"
                value=""
                onChange={(event) =>
                  onChange(BUILTIN_AGENT_PROFILES.find((seed) => seed.agentId === event.target.value)?.specialist)
                }
              >
                <option value="">Choose a specialty</option>
                {BUILTIN_AGENT_PROFILES.map((seed) => (
                  <option key={seed.agentId} value={seed.agentId}>
                    {seed.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
      )}
    </section>
  );
}
