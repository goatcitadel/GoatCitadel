import { useState } from "react";
import { X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import type { ToolGroupId } from "@goatcitadel/contracts";
import { skillListQuery } from "../../data/capability-skills-query";
import { toolListQuery } from "../../data/capability-tools-query";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { DisclosureSummary } from "../../ui/DisclosureSummary";
import { Field } from "../../ui/Field";
import { IconButton } from "../../ui/IconButton";
import { cockpitInputClass } from "../../ui/input-class";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { Section } from "../../ui/Section";
import { Switch } from "../../ui/Switch";
import { lines } from "./agent-draft";
import { CheckRow } from "./CheckRow";
import { EDITOR_TEXTAREA, patchDraft, type EditorSectionProps } from "./editor-section";
import { CONNECTED_SERVICES } from "./tool-patterns";

/** Adds or takes away one line, and leaves what else was typed alone. */
const withLine = (text: string, line: string, present: boolean) =>
  [...lines(text).filter((entry) => entry !== line), ...(present ? [line] : [])].join("\n");

export function ToolsSection(props: EditorSectionProps) {
  return (
    <>
      <Skills {...props} />
      <Tools {...props} />
    </>
  );
}

function Skills({ draft, onChange, disabled, workspaceId }: EditorSectionProps) {
  const query = useQuery(skillListQuery(workspaceId));
  const skills = query.data?.items ?? [];
  const only = draft.skillMode === "only";
  const listed = only ? draft.skillIds : draft.skillAlways;
  const offered = skills.filter((skill) => skill.callable && !listed.includes(skill.skillId));
  const setListed = (ids: string[]) => patchDraft(onChange, only ? { skillIds: ids } : { skillAlways: ids });
  const remove = (id: string) =>
    patchDraft(onChange, {
      skillIds: draft.skillIds.filter((entry) => entry !== id),
      skillAlways: draft.skillAlways.filter((entry) => entry !== id),
    });
  return (
    <Section title="Skills" headingLevel={3}>
      <div className="grid gap-4">
        <Field label="Which skills">
          {(props) => (
            <select
              {...props}
              className={`${cockpitInputClass} sm:max-w-sm`}
              disabled={disabled}
              value={draft.skillMode}
              onChange={({ target: { value } }) =>
                // Skills that always load stay on the list, which must hold every one of them.
                patchDraft(
                  onChange,
                  value === "only"
                    ? { skillMode: "only", skillIds: [...new Set([...draft.skillIds, ...draft.skillAlways])] }
                    : { skillMode: "inherit" },
                )
              }
            >
              <option value="inherit">All the skills you have switched on</option>
              <option value="only">Only the ones I choose</option>
            </select>
          )}
        </Field>
        {query.isError ? (
          <Callout announce={false} tone="error">
            <span className="flex flex-wrap items-center gap-2">
              Your skills couldn&apos;t be read.
              <Button size="sm" onClick={() => void query.refetch()}>
                Try again
              </Button>
            </span>
          </Callout>
        ) : null}
        {listed.length ? (
          <ul className="divide-y divide-line-subtle border-y border-line-subtle">
            {listed.map((id) => {
              const skill = skills.find((entry) => entry.skillId === id);
              const problem = query.data && (!skill ? "Not installed" : skill.callable ? "" : "Switched off");
              return (
                <li key={id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                  <span className="min-w-0 flex-1 basis-40 wrap-anywhere">
                    <span className="font-medium text-fg">{skill?.name ?? id}</span>
                    {problem ? <span className="text-status-waiting"> · {problem}, so it won&apos;t load</span> : null}
                    {skill?.leftOutOfWorkspace ? (
                      <span className="text-status-waiting"> · Left out of this workspace</span>
                    ) : null}
                  </span>
                  {only ? (
                    <label className="flex items-center gap-2 text-fg-secondary max-sm:min-h-11">
                      <input
                        type="checkbox"
                        className="size-4 accent-accent"
                        aria-label={`Always load ${skill?.name ?? id}`}
                        disabled={disabled}
                        checked={draft.skillAlways.includes(id)}
                        onChange={({ target: { checked } }) =>
                          patchDraft(onChange, {
                            skillAlways: checked
                              ? [...draft.skillAlways, id]
                              : draft.skillAlways.filter((entry) => entry !== id),
                          })
                        }
                      />
                      Always load
                    </label>
                  ) : (
                    <span className="text-fg-muted">Always loads</span>
                  )}
                  {disabled ? null : (
                    <IconButton
                      label={`Remove ${skill?.name ?? id}`}
                      icon={<X aria-hidden="true" className="size-4" />}
                      className="max-sm:size-11"
                      onClick={() => remove(id)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        ) : only ? (
          <p className="text-sm text-fg-secondary">No skills yet, so this agent uses none.</p>
        ) : null}
        {disabled ? null : (
          <Field
            label={only ? "Add a skill" : "Add a skill that always loads"}
            help="A skill that always loads is read for every message, when it fits. The others load when they match the task."
          >
            {(props) => (
              <select
                {...props}
                className={`${cockpitInputClass} sm:max-w-sm`}
                value=""
                disabled={!offered.length}
                onChange={({ target: { value } }) => {
                  if (value) setListed([...listed, value]);
                }}
              >
                <option value="">{query.isPending ? "Reading your skills…" : "Choose a skill"}</option>
                {offered.map((skill) => (
                  <option key={skill.skillId} value={skill.skillId}>
                    {skill.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
      </div>
    </Section>
  );
}

function Tools({ draft, onChange, disabled, workspaceId }: EditorSectionProps) {
  const query = useQuery(toolListQuery(workspaceId));
  const [exact, setExact] = useState(Boolean(draft.toolDeny || lines(draft.toolNames).some(isExact)));
  const only = draft.toolMode === "only";
  const groups = query.data?.groups.filter((group) => group.state !== "always_on") ?? [];
  const set = (change: Parameters<typeof patchDraft>[1]) => patchDraft(onChange, change);
  const toggle = (id: ToolGroupId, on: boolean) =>
    onChange((current) => ({
      ...current,
      toolGroups: on ? [...current.toolGroups, id] : current.toolGroups.filter((entry) => entry !== id),
    }));
  return (
    <Section
      title="Tools it may use"
      headingLevel={3}
      description="Turning one on never grants access you haven't already allowed."
    >
      <div className="grid gap-4">
        <Field label="Which tools">
          {(props) => (
            <select
              {...props}
              className={`${cockpitInputClass} sm:max-w-sm`}
              disabled={disabled}
              value={draft.toolMode}
              onChange={({ target: { value } }) => set({ toolMode: value === "only" ? "only" : "inherit" })}
            >
              <option value="inherit">All the tools you allow</option>
              <option value="only">Only the ones I choose</option>
            </select>
          )}
        </Field>
        {only ? (
          <>
            {query.isError ? (
              <Callout announce={false} tone="error">
                <span className="flex flex-wrap items-center gap-2">
                  Your tools couldn&apos;t be read.
                  <Button size="sm" onClick={() => void query.refetch()}>
                    Try again
                  </Button>
                </span>
              </Callout>
            ) : null}
            {query.isPending ? <p className="text-sm text-fg-muted">Reading your tools…</p> : null}
            <ul className="divide-y divide-line-subtle border-y border-line-subtle">
              {groups.map((group) => (
                <ToolRow
                  key={group.groupId}
                  label={group.label}
                  description={group.description}
                  off={group.state === "off"}
                  checked={draft.toolGroups.includes(group.groupId)}
                  disabled={disabled}
                  onChange={(on) => toggle(group.groupId, on)}
                />
              ))}
              <ToolRow
                label="Connected services"
                description="The connectors you set up, such as GitHub."
                checked={lines(draft.toolNames).includes(CONNECTED_SERVICES)}
                disabled={disabled}
                onChange={(on) => set({ toolNames: withLine(draft.toolNames, CONNECTED_SERVICES, on) })}
              />
            </ul>
            <p className="text-sm text-fg-secondary">
              It always keeps a few basics, such as asking you a question and telling the time.
            </p>
          </>
        ) : null}
        <CheckRow
          label="Ask me before every connected-service action"
          help="Stricter than your usual setting. Standing permissions won't skip it."
          checked={lines(draft.toolAsk).includes(CONNECTED_SERVICES)}
          disabled={disabled}
          onChange={(on) => set({ toolAsk: withLine(draft.toolAsk, CONNECTED_SERVICES, on) })}
        />
        <details open={exact} onToggle={(event) => setExact(event.currentTarget.open)} className="text-sm">
          <DisclosureSummary className="w-fit cursor-pointer py-3 font-medium sm:py-1">
            Exact tool names
          </DisclosureSummary>
          <div className="grid gap-4 pt-3">
            {only ? (
              <NameList
                label="Also allow"
                help="One per line. Use * for any text, such as git.*"
                value={draft.toolNames}
                disabled={disabled}
                onChange={(toolNames) => set({ toolNames })}
              />
            ) : null}
            <NameList
              label="Never allow"
              help="One per line. This wins over everything above."
              value={draft.toolDeny}
              disabled={disabled}
              onChange={(toolDeny) => set({ toolDeny })}
            />
            <NameList
              label="Always ask me first"
              help="One per line."
              value={draft.toolAsk}
              disabled={disabled}
              onChange={(toolAsk) => set({ toolAsk })}
            />
            <Field label="Suggested tools" help="A note for people, separated by commas. It turns nothing on or off.">
              {(props) => (
                <input
                  {...props}
                  className={cockpitInputClass}
                  disabled={disabled}
                  value={draft.defaultTools}
                  onChange={(event) => set({ defaultTools: event.target.value })}
                />
              )}
            </Field>
            <p className="text-fg-secondary">
              See every tool&apos;s name in{" "}
              <NativeOwnerLink scope="agent-tools" href="/capabilities/tools">
                Capabilities › Tools
              </NativeOwnerLink>
              .
            </p>
          </div>
        </details>
      </div>
    </Section>
  );
}

const isExact = (name: string) => name !== CONNECTED_SERVICES;

function ToolRow({
  label,
  description,
  off = false,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  off?: boolean;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <li className="flex items-start gap-3 py-2.5 text-sm">
      <span className="min-w-0 flex-1">
        <span className="font-medium text-fg">{label}</span>
        <span className="block text-fg-secondary">{description}</span>
        {off ? (
          <span className="block text-fg-muted">
            Off in Capabilities, so this has no effect until you switch it on there.
          </span>
        ) : null}
      </span>
      <Switch checked={checked} onCheckedChange={onChange} label={label} disabled={disabled} />
    </li>
  );
}

function NameList({
  label,
  help,
  value,
  disabled,
  onChange,
}: {
  label: string;
  help: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} help={help}>
      {(props) => (
        <textarea
          {...props}
          rows={2}
          spellCheck={false}
          className={`${EDITOR_TEXTAREA} font-mono`}
          disabled={disabled}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}
