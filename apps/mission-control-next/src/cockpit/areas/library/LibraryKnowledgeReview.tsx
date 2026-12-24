import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Dialog } from "../../ui/Dialog";
import { KnowledgeResults } from "./LibraryKnowledgeResults";
import type { KnowledgeAction, KnowledgeRequest } from "./use-knowledge-request";

const KNOWLEDGE_ACTION: Readonly<Record<KnowledgeAction, string>> = {
  ingest: "Add to knowledge",
  index: "Index knowledge",
  retrieve: "Search knowledge",
};

/** The review every Knowledge request passes before anything is sent, and its result. */
export function LibraryKnowledgeReview({
  request,
  workspaceId,
  onClose,
}: {
  request: KnowledgeRequest;
  workspaceId: string;
  onClose: () => void;
}) {
  const { review, outcome, busy } = request;
  return (
    <Dialog
      open={Boolean(review)}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title="Review knowledge request"
      description="Tool execution may require approval; source access is evaluated by GoatCitadel."
    >
      <div className="grid min-w-0 grid-cols-1 gap-3 wrap-anywhere">
        <p>{review ? KNOWLEDGE_ACTION[review.action] : ""} · This workspace</p>
        <p className="break-words">Namespace: {review?.draft.namespace}</p>
        <p className="break-words">
          Conversation:{" "}
          {request.sessions.data?.items.find((item) => item.sessionId === review?.draft.sessionId)?.title ||
            "Untitled conversation"}
        </p>
        <p className="whitespace-pre-wrap break-words">
          {review?.action === "ingest"
            ? `Source (${review.draft.sourceType}): ${review.draft.source}`
            : review?.draft.query}
        </p>
        <Callout announce={false} tone="warning">
          Ingest persists source material. Indexing can invoke an embedding provider. Retrieval returns only content
          allowed for this conversation.
        </Callout>
        <KnowledgeResults
          outcome={outcome}
          workspaceId={workspaceId}
          resultAuthorized={request.resultAuthorized}
          onRefresh={request.refreshResult}
        />
        <Button disabled={busy || Boolean(outcome)} onClick={() => void request.submit()}>
          Confirm knowledge request
        </Button>
      </div>
    </Dialog>
  );
}
