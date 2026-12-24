import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DocsIngestInput } from "@goatcitadel/contracts";
import {
  knowledgeDocsIngest,
  knowledgeEmbeddingsIndex,
  knowledgeEmbeddingsQuery,
  fetchKnowledgeApprovalResult,
} from "@goatcitadel/mission-control-shared/api/memory";
import { fetchChatSessions } from "@goatcitadel/mission-control-shared/api/chat";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { useLibraryOperation } from "./use-library-operation";
import { useSessionViewState } from "../../../hooks/use-session-view-state";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { record, type KnowledgeOutcome } from "./LibraryKnowledgeResults";

/** Everything one reviewed Knowledge request sends. */
export type KnowledgeInput = {
  title: string;
  source: string;
  sourceType: DocsIngestInput["sourceType"];
  sessionId: string;
  namespace: string;
  query: string;
};
export type KnowledgeAction = "ingest" | "index" | "retrieve";
export type KnowledgeRequest = ReturnType<typeof useKnowledgeRequest>;

/** Where a workspace's knowledge is stored unless the operator names another path. */
export const defaultKnowledgeNamespace = (workspaceId: string) => `workspace/${workspaceId}/knowledge`;

/**
 * The page's one Knowledge request: its conversations, review, submission and result. Adding, indexing and searching
 * share it, so an unsettled request holds back all three.
 */
export function useKnowledgeRequest(workspaceId: string) {
  const operation = useLibraryOperation(JSON.stringify(["knowledge", workspaceId]));
  const sessions = useQuery({
    queryKey: ["library", "knowledge-conversations", workspaceId, operation.identity],
    queryFn: () => fetchChatSessions({ workspaceId, limit: 100, view: "active" }),
    staleTime: 0,
  });
  const [review, setReview] = useSessionViewState<{ action: KnowledgeAction; draft: KnowledgeInput } | undefined>(
      operation.key + ":review",
      undefined,
    ),
    [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useSessionViewState<KnowledgeOutcome | undefined>(
    operation.key + ":outcome",
    undefined,
  );
  const [resultAuthorized, setResultAuthorized] = useState(false);
  const pending = useRef(false);
  const client = useQueryClient();
  const resultRequest = useRef(0);
  const gatewayUrl = getGatewayApiBaseUrl();
  const currentReview = useRef({ review, workspaceId, gatewayUrl });
  currentReview.current = { review, workspaceId, gatewayUrl };
  async function refreshResult() {
    if (!outcome?.approvalId || !review) return;
    setResultAuthorized(false);
    const approvalId = outcome.approvalId,
      captured = review;
    const generation = ++resultRequest.current;
    setOutcome({
      approvalId,
      error: false,
      text: "Checking the original Knowledge operation and current source access…",
    });
    try {
      const receipt = await fetchKnowledgeApprovalResult(approvalId, {
        workspaceId,
        sessionId: captured.draft.sessionId,
        toolName:
          captured.action === "ingest"
            ? "docs.ingest"
            : captured.action === "index"
              ? "embeddings.index"
              : "embeddings.query",
      });
      if (
        !operation.current() ||
        generation !== resultRequest.current ||
        currentReview.current.review !== captured ||
        currentReview.current.workspaceId !== workspaceId ||
        currentReview.current.gatewayUrl !== gatewayUrl
      )
        return;
      if (receipt.approvalId !== approvalId) throw new Error("Knowledge receipt does not match this approval.");
      setResultAuthorized(true);
      const result = record(receipt.result),
        document = record(result.document);
      setOutcome({
        approvalId,
        error: ["denied", "failed", "blocked", "uncertain"].includes(receipt.state),
        text: receipt.message,
        rows: receipt.state === "completed" && Array.isArray(result.items) ? result.items.map(record) : undefined,
        documentId: receipt.state === "completed" && typeof document.docId === "string" ? document.docId : undefined,
      });
      // A completed ingest adds a stored source, so the Knowledge sources list reads again.
      if (receipt.state === "completed")
        void client.invalidateQueries({ queryKey: ["library", "knowledge-documents"] });
    } catch (cause) {
      if (
        operation.current() &&
        generation === resultRequest.current &&
        currentReview.current.review === captured &&
        currentReview.current.workspaceId === workspaceId &&
        currentReview.current.gatewayUrl === gatewayUrl
      )
        setOutcome({
          approvalId,
          error: true,
          text:
            describeApiError(cause).summary +
            " Original operation result is unavailable; refresh before relying on completion.",
        });
    }
  }
  async function submit() {
    if (!review || pending.current || outcome || operation.locked || !operation.current()) return;
    pending.current = true;
    setBusy(true);
    try {
      const input = review.draft;
      const received = await operation.run(
        review.action,
        async () => {
          const current = await fetchChatSessions({ workspaceId, sessionId: input.sessionId, view: "all", limit: 1 });
          if (!current.items.some((item) => item.sessionId === input.sessionId && item.workspaceId === workspaceId))
            throw new Error("The source conversation is not confirmed in this workspace.");
        },
        () =>
          review.action === "ingest"
            ? knowledgeDocsIngest({
                namespace: input.namespace,
                sessionId: input.sessionId,
                sourceType: input.sourceType,
                source: input.source,
                title: input.title || undefined,
              })
            : review.action === "index"
              ? knowledgeEmbeddingsIndex({ namespace: input.namespace, sessionId: input.sessionId })
              : knowledgeEmbeddingsQuery({
                  namespace: input.namespace,
                  sessionId: input.sessionId,
                  query: input.query,
                  limit: 20,
                }),
      );
      if (!received || !operation.current()) return;
      setResultAuthorized(true);
      const response = record(received);
      if (response.outcome === "approval_required") {
        setOutcome({
          error: false,
          text: "Knowledge request requires approval. No completed ingest, index or retrieval is confirmed.",
          approvalId: typeof response.approvalId === "string" ? response.approvalId : undefined,
        });
      } else if (response.outcome === "blocked") {
        setOutcome({
          error: true,
          text:
            typeof response.policyReason === "string"
              ? response.policyReason
              : "Knowledge request blocked by GoatCitadel policy.",
        });
      } else {
        const result = response.outcome === "executed" ? record(response.result) : response;
        const rows = Array.isArray(result.items)
          ? result.items.map(record)
          : Array.isArray(result.matches)
            ? result.matches.map(record)
            : undefined;
        const document = record(result.document),
          documentId =
            typeof result.documentId === "string"
              ? result.documentId
              : typeof document.docId === "string"
                ? document.docId
                : typeof document.documentId === "string"
                  ? document.documentId
                  : undefined;
        setOutcome({
          error: false,
          text:
            review.action === "retrieve" && rows
              ? `GoatCitadel returned ${plural(rows.length, "match", "matches")} under the source conversation's read policy.`
              : documentId
                ? "Document saved. Indexing and use in conversations are checked separately."
                : response.outcome === "executed"
                  ? "The tool ran. It is not yet confirmed as available to conversations."
                  : "GoatCitadel returned a result. Completion and context availability are not independently confirmed.",
          rows,
          documentId,
        });
        // A document saved without an approval step is a new stored source too.
        if (documentId) void client.invalidateQueries({ queryKey: ["library", "knowledge-documents"] });
      }
    } catch (cause) {
      if (operation.current())
        setOutcome({
          error: true,
          text: `${describeApiError(cause).summary} The operation is not confirmed. Your source draft is retained.`,
        });
    } finally {
      pending.current = false;
      if (operation.current()) setBusy(false);
    }
  }
  function start(action: KnowledgeAction, input: KnowledgeInput) {
    if (operation.locked) return;
    setOutcome(undefined);
    setReview({ action, draft: input });
  }
  function close() {
    if (!busy) setReview(undefined);
  }
  return {
    operation,
    sessions,
    /** The active conversations of this workspace a request can act for. */
    conversations: sessions.data?.items.filter((item) => item.workspaceId === workspaceId) ?? [],
    review,
    outcome,
    resultAuthorized,
    busy,
    start,
    submit,
    close,
    refreshResult,
  };
}
