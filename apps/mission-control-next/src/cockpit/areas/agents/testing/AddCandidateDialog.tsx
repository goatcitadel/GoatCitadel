import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useProviderModelCatalog } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { fetchAgentRevisions } from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { Dialog } from "../../../ui/Dialog";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { agentKeys } from "../agent-keys";
import { AgentModelPicker, type ModelChoice } from "../AgentModelPicker";
import { agentListQuery } from "../agents-queries";
import { NO_AGENT, savedCandidate, versionCandidate, withModel, type TestCandidate } from "./test-setup";

const VERSIONS = 50;

/** Who else takes the test: an agent, one of its older versions or nobody, each on its own model or another one. */
export function AddCandidateDialog({
  open,
  onClose,
  onAdd,
}: {
  open: boolean;
  onClose: () => void;
  onAdd: (candidate: TestCandidate) => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="Add to this test"
      description="Add the same agent twice to compare its versions or models."
    >
      {open ? <AddCandidateForm onAdd={onAdd} onClose={onClose} /> : null}
    </Dialog>
  );
}

function AddCandidateForm({ onAdd, onClose }: { onAdd: (candidate: TestCandidate) => void; onClose: () => void }) {
  const agents = useQuery(agentListQuery());
  const catalog = useProviderModelCatalog("system");
  const [agentId, setAgentId] = useState("");
  const [revision, setRevision] = useState("");
  const [model, setModel] = useState<ModelChoice>();
  const active = agents.data?.items.filter((agent) => agent.lifecycleStatus === "active") ?? [];
  const agent = active.find((entry) => entry.agentId === agentId);
  const versions = useQuery({
    queryKey: [...agentKeys.revisions(agentId), "for-test"],
    queryFn: ({ signal }) => fetchAgentRevisions(agentId, { limit: VERSIONS, signal }),
    enabled: Boolean(agent),
    staleTime: 0,
  });
  const older = versions.data?.items.filter((entry) => !entry.unreadable && entry.revision !== agent?.revision) ?? [];
  const failed = agents.error ?? versions.error;
  // Archived or deleted since it was chosen. Adding Goatherder in its place would test the wrong thing.
  const gone = Boolean(agentId) && !agent;
  return (
    <div className="grid gap-4">
      {failed ? (
        <Callout announce={false} tone="error">
          {describeApiError(failed).summary}
        </Callout>
      ) : null}
      {gone ? (
        <Callout announce={false} tone="error">
          This agent isn&apos;t available anymore. Choose another one.
        </Callout>
      ) : null}
      <Field label="Agent">
        {(props) => (
          <select
            {...props}
            className={cockpitInputClass}
            value={agentId}
            onChange={(event) => {
              setAgentId(event.target.value);
              setRevision("");
            }}
          >
            {gone ? <option value={agentId}>Not available</option> : null}
            <option value="">No agent (Goatherder)</option>
            {active.map((entry) => (
              <option key={entry.agentId} value={entry.agentId}>
                {entry.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      {agent ? (
        <Field label="Version">
          {(props) => (
            <select
              {...props}
              className={cockpitInputClass}
              value={revision}
              onChange={(event) => setRevision(event.target.value)}
            >
              <option value="">In use now (version {agent.revision})</option>
              {older.map((entry) => (
                <option key={entry.revision} value={entry.revision}>
                  Version {entry.revision}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      <AgentModelPicker
        catalog={catalog}
        chosen={model}
        onChange={setModel}
        noneLabel={agent ? "The agent's own model" : "Your default model"}
        providerLabel="Provider"
        modelLabel="Model"
        disabled={false}
      />
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          disabled={gone}
          onClick={() => {
            const source = !agent
              ? NO_AGENT
              : revision
                ? versionCandidate(agent, Number(revision))
                : savedCandidate(agent);
            onAdd(model ? withModel(source, model) : source);
          }}
        >
          Add
        </Button>
      </div>
    </div>
  );
}
