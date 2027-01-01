import { useState } from "react";
import { Eye } from "lucide-react";
import { renderChatAgentInstructions, SPECIALIST_FIELD_LIMITS, type AgentSpecialist } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { INSTRUCTION_LABELS } from "./agent-settings-diff";
import { EDITOR_TEXTAREA, fieldError, patchDraft, type EditorSectionProps } from "./editor-section";

const HINTS: Readonly<Record<keyof AgentSpecialist, { placeholder: string; rows: number }>> = {
  whenToUse: { placeholder: "Which tasks is this agent good for?", rows: 2 },
  approach: { placeholder: "The steps it should follow.", rows: 4 },
  verification: { placeholder: "What proof should it look for before it says something is done?", rows: 3 },
  boundaries: { placeholder: "What should it leave to you or to another agent?", rows: 2 },
  handoff: { placeholder: "What should the answer contain, and what should it flag when it's stuck?", rows: 2 },
};

export function InstructionsSection({
  draft,
  onChange,
  disabled,
  problems,
  defaults,
}: EditorSectionProps & { defaults?: AgentSpecialist }) {
  const [preview, setPreview] = useState(false);
  const { specialist } = draft;
  const write = (key: keyof AgentSpecialist, value: string) =>
    onChange((current) => ({ ...current, specialist: { ...current.specialist, [key]: value } }));
  const shipped = defaults && INSTRUCTION_LABELS.every(([key]) => defaults[key] === specialist[key]);
  const written = INSTRUCTION_LABELS.every(([key]) => specialist[key].trim());
  return (
    <>
      <p className="text-sm text-fg-secondary">
        Guidance for how this agent works. It never changes what the agent is allowed to do.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => setPreview(true)}>
          <Eye aria-hidden="true" className="size-4" /> See what the model gets
        </Button>
        {defaults && !disabled ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={shipped}
            onClick={() => patchDraft(onChange, { specialist: defaults })}
          >
            Use the built-in instructions
          </Button>
        ) : null}
      </div>
      {INSTRUCTION_LABELS.map(([key, label]) => {
        const left = SPECIALIST_FIELD_LIMITS[key] - specialist[key].length;
        return (
          <Field
            key={key}
            label={label}
            help={left < 60 ? `${plural(left, "character")} left` : undefined}
            error={fieldError(problems, key)}
          >
            {(props) => (
              <textarea
                {...props}
                rows={HINTS[key].rows}
                className={EDITOR_TEXTAREA}
                maxLength={SPECIALIST_FIELD_LIMITS[key]}
                placeholder={HINTS[key].placeholder}
                disabled={disabled}
                value={specialist[key]}
                onChange={(event) => write(key, event.target.value)}
              />
            )}
          </Field>
        );
      })}
      <Dialog
        open={preview}
        onOpenChange={setPreview}
        title="What the model gets"
        description="Added to GoatCitadel's own instructions in a chat that uses this agent, with your unsaved changes."
      >
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-sunken p-3 font-mono text-sm text-fg wrap-anywhere">
          {renderChatAgentInstructions({
            name: draft.name,
            title: draft.title,
            summary: draft.summary,
            instructions: written ? specialist : null,
          })}
        </pre>
        {written ? null : (
          <p className="mt-3 text-sm text-fg-secondary">
            The instructions are left out until all five fields are filled in.
          </p>
        )}
      </Dialog>
    </>
  );
}
