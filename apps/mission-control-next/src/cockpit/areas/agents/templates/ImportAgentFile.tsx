import { useState } from "react";
import { MAX_AGENT_FILE_BYTES, type AgentFileReview } from "@goatcitadel/contracts";
import { reviewAgentFile } from "@goatcitadel/mission-control-shared/api/agent-sharing";
import { Callout } from "../../../ui/Callout";
import { Field } from "../../../ui/Field";
import type { AgentDraft } from "../agent-draft";
import { useTestAction } from "../testing/use-test-action";
import { DraftReview } from "./DraftReview";
import { draftFromFile } from "./starting-drafts";

const TOO_LARGE = `An agent file can be at most ${MAX_AGENT_FILE_BYTES / 1024} KB, so this isn't one.`;

/** Reads one exported agent. The Gateway checks the file; this only shows what it found. */
export function ImportAgentFile({
  workspaceId,
  onContinue,
}: {
  workspaceId: string;
  onContinue: (draft: AgentDraft) => void;
}) {
  const action = useTestAction("import-file");
  const [review, setReview] = useState<AgentFileReview>();
  const [again, setAgain] = useState(false);
  async function read(file: File) {
    if (file.size > MAX_AGENT_FILE_BYTES) throw new Error(TOO_LARGE);
    return reviewAgentFile(await file.text());
  }
  if (review) {
    const draft = draftFromFile(review);
    return (
      <DraftReview
        title={review.config.name}
        description="From a file. Nothing is saved yet."
        draft={draft}
        workspaceId={workspaceId}
        continueLabel="Continue with this agent"
        discardLabel="Choose another file"
        onContinue={() => onContinue(draft)}
        focusFirst
        onDiscard={() => {
          setAgain(true);
          setReview(undefined);
        }}
      >
        <Callout announce={false}>
          {review.roleIdTaken ? (
            <>
              You already have an agent with the permanent ID{" "}
              <code className="wrap-anywhere font-mono">{review.roleId}</code>, so this one gets{" "}
              <code className="wrap-anywhere font-mono">{review.freeRoleId}</code>.
            </>
          ) : (
            <>
              Its permanent ID is <code className="wrap-anywhere font-mono">{review.freeRoleId}</code>. Work handed to
              that ID goes to this agent.
            </>
          )}{" "}
          You can choose another ID in the editor.
        </Callout>
        {review.missing.length ? (
          <Callout announce={false} tone="warning">
            <p>
              These aren&apos;t available here, and nothing was added or switched on. Add them yourself or change the
              agent.
            </p>
            <ul className="mt-1 list-disc pl-5">
              {review.missing.map(({ kind, reason }) => (
                <li key={`${kind}:${reason}`} className="wrap-anywhere">
                  {reason}
                </li>
              ))}
            </ul>
          </Callout>
        ) : null}
      </DraftReview>
    );
  }
  return (
    <>
      <Field
        label="Agent file"
        error={action.error}
        help="A .json file that GoatCitadel exported, up to 256 KB. Only import files from people you trust: a file says how an agent works, and its check can't tell who wrote it."
      >
        {(props) => (
          <input
            {...props}
            type="file"
            autoFocus={again}
            accept="application/json,.json"
            disabled={Boolean(action.busy)}
            className="block w-full min-w-0 text-sm text-fg file:mr-3 file:min-h-9 file:rounded-md file:border file:border-solid file:border-line-control file:bg-raised file:px-3 file:font-medium file:text-fg hover:file:border-fg"
            onChange={(event) => {
              const file = event.target.files?.[0];
              // Cleared, so choosing the same file again reads it again.
              event.target.value = "";
              if (file) void action.run("read", () => read(file), setReview);
            }}
          />
        )}
      </Field>
      {action.busy ? <p className="text-sm text-fg-muted">Checking the file…</p> : null}
      <p className="text-sm text-fg-secondary">
        An agent file holds settings only. It can&apos;t bring accounts, saved memories or permissions.
      </p>
    </>
  );
}
