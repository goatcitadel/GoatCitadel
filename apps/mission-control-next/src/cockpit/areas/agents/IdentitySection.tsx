import { AGENT_ICONS, AGENT_TINTS, type AgentProfileRecord } from "@goatcitadel/contracts";
import { DisclosureSummary } from "../../ui/DisclosureSummary";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { AgentIconTile } from "./AgentIconTile";
import { agentLook } from "./agent-view";
import { suggestedRoleId } from "./agent-draft";
import { EDITOR_TEXTAREA, fieldError, patchDraft, type EditorSectionProps } from "./editor-section";

const ICON_NAMES: Readonly<Record<(typeof AGENT_ICONS)[number], string>> = {
  bot: "Robot",
  compass: "Compass",
  code: "Code",
  flask: "Flask",
  telescope: "Telescope",
  server: "Server",
  package: "Package",
  calendar: "Calendar",
  brain: "Brain",
  shield: "Shield",
  file: "Document",
  chart: "Chart",
  branch: "Branch",
  support: "Lifebuoy",
  pen: "Pen",
  palette: "Palette",
};
const TINT_NAMES: Readonly<Record<(typeof AGENT_TINTS)[number], string>> = {
  blue: "Blue",
  indigo: "Indigo",
  violet: "Violet",
  plum: "Plum",
  slate: "Slate",
  teal: "Teal",
};
const PICK =
  "inline-flex items-center justify-center rounded-md border border-transparent p-0.5 transition-colors enabled:hover:border-line-strong aria-pressed:border-accent aria-pressed:inset-ring-1 aria-pressed:inset-ring-accent disabled:opacity-60 max-sm:size-11";

export function IdentitySection({
  draft,
  onChange,
  disabled,
  problems,
  agent,
}: EditorSectionProps & { agent?: AgentProfileRecord }) {
  const look = agentLook({
    roleId: draft.roleId,
    isBuiltin: agent?.isBuiltin ?? false,
    appearance: { icon: draft.icon || undefined, tint: draft.tint || undefined },
  });
  const set = (change: Parameters<typeof patchDraft>[1]) => patchDraft(onChange, change);
  const text = (key: "name" | "title" | "specialties" | "aliases", label: string, help?: string) => (
    <Field label={label} help={help} required={key === "name" || key === "title"} error={fieldError(problems, key)}>
      {(props) => (
        <input
          {...props}
          className={cockpitInputClass}
          disabled={disabled}
          value={draft[key]}
          onChange={(event) => set({ [key]: event.target.value })}
        />
      )}
    </Field>
  );
  return (
    <>
      <div className="flex items-start gap-4">
        <AgentIconTile {...look} />
        <div className="grid min-w-0 gap-2">
          <div role="group" aria-label="Icon" className="flex flex-wrap gap-1">
            {AGENT_ICONS.map((icon) => (
              <button
                key={icon}
                type="button"
                title={ICON_NAMES[icon]}
                aria-label={ICON_NAMES[icon]}
                aria-pressed={look.icon === icon}
                disabled={disabled}
                onClick={() => set({ icon })}
                className={PICK}
              >
                <AgentIconTile icon={icon} tint={look.tint} small />
              </button>
            ))}
          </div>
          <div role="group" aria-label="Color" className="flex flex-wrap gap-1">
            {AGENT_TINTS.map((tint) => (
              <button
                key={tint}
                type="button"
                title={TINT_NAMES[tint]}
                aria-label={TINT_NAMES[tint]}
                aria-pressed={look.tint === tint}
                disabled={disabled}
                onClick={() => set({ tint })}
                className={PICK}
              >
                <AgentIconTile icon={look.icon} tint={tint} small />
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {text("name", "Name")}
        {text("title", "Title", "Its job in a few words, such as Release reviewer.")}
      </div>
      <Field
        label="Short description"
        help="Shown on the agent's card. The model reads it too."
        required
        error={fieldError(problems, "summary")}
      >
        {(props) => (
          <textarea
            {...props}
            rows={2}
            className={EDITOR_TEXTAREA}
            disabled={disabled}
            value={draft.summary}
            onChange={(event) => set({ summary: event.target.value })}
          />
        )}
      </Field>
      <details className="text-sm" open={Boolean(fieldError(problems, "roleId")) || undefined}>
        <DisclosureSummary className="w-fit cursor-pointer py-3 font-medium sm:py-1">
          Search words and ID
        </DisclosureSummary>
        <div className="grid gap-4 pt-3 sm:grid-cols-2">
          {text("aliases", "Also known as", "Other names, separated by commas.")}
          {text("specialties", "Specialties", "Separated by commas. They help you find it.")}
          <Field
            label="Permanent ID"
            help={
              agent
                ? "Used when work is handed to this agent. It can't be changed."
                : "Used when work is handed to this agent. It can't be changed after the first save."
            }
            error={fieldError(problems, "roleId")}
          >
            {(props) => (
              <input
                {...props}
                className={cockpitInputClass}
                disabled={disabled || Boolean(agent)}
                value={draft.roleId}
                placeholder={agent ? undefined : suggestedRoleId(draft.name)}
                onChange={(event) => set({ roleId: event.target.value })}
              />
            )}
          </Field>
        </div>
      </details>
    </>
  );
}
