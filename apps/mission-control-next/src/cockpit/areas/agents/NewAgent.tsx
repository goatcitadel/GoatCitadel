import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BUILTIN_AGENT_PROFILES } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { hasSessionDraft, useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { AreaHeader } from "../../ui/AreaHeader";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { ChoiceCards, type Choice } from "../../ui/ChoiceCards";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { AgentEditor, agentDraftKey } from "./AgentEditor";
import { draftFromRole, EMPTY_DRAFT } from "./agent-draft";
import { agentHref } from "./agents-links";
import { agentListQuery } from "./agents-queries";
import { DuplicateAgentForm } from "./DuplicateAgentForm";

type Start = "scratch" | "role" | "copy";
const STARTS: readonly Choice<Start>[] = [
  { id: "scratch", title: "Start from scratch", description: "Name it and write your own instructions." },
  {
    id: "role",
    title: "Start from a built-in role",
    description: "Takes over how that role works, for you to change.",
  },
  { id: "copy", title: "Copy one of your agents", description: "Keeps its settings under a new name." },
];

/** An unfinished new agent opens straight in the editor; otherwise the starting point comes first. */
export function NewAgent({ workspaceId }: { workspaceId: string }) {
  const [editing, setEditing] = useState(() => hasSessionDraft(agentDraftKey()));
  return editing ? <AgentEditor workspaceId={workspaceId} /> : <StartingPoint onEdit={() => setEditing(true)} />;
}

function StartingPoint({ onEdit }: { onEdit: () => void }) {
  const { navigate } = useCockpitRoute();
  const [start, setStart] = useState<Start>("scratch");
  const [roleId, setRoleId] = useState<string>(BUILTIN_AGENT_PROFILES[0]!.roleId);
  const [sourceId, setSourceId] = useState("");
  const draft = useSessionDraft(agentDraftKey(), EMPTY_DRAFT, undefined, { label: "New agent" });
  const agents = useQuery({ ...agentListQuery(), enabled: start === "copy" });
  const sources = agents.data?.items.filter((agent) => agent.lifecycleStatus === "active") ?? [];
  const source = sources.find((agent) => agent.agentId === sourceId);
  return (
    <>
      <AreaHeader title="New agent" description="Choose a starting point. You can change everything later." />
      <div className="grid items-start gap-6 md:grid-cols-2">
        <ChoiceCards label="Starting point" choices={STARTS} selected={start} onChoose={setStart} />
        <div className="grid gap-4">
          {start === "scratch" ? (
            <p className="text-sm text-fg-secondary">
              You&apos;ll start with a name and five short instruction fields. Its model, skills and tools follow your
              own settings until you change them.
            </p>
          ) : null}
          {start === "role" ? (
            <Field label="Built-in role" help="Copies only how it works. It switches on no tools or skills.">
              {(props) => (
                <select
                  {...props}
                  className={cockpitInputClass}
                  value={roleId}
                  onChange={(event) => setRoleId(event.target.value)}
                >
                  {BUILTIN_AGENT_PROFILES.map((seed) => (
                    <option key={seed.roleId} value={seed.roleId}>
                      {seed.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          ) : null}
          {start === "copy" ? (
            <>
              {agents.isError ? (
                <Callout announce={false} tone="error">
                  {describeApiError(agents.error).summary}
                </Callout>
              ) : null}
              <Field label="Agent to copy">
                {(props) => (
                  <select
                    {...props}
                    className={cockpitInputClass}
                    value={sourceId}
                    onChange={(event) => setSourceId(event.target.value)}
                  >
                    <option value="">{agents.isPending ? "Reading your agents…" : "Choose an agent"}</option>
                    {sources.map((agent) => (
                      <option key={agent.agentId} value={agent.agentId}>
                        {agent.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              {source ? (
                <DuplicateAgentForm
                  key={source.agentId}
                  agent={source}
                  onCopied={(copy) => navigate(agentHref(copy.agentId))}
                />
              ) : null}
            </>
          ) : (
            <div>
              <Button
                variant="primary"
                onClick={() => {
                  if (start === "role") draft.setValue(draftFromRole(roleId));
                  onEdit();
                }}
              >
                Continue
              </Button>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
