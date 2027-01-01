import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { Section } from "../../../ui/Section";
import { findDraftProblems, settingsFromDraft, type AgentDraft } from "../agent-draft";
import { describeSettings } from "../agent-settings-diff";
import { SettingsFacts } from "../SettingsChanges";
import { useFactNames } from "../use-fact-names";

/** What a file or a model proposes, before it goes to the editor. Nothing is saved from here. */
export function DraftReview({
  title,
  description,
  draft,
  workspaceId,
  continueLabel,
  discardLabel,
  onContinue,
  onDiscard,
  focusFirst = false,
  children,
}: {
  title: string;
  description: string;
  draft: AgentDraft;
  workspaceId: string;
  continueLabel: string;
  discardLabel: string;
  onContinue: () => void;
  onDiscard: () => void;
  /** It just appeared because the person asked for it, so focus moves to it and it is read out. */
  focusFirst?: boolean;
  children?: ReactNode;
}) {
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusFirst) region.current?.focus();
  }, [focusFirst]);
  const names = useFactNames(workspaceId);
  const settings = settingsFromDraft(draft);
  const facts = describeSettings(settings, names);
  const problems = findDraftProblems(draft, settings, { isNew: true });
  const label = (field: string | undefined) => facts.find(({ id }) => id === field)?.label;
  return (
    <div ref={region} role="group" aria-label={title} tabIndex={-1} className="outline-none">
      <Section title={title} description={description} className="border-t-0 pt-0">
        <div className="grid gap-4">
          {children}
          {problems.length ? (
            <Callout announce={false} tone="warning">
              Change this in the editor before you can save it:{" "}
              {problems.map(({ field, message }) => (label(field) ? `${label(field)}: ${message}` : message)).join(" ")}
            </Callout>
          ) : null}
          <SettingsFacts facts={facts} />
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={onContinue}>
              {continueLabel}
            </Button>
            <Button onClick={onDiscard}>{discardLabel}</Button>
          </div>
        </div>
      </Section>
    </div>
  );
}
