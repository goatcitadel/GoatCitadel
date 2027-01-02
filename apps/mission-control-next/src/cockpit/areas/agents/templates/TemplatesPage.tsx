import { useState } from "react";
import { useCockpitRoute } from "../../../app/use-cockpit-route";
import { AreaHeader } from "../../../ui/AreaHeader";
import { Button } from "../../../ui/Button";
import { Section } from "../../../ui/Section";
import type { AgentDraft } from "../agent-draft";
import { AgentIconTile } from "../AgentIconTile";
import { NEW_AGENT_HREF } from "../agents-links";
import { StartAgent } from "./StartAgent";
import { BUILTIN_TEMPLATES, MORE_TEMPLATES, type StartingTemplate } from "./starting-drafts";

/** The Templates tab. Choosing one fills in the editor of a new agent; nothing is saved here. */
export function TemplatesPage() {
  const { navigate } = useCockpitRoute();
  const [next, setNext] = useState<AgentDraft>();
  return (
    <>
      <AreaHeader
        title="Templates"
        description="Ways of working to start from. A template only fills in the editor. It never switches on tools, skills or accounts."
      />
      <Section
        title="Built in"
        description="How the agents that come with GoatCitadel work."
        className="border-t-0 pt-0"
      >
        <Rows templates={BUILTIN_TEMPLATES} onUse={({ draft }) => setNext(draft)} />
      </Section>
      <Section
        title="More starting points"
        description="Each scored better than Goatherder on its own in a small test. Try one on your own work before you rely on it."
      >
        <Rows templates={MORE_TEMPLATES} onUse={({ draft }) => setNext(draft)} />
      </Section>
      {next ? (
        <StartAgent next={next} onStarted={() => navigate(NEW_AGENT_HREF)} onCancel={() => setNext(undefined)} />
      ) : null}
    </>
  );
}

function Rows({
  templates,
  onUse,
}: {
  templates: readonly StartingTemplate[];
  onUse: (template: StartingTemplate) => void;
}) {
  return (
    <ul className="grid grid-cols-1 gap-x-8 md:grid-cols-2">
      {templates.map((template) => (
        <li key={template.id} className="flex min-w-0 items-start gap-3 border-t border-line-subtle py-3">
          <AgentIconTile {...template.look} small />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-fg">{template.name}</h3>
            <p className="text-sm text-fg-secondary">{template.summary}</p>
          </div>
          <Button size="sm" aria-label={`Use ${template.name}`} onClick={() => onUse(template)}>
            Use
          </Button>
        </li>
      ))}
    </ul>
  );
}
