import type { AgentProfileRecord } from "@goatcitadel/contracts";
import { AgentNotes } from "./AgentNotes";
import { Callout } from "../../ui/Callout";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { fieldError, patchDraft, type EditorSectionProps } from "./editor-section";
import type { AgentDraft } from "./agent-draft";

export function MemorySection({
  agent,
  draft,
  onChange,
  disabled,
  workspaceId,
}: EditorSectionProps & { agent?: AgentProfileRecord }) {
  const own = draft.memory === "own";
  return (
    <>
      <Field label="Memory" help="Applies to everything this agent does.">
        {(props) => (
          <select
            {...props}
            className={`${cockpitInputClass} sm:max-w-sm`}
            disabled={disabled}
            value={draft.memory}
            onChange={(event) => patchDraft(onChange, { memory: event.target.value as AgentDraft["memory"] })}
          >
            <option value="">Same as Chat</option>
            <option value="read_only">Read only: can look things up, never saves</option>
            <option value="own">Its own notes: only this agent can read them</option>
            <option value="off">Off: doesn&apos;t read or save</option>
          </select>
        )}
      </Field>
      <Callout announce={false}>
        {own
          ? "This agent doesn't read or save shared memory. It finds a note only in the workspace and project where it made it. What it writes in a chat is part of that chat. When it works for another agent, it can't use its notes."
          : "Memory is shared by every agent in a workspace, except an agent's own notes."}
      </Callout>
      {agent ? <AgentNotes agentId={agent.agentId} workspaceId={workspaceId} expected={own} /> : null}
    </>
  );
}

const LIMITS = [
  { key: "costUsd", label: "Cost in US dollars", inputMode: "decimal" },
  { key: "minutes", label: "Minutes", inputMode: "decimal" },
  { key: "toolCalls", label: "Tool calls", inputMode: "numeric" },
] as const;

export function LimitsSection({ draft, onChange, disabled, problems }: EditorSectionProps) {
  return (
    <>
      <p className="text-sm text-fg-secondary">
        Limits for each run. Leave a limit blank for none. Your daily spending limit still applies. Cost is checked
        before each model call, so a run can pass it by one call.
      </p>
      <div className="grid gap-4 sm:grid-cols-3">
        {LIMITS.map(({ key, label, inputMode }) => (
          <Field key={key} label={label} error={fieldError(problems, key)}>
            {(props) => (
              <input
                {...props}
                inputMode={inputMode}
                autoComplete="off"
                className={cockpitInputClass}
                placeholder="No limit"
                disabled={disabled}
                value={draft[key]}
                onChange={(event) => patchDraft(onChange, { [key]: event.target.value })}
              />
            )}
          </Field>
        ))}
      </div>
    </>
  );
}
