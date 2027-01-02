import { useState } from "react";
import { Check, Download, History, Play } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import type { AgentProfileRecord } from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { sessionDraftSectionKey, useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import { getDirtySectionKeys, withDraftLeaveDecision } from "../../../features/native-routes/library/use-form-dirty";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { useCockpitTitleDetail } from "../../app/cockpit-title-detail";
import { cn } from "../../lib/cn";
import { AreaHeader } from "../../ui/AreaHeader";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { HeaderAction } from "../../ui/HeaderAction";
import { cockpitInputClass } from "../../ui/input-class";
import { TimeText } from "../../ui/TimeText";
import { AgentInEffect } from "./AgentInEffect";
import { AgentReviewDialog } from "./AgentReviewDialog";
import { agentKeys } from "./agent-keys";
import { agentHistoryHref, agentHref, TESTING_HREF } from "./agents-links";
import {
  AGENT_SECTIONS,
  builtinInstructions,
  changedSections,
  draftFromAgent,
  EMPTY_DRAFT,
  findDraftProblems,
  rebaseDraft,
  settingsFromAgent,
  settingsFromDraft,
  unreadableSections,
  type AgentDraft,
  type AgentSectionId,
} from "./agent-draft";
import { IdentitySection } from "./IdentitySection";
import { InstructionsSection } from "./InstructionsSection";
import { LimitsSection, MemorySection } from "./MemoryAndLimitsSections";
import { ModelSection } from "./ModelSection";
import { ExportAgentDialog } from "./templates/ExportAgentDialog";
import { draftCandidate, savedCandidate, useTestSetup, withCandidate } from "./testing/test-setup";
import { ToolsSection } from "./ToolsSection";

export const agentDraftKey = (agentId = "new") => JSON.stringify(["cockpit-agent", getGatewayApiBaseUrl(), agentId]);

/** The one editor for a new agent and a saved one: six sections over one draft, then a review. */
export function AgentEditor({
  agent,
  available = true,
  workspaceId,
}: {
  agent?: AgentProfileRecord;
  /** False while the saved agent is being read again, so a draft never moves onto half-known settings. */
  available?: boolean;
  workspaceId: string;
}) {
  const { navigate } = useCockpitRoute();
  const client = useQueryClient();
  const defaults = builtinInstructions(agent);
  const test = useTestSetup(workspaceId);
  const saved = agent ? draftFromAgent(agent) : EMPTY_DRAFT;
  const draft = useSessionDraft<AgentDraft>(agentDraftKey(agent?.agentId), saved, agent?.updatedAt, {
    label: agent?.name ?? "New agent",
    available,
    rebase: rebaseDraft,
  });
  const [section, setSection] = useState<AgentSectionId>("identity");
  const [asked, setAsked] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [savedVersion, setSavedVersion] = useState<number>();
  useCockpitTitleDetail(agent?.name ?? "New agent");

  const settings = settingsFromDraft(draft.value, defaults);
  const changed = changedSections(agent ? settingsFromAgent(agent, defaults) : settingsFromDraft(saved), settings);
  const broken = agent ? unreadableSections(agent) : [];
  const problems = findDraftProblems(draft.value, settings, { isNew: !agent, defaults });
  const disabled = agent?.editable === false;
  const stale = draft.hasRemoteChanges;
  function review() {
    setAsked(true);
    setSavedVersion(undefined);
    if (problems.length) setSection(problems[0]!.section);
    else setReviewing(true);
  }
  function testDraft() {
    setAsked(true);
    if (problems.length) {
      setSection(problems[0]!.section);
      return;
    }
    // A saved agent nobody changed is tested as itself.
    test.setValue(withCandidate(agent && !changed.size ? savedCandidate(agent) : draftCandidate(agent, settings)));
    // The draft stays where it is, so leaving has nothing to ask.
    const own = agentDraftKey(agent?.agentId);
    withDraftLeaveDecision(
      getDirtySectionKeys().filter((key) => sessionDraftSectionKey(key) === own),
      () => navigate(TESTING_HREF),
    );
  }
  const sectionProps = {
    draft: draft.value,
    onChange: draft.setValue,
    disabled,
    problems: asked ? problems.filter((problem) => problem.section === section) : [],
    workspaceId,
  };
  return (
    <>
      <AreaHeader
        title={agent?.name ?? "New agent"}
        description={
          agent ? (
            <>
              {agent.title} · Version {agent.revision}, <TimeText value={agent.updatedAt} prefix="saved" />
            </>
          ) : (
            "Only a name, a title and a short description are needed. Everything else can follow your own settings."
          )
        }
        actions={
          <>
            {agent ? (
              <>
                <HeaderAction icon={Download} label="Export" onClick={() => setExporting(true)} />
                <HeaderAction
                  icon={History}
                  label="History"
                  onClick={() => navigate(agentHistoryHref(agent.agentId))}
                />
              </>
            ) : null}
            {agent?.lifecycleStatus === "archived" ? null : (
              <HeaderAction
                icon={Play}
                label={changed.size ? "Test draft" : "Test"}
                disabled={!available || stale || (!agent && !draft.isDirty)}
                onClick={testDraft}
              />
            )}
            {disabled ? null : (
              <HeaderAction
                icon={Check}
                label={agent ? "Review and save" : "Review and create"}
                phoneLabel="Review"
                variant="primary"
                disabled={!available || stale || (Boolean(agent) && !changed.size)}
                onClick={review}
              />
            )}
          </>
        }
      />
      {savedVersion && !draft.isDirty ? <Callout>Saved as version {savedVersion}.</Callout> : null}
      {disabled ? <Callout announce={false}>This agent can&apos;t be edited. You can copy it instead.</Callout> : null}
      {agent?.lifecycleStatus === "archived" ? (
        <Callout announce={false}>This agent is archived, so it gets no new work until you restore it.</Callout>
      ) : null}
      {broken.length ? (
        <Callout announce={false} tone="warning">
          Some saved settings can&apos;t be read by this release: {broken.map((key) => BROKEN_LABELS[key]).join(", ")}.
          A newer release may still read them. Saving here replaces them with what you see below
          {broken.includes("access") ? ", so set any tool limits again first" : ""}.
        </Callout>
      ) : null}
      {stale ? (
        <Callout tone="warning">
          <span className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 basis-64">
              This agent was changed somewhere else after you started. Keep your changes on top of the newest version,
              or discard them.
            </span>
            <Button size="sm" onClick={draft.rebaseToCurrent}>
              Keep my changes
            </Button>
            <Button size="sm" variant="danger" onClick={draft.discard}>
              Discard my changes
            </Button>
          </span>
        </Callout>
      ) : null}
      {asked && problems.length ? (
        <Callout tone="error">
          Fix these first: {[...new Set(problems.map((problem) => labelOf(problem.section)))].join(", ")}.
        </Callout>
      ) : null}
      <div className="flex min-w-0 flex-col gap-5 md:flex-row">
        <SectionMenu section={section} changed={agent ? changed : new Set()} onChoose={setSection} />
        <div className="flex min-w-0 flex-1 flex-col gap-6 lg:flex-row lg:gap-5">
          <section aria-label={labelOf(section)} className="grid min-w-0 flex-1 content-start gap-4">
            <h2 className="font-display text-lg font-semibold text-fg">{labelOf(section)}</h2>
            {sectionProps.problems
              .filter((problem) => !problem.field)
              .map(({ message }) => (
                <Callout announce={false} key={message} tone="error">
                  {message}
                </Callout>
              ))}
            {section === "identity" ? <IdentitySection {...sectionProps} agent={agent} /> : null}
            {section === "instructions" ? <InstructionsSection {...sectionProps} defaults={defaults} /> : null}
            {section === "model" ? <ModelSection {...sectionProps} /> : null}
            {section === "tools" ? <ToolsSection {...sectionProps} /> : null}
            {section === "memory" ? <MemorySection {...sectionProps} agent={agent} /> : null}
            {section === "limits" ? <LimitsSection {...sectionProps} /> : null}
            {draft.isDirty && !disabled && !stale ? (
              <div className="border-t border-line-subtle pt-4">
                <Button size="sm" variant="danger" onClick={draft.discard}>
                  Discard changes
                </Button>
              </div>
            ) : null}
          </section>
          {agent && agent.lifecycleStatus !== "archived" ? (
            <div className="min-w-0 shrink-0 lg:w-60">
              <AgentInEffect agent={agent} workspaceId={workspaceId} changed={changed.size > 0} />
            </div>
          ) : null}
        </div>
      </div>
      {agent && exporting ? (
        <ExportAgentDialog agent={agent} unsaved={changed.size > 0} onClose={() => setExporting(false)} />
      ) : null}
      <AgentReviewDialog
        agent={agent}
        draft={draft.value}
        defaults={defaults}
        workspaceId={workspaceId}
        stale={stale}
        open={reviewing}
        onClose={() => setReviewing(false)}
        onSaved={(result, submitted) => {
          setReviewing(false);
          setAsked(false);
          if (agent) {
            draft.acceptSaved(draftFromAgent(result), result.updatedAt, submitted);
            client.setQueryData(agentKeys.one(result.agentId), result);
            setSavedVersion(result.revision);
          } else {
            draft.acceptSaved(EMPTY_DRAFT, undefined, submitted);
            navigate(agentHref(result.agentId));
          }
        }}
      />
    </>
  );
}

const BROKEN_LABELS = {
  access: "skills, tools and memory",
  model: "model",
  limits: "limits",
  appearance: "icon and color",
} as const;

const labelOf = (id: AgentSectionId) => AGENT_SECTIONS.find((entry) => entry.id === id)!.label;

/** A menu beside the form, and a select on a phone. Changed sections carry a mark with a name, not only a color. */
function SectionMenu({
  section,
  changed,
  onChoose,
}: {
  section: AgentSectionId;
  changed: ReadonlySet<AgentSectionId>;
  onChoose: (section: AgentSectionId) => void;
}) {
  return (
    <>
      <select
        aria-label="Agent settings"
        value={section}
        onChange={(event) => onChoose(event.target.value as AgentSectionId)}
        className={cn(cockpitInputClass, "sm:hidden")}
      >
        {AGENT_SECTIONS.map(({ id, label }) => (
          <option key={id} value={id}>
            {changed.has(id) ? `${label} (changed)` : label}
          </option>
        ))}
      </select>
      <nav aria-label="Agent settings" className="hidden shrink-0 sm:block md:sticky md:top-6 md:w-42 md:self-start">
        <ul className="flex flex-wrap gap-1 md:flex-col">
          {AGENT_SECTIONS.map(({ id, label }) => (
            <li key={id}>
              <button
                type="button"
                aria-current={section === id ? "true" : undefined}
                onClick={() => onChoose(id)}
                className="flex min-h-9 w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-sm text-fg-secondary transition-colors hover:bg-sunken hover:text-fg aria-[current]:bg-sunken aria-[current]:font-medium aria-[current]:text-fg"
              >
                {label}
                {changed.has(id) ? (
                  <span className="size-2 shrink-0 rounded-full bg-accent">
                    <span className="sr-only">Changed</span>
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      </nav>
    </>
  );
}
