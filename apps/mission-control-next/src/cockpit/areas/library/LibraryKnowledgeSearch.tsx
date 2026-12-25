import { useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { KnowledgeConversationField, KnowledgePathField } from "./LibraryKnowledgeFields";
import { defaultKnowledgeNamespace, type KnowledgeAction, type KnowledgeRequest } from "./use-knowledge-request";

/** The unfinished search, kept apart from the "Add knowledge" form so neither opens the other. */
export function useKnowledgeSearchDraft(presentationScope: string, workspaceId: string) {
  return useSessionDraft(
    JSON.stringify(["cockpit-knowledge-search", presentationScope]),
    { sessionId: "", query: "", namespace: defaultKnowledgeNamespace(workspaceId) },
    undefined,
    { label: "Knowledge search" },
  );
}

/** Shows what one conversation can find, and rebuilds the index it searches. */
export function LibraryKnowledgeSearch({
  request,
  draft,
  workspaceId,
}: {
  request: KnowledgeRequest;
  draft: ReturnType<typeof useKnowledgeSearchDraft>;
  workspaceId: string;
}) {
  const { sessionId, query, namespace } = draft.value;
  const unavailable = request.busy || request.operation.locked || !sessionId || request.sessions.isError;
  const start = (action: KnowledgeAction) =>
    request.start(action, {
      title: "",
      source: "",
      sourceType: "text",
      sessionId,
      query,
      namespace: namespace.trim() || defaultKnowledgeNamespace(workspaceId),
    });
  return (
    <div className="grid min-w-0 max-w-full grid-cols-1 gap-3 wrap-anywhere">
      <KnowledgeConversationField
        request={request}
        value={sessionId}
        onChange={(value) => draft.setValue((current) => ({ ...current, sessionId: value }))}
      />
      <Field label="Search for">
        {(props) => (
          <input
            {...props}
            className={`${cockpitInputClass} max-w-full`}
            value={query}
            onChange={(event) => {
              const value = event.target.value;
              draft.setValue((current) => ({ ...current, query: value }));
            }}
          />
        )}
      </Field>
      <KnowledgePathField
        value={namespace}
        fallback={defaultKnowledgeNamespace(workspaceId)}
        onChange={(value) => draft.setValue((current) => ({ ...current, namespace: value }))}
      />
      <div className="flex flex-wrap gap-2">
        <Button disabled={unavailable || !query.trim()} onClick={() => start("retrieve")}>
          Review search
        </Button>
        <Button disabled={unavailable} onClick={() => start("index")}>
          Review index rebuild
        </Button>
        {draft.isDirty ? (
          <Button variant="ghost" disabled={request.busy} onClick={draft.discard}>
            Clear
          </Button>
        ) : null}
      </div>
    </div>
  );
}
