import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { canonicalJsonString, type AgentProfileRecord, type AgentSpecialist } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import {
  createAgentProfile,
  fetchAgent,
  updateAgentProfile,
} from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Dialog } from "../../ui/Dialog";
import { DisclosureSummary } from "../../ui/DisclosureSummary";
import { agentKeys } from "./agent-keys";
import {
  createFromSettings,
  settingsFromAgent,
  settingsFromDraft,
  suggestedRoleId,
  updateFromSettings,
  type AgentDraft,
} from "./agent-draft";
import { compareSettings, describeSettings } from "./agent-settings-diff";
import { SettingsChanges, SettingsFacts } from "./SettingsChanges";
import { useFactNames } from "./use-fact-names";

const CHANGED_MEANWHILE =
  "This agent was changed somewhere else, so nothing was saved. Close this, then choose what to do with your draft.";

/** Shows exactly what a save changes, and saves that. A change made elsewhere since the draft began stops it. */
export function AgentReviewDialog({
  agent,
  draft,
  defaults,
  workspaceId,
  stale,
  open,
  onClose,
  onSaved,
}: {
  agent?: AgentProfileRecord;
  draft: AgentDraft;
  defaults?: AgentSpecialist;
  workspaceId: string;
  /** A newer version was saved elsewhere. Saving this draft as it stands would undo that change. */
  stale: boolean;
  open: boolean;
  onClose: () => void;
  onSaved: (saved: AgentProfileRecord, submitted: AgentDraft) => void;
}) {
  const access = useProjectAccess(JSON.stringify(["agent-review", agent?.agentId]));
  const client = useQueryClient();
  const names = useFactNames(workspaceId);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const before = agent && settingsFromAgent(agent, defaults);
  const after = settingsFromDraft(draft, defaults);
  const facts = describeSettings(after, names, defaults);
  const changes = before ? compareSettings(describeSettings(before, names, defaults), facts) : [];
  const blocked = stale && !busy;
  const next = (agent?.revision ?? 0) + 1;

  async function save() {
    if (pending.current || stale || !access.current()) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const saved = agent && before ? await update(agent, before) : await create();
      if (!access.current()) return;
      const kept = settingsFromAgent(saved, defaults);
      if (canonicalJsonString(kept) !== canonicalJsonString(after))
        throw new Error("The saved agent doesn't match what you reviewed. Open its history to check it.");
      onSaved(saved, draft);
    } catch (cause) {
      if (access.current())
        setError(cause instanceof ChangedMeanwhile ? CHANGED_MEANWHILE : describeApiError(cause).summary);
    } finally {
      pending.current = false;
      if (access.current()) {
        setBusy(false);
        void client.invalidateQueries({ queryKey: agentKeys.list() });
        if (agent) void client.invalidateQueries({ queryKey: agentKeys.one(agent.agentId) });
      }
    }
  }
  const create = () =>
    createAgentProfile({
      ...createFromSettings(suggestedRoleId(draft.roleId || draft.name), after),
      ...(draft.imported ? { imported: true } : {}),
    });
  async function update(reviewed: AgentProfileRecord, saved: NonNullable<typeof before>) {
    const fresh = await fetchAgent(reviewed.agentId);
    if (fresh.updatedAt !== reviewed.updatedAt) throw new ChangedMeanwhile();
    return updateAgentProfile(reviewed.agentId, {
      ...updateFromSettings(saved, after),
      expectedUpdatedAt: reviewed.updatedAt,
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (value || busy) return;
        setError(undefined);
        onClose();
      }}
      title={agent ? "Review changes" : "Review new agent"}
      description={
        agent
          ? blocked
            ? undefined
            : `Saves as version ${next}. New work uses it. Anything already running keeps version ${agent.revision}.`
          : "Saves as version 1. You can change everything later except its permanent ID."
      }
    >
      <div className="grid gap-4">
        {agent && !blocked ? <SettingsChanges changes={changes} /> : null}
        {!blocked &&
        after.specialist &&
        canonicalJsonString(before?.specialist ?? null) !== canonicalJsonString(after.specialist) ? (
          <p className="text-sm text-fg-secondary">
            The model reads these instructions, so keep private details out of them.
          </p>
        ) : null}
        {blocked ? null : agent ? (
          <details className="text-sm">
            <DisclosureSummary className="w-fit cursor-pointer py-3 font-medium sm:py-1">
              Everything this agent will have
            </DisclosureSummary>
            <div className="pt-2">
              <SettingsFacts facts={facts} />
            </div>
          </details>
        ) : (
          <SettingsFacts facts={facts} />
        )}
        {blocked || error ? <Callout tone="error">{blocked ? CHANGED_MEANWHILE : error}</Callout> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            disabled={busy}
            onClick={() => {
              setError(undefined);
              onClose();
            }}
          >
            Keep editing
          </Button>
          {blocked ? null : (
            <Button variant="primary" loading={busy} loadingLabel="Saving…" onClick={() => void save()}>
              {agent ? `Save version ${next}` : "Create agent"}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

class ChangedMeanwhile extends Error {}
