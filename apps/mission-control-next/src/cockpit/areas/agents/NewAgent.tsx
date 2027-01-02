import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { hasSessionDraft } from "../../../features/native-routes/library/session-drafts";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { AreaHeader } from "../../ui/AreaHeader";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { ChoiceCards, type Choice } from "../../ui/ChoiceCards";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { AgentEditor, agentDraftKey } from "./AgentEditor";
import { EMPTY_DRAFT, type AgentDraft } from "./agent-draft";
import { agentHref, NEW_AGENT_HREF, TEMPLATES_HREF } from "./agents-links";
import { agentListQuery } from "./agents-queries";
import { DuplicateAgentForm } from "./DuplicateAgentForm";
import { DescribeAgent, useAgentDescription } from "./templates/DescribeAgent";
import { ImportAgentFile } from "./templates/ImportAgentFile";
import { keepingNewAgent, StartAgent } from "./templates/StartAgent";
import { BUILTIN_TEMPLATES, MORE_TEMPLATES } from "./templates/starting-drafts";

type Start = "describe" | "template" | "scratch" | "copy" | "import";
const STARTS: readonly Choice<Start>[] = [
  {
    id: "describe",
    title: "Describe it",
    description: "Say what you need. GoatCitadel writes a draft for you to check.",
  },
  {
    id: "template",
    title: "Start from a template",
    description: `${plural(BUILTIN_TEMPLATES.length + MORE_TEMPLATES.length, "way")} of working you can change.`,
  },
  { id: "scratch", title: "Start from scratch", description: "Name it and write your own instructions." },
  { id: "copy", title: "Copy one of your agents", description: "Keeps its settings under a new name." },
  { id: "import", title: "Import a file", description: "Checked and shown to you before anything is saved." },
];

/** An unfinished new agent opens straight in the editor, unless the address names a starting point. */
export function NewAgent({ workspaceId, start }: { workspaceId: string; start?: string }) {
  const named = STARTS.find(({ id }) => id === start)?.id;
  const { navigate } = useCockpitRoute();
  const [editing, setEditing] = useState(() => !named && hasSessionDraft(agentDraftKey()));
  function edit() {
    setEditing(true);
    // Without the starting point in the address, coming back to it opens the editor again.
    if (start) keepingNewAgent(() => navigate(NEW_AGENT_HREF, { replace: true }));
  }
  return editing ? (
    <AgentEditor workspaceId={workspaceId} />
  ) : (
    <StartingPoint workspaceId={workspaceId} first={named} onEdit={edit} />
  );
}

function StartingPoint({ workspaceId, first, onEdit }: { workspaceId: string; first?: Start; onEdit: () => void }) {
  const { navigate } = useCockpitRoute();
  const [start, setStart] = useState<Start>(first ?? "describe");
  const [next, setNext] = useState<AgentDraft>();
  const [, setDescribed] = useAgentDescription();
  return (
    <>
      <AreaHeader title="New agent" description="Choose a starting point. You can change everything later." />
      {hasSessionDraft(agentDraftKey()) ? (
        <Callout announce={false}>
          <span className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 basis-64">You have an unfinished new agent.</span>
            <Button size="sm" onClick={onEdit}>
              Go on with it
            </Button>
          </span>
        </Callout>
      ) : null}
      <div className="grid items-start gap-6 md:grid-cols-2">
        <ChoiceCards label="Starting point" choices={STARTS} selected={start} onChoose={setStart} />
        <div className="grid min-w-0 gap-4">
          {start === "describe" ? <DescribeAgent workspaceId={workspaceId} onContinue={setNext} /> : null}
          {start === "template" ? (
            <>
              <p className="text-sm text-fg-secondary">
                Pick a template to fill in the instructions. It won&apos;t switch on tools or skills.
              </p>
              <div>
                <Button variant="primary" onClick={() => navigate(TEMPLATES_HREF)}>
                  Browse templates
                </Button>
              </div>
            </>
          ) : null}
          {start === "scratch" ? (
            <>
              <p className="text-sm text-fg-secondary">
                You&apos;ll start with a name and five short instruction fields. Its model, skills and tools follow your
                own settings until you change them.
              </p>
              <div>
                <Button variant="primary" onClick={() => setNext(EMPTY_DRAFT)}>
                  Continue
                </Button>
              </div>
            </>
          ) : null}
          {start === "copy" ? <CopyAgent onCopied={(agentId) => navigate(agentHref(agentId))} /> : null}
          {start === "import" ? <ImportAgentFile workspaceId={workspaceId} onContinue={setNext} /> : null}
        </div>
      </div>
      {next ? (
        <StartAgent
          next={next}
          onStarted={() => {
            // A draft that wasn't used stays, because it may have cost something.
            if (start === "describe") setDescribed({ text: "" });
            onEdit();
          }}
          onCancel={() => setNext(undefined)}
        />
      ) : null}
    </>
  );
}

function CopyAgent({ onCopied }: { onCopied: (agentId: string) => void }) {
  const [sourceId, setSourceId] = useState("");
  const agents = useQuery(agentListQuery());
  const sources = agents.data?.items.filter((agent) => agent.lifecycleStatus === "active") ?? [];
  const source = sources.find((agent) => agent.agentId === sourceId);
  return (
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
        <DuplicateAgentForm key={source.agentId} agent={source} onCopied={(copy) => onCopied(copy.agentId)} />
      ) : null}
    </>
  );
}
