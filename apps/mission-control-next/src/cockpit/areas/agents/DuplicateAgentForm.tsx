import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AgentProfileRecord } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { duplicateAgentProfile } from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { queryKeys } from "../../data/query-keys";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { suggestedRoleId } from "./agent-draft";

/** Copies an agent's settings into a separate custom agent. Its history, activity and other names stay behind. */
export function DuplicateAgentForm({
  agent,
  onCopied,
}: {
  agent: AgentProfileRecord;
  onCopied: (copy: AgentProfileRecord) => void;
}) {
  const access = useProjectAccess(JSON.stringify(["agent-duplicate", agent.agentId]));
  const client = useQueryClient();
  const [name, setName] = useState(`${agent.name} copy`);
  const [typedId, setTypedId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const roleId = suggestedRoleId(typedId || name);
  const ready = Boolean(name.trim() && roleId);
  async function copy() {
    if (pending.current || !ready || !access.current()) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const copied = await duplicateAgentProfile(agent.agentId, { roleId, name: name.trim() });
      if (!access.current()) return;
      await client.invalidateQueries({ queryKey: queryKeys.agents() });
      if (access.current()) onCopied(copied);
    } catch (cause) {
      if (access.current()) setError(describeApiError(cause).summary);
    } finally {
      pending.current = false;
      if (access.current()) setBusy(false);
    }
  }
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void copy();
      }}
    >
      <Field label="Name" required>
        {(props) => (
          <input
            {...props}
            className={cockpitInputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      <Field label="Permanent ID" help="Used when work is handed to this agent. It can't be changed later.">
        {(props) => (
          <input
            {...props}
            className={cockpitInputClass}
            value={typedId}
            placeholder={suggestedRoleId(name)}
            onChange={(event) => setTypedId(event.target.value)}
          />
        )}
      </Field>
      <p className="text-sm text-fg-secondary">
        The copy keeps the instructions, model, skills, tools and limits. History and activity stay with {agent.name}.
      </p>
      {error ? <Callout tone="error">{error}</Callout> : null}
      <div>
        <Button type="submit" variant="primary" loading={busy} loadingLabel="Copying…" disabled={!ready}>
          Make the copy
        </Button>
      </div>
    </form>
  );
}
