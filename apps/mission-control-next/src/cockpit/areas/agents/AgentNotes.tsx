import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentNoteListItem } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { deleteAgentNote, fetchAgentNotes } from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { TimeText } from "../../ui/TimeText";
import { agentKeys } from "./agent-keys";
import { ActionError } from "./testing/ActionError";
import { useTestAction } from "./testing/use-test-action";

/** What the agent saved for itself in this workspace, where it came from, and a way to delete it. */
export function AgentNotes({
  agentId,
  workspaceId,
  expected,
}: {
  agentId: string;
  workspaceId: string;
  /** Whether the agent is set to keep notes. Notes from before a change of setting still show. */
  expected: boolean;
}) {
  const client = useQueryClient();
  const queryKey = agentKeys.notes(agentId, workspaceId);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchAgentNotes(agentId, workspaceId, { signal }),
    staleTime: 0,
  });
  const action = useTestAction(agentId);
  const [asking, setAsking] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  /** The focused button goes away with the question, so focus moves to the list's heading. */
  const closeQuestion = () => {
    setAsking(undefined);
    heading.current?.focus();
  };
  const notes = query.data ?? [];
  if (!expected && !query.error && !notes.length) return null;
  const remove = (noteId: string) =>
    action.run(
      noteId,
      () => deleteAgentNote(agentId, workspaceId, noteId),
      async () => {
        closeQuestion();
        await client.invalidateQueries({ queryKey });
      },
    );
  return (
    <section aria-label="Its notes in this workspace" className="grid gap-3">
      <h3 ref={heading} tabIndex={-1} className="text-sm font-semibold text-fg outline-none">
        Its notes in this workspace
      </h3>
      {query.error ? (
        <Callout announce={false} tone="error">
          <span className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 basis-48">
              {query.data ? "This list may be out of date. " : ""}
              {describeApiError(query.error).summary}
            </span>
            <Button size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </span>
        </Callout>
      ) : null}
      {query.isPending ? (
        <p className="text-sm text-fg-secondary">Loading its notes…</p>
      ) : notes.length ? (
        <>
          {expected ? null : (
            <p className="text-sm text-fg-secondary">
              The agent can&apos;t read these with the setting above. They stay until you delete them.
            </p>
          )}
          <ul className="divide-y divide-line-subtle rounded-md border border-line-subtle">
            {notes.map((note) => (
              <li key={note.noteId} className="grid gap-1.5 px-3 py-3">
                <div className="flex min-w-0 items-start gap-3">
                  <p className="min-w-0 flex-1 text-sm font-medium break-words text-fg">{note.title}</p>
                  {asking === note.noteId ? null : (
                    <Button
                      size="sm"
                      variant="danger"
                      aria-label={`Delete ${note.title}`}
                      onClick={() => setAsking(note.noteId)}
                    >
                      Delete
                    </Button>
                  )}
                </div>
                <p className="text-sm break-words whitespace-pre-wrap text-fg-secondary">{note.content}</p>
                <p className="text-xs text-fg-secondary">
                  {placeOf(note)} · <TimeText value={note.updatedAt} prefix="saved" />
                </p>
                {asking === note.noteId ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm text-fg">Delete this note? You can&apos;t undo it.</p>
                    <Button
                      autoFocus
                      size="sm"
                      variant="danger"
                      disabled={action.busy === note.noteId}
                      onClick={() => void remove(note.noteId)}
                    >
                      Delete note
                    </Button>
                    <Button size="sm" onClick={closeQuestion}>
                      Keep
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : query.data ? (
        <p className="text-sm text-fg-secondary">No notes yet. Ask the agent in Chat to remember something.</p>
      ) : null}
      <ActionError error={action.error} />
    </section>
  );
}

function placeOf({ projectId, projectName, sourceChatTitle }: AgentNoteListItem): string {
  const project = projectId ? `Project ${projectName ?? "that was deleted"}` : "Outside projects";
  return `${project} · ${sourceChatTitle ? `From “${sourceChatTitle}”` : "From a deleted chat"}`;
}
