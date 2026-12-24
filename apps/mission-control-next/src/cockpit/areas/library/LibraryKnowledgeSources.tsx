import { useQuery } from "@tanstack/react-query";
import type { KnowledgeDocumentSummary } from "@goatcitadel/contracts";
import { fetchKnowledgeDocuments } from "@goatcitadel/mission-control-shared/api/memory";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Section } from "../../ui/Section";
import { TimeText } from "../../ui/TimeText";
import { useLibraryOperation } from "./use-library-operation";
import { knowledgePlaceLabel } from "./library-vocabulary";

const SOURCE_LABELS: Readonly<Record<KnowledgeDocumentSummary["sourceType"], string>> = {
  file: "File",
  url: "Web page",
  text: "Pasted text",
  memory: "Memory",
  external_source_snapshot: "External source copy",
};

/** The stored sources. The page reads them too, to tell an empty library from one it could not read. */
export function useKnowledgeDocuments(workspaceId: string) {
  const access = useLibraryOperation(JSON.stringify(["knowledge", workspaceId]));
  return useQuery({
    queryKey: ["library", "knowledge-documents", access.identity],
    queryFn: () => fetchKnowledgeDocuments(),
    staleTime: 0,
  });
}

/** Metadata only: titles, namespaces and dates of the stored sources. Removal needs a governed delete and is not offered here. */
export function LibraryKnowledgeSources({ workspaceId }: { workspaceId: string }) {
  const documents = useKnowledgeDocuments(workspaceId);
  const items = documents.data?.items;
  // After "Try again" the old failure gives way to the reading text until the new read answers.
  const rereading = documents.isFetching && !documents.data;
  return (
    <Section
      title="Sources"
      description="What the AI can look up. Every workspace here shares them."
      className="border-t-0! pt-0!"
    >
      {documents.error && !rereading ? (
        <Callout announce={false} tone="error">
          Could not load sources. {describeApiError(documents.error).summary}{" "}
          <Button onClick={() => void documents.refetch()}>Try again</Button>
        </Callout>
      ) : null}
      {documents.isPending || rereading ? <p>Reading sources…</p> : null}
      {items && !items.length ? <p className="text-sm text-fg-secondary">No sources yet.</p> : null}
      {items?.length ? (
        <ul className="divide-y divide-line-subtle">
          {items.map((doc) => (
            <li key={doc.docId} className="space-y-1 py-3">
              <h3 className="break-words">{doc.title}</h3>
              <p className="text-sm text-fg-secondary">
                {knowledgePlaceLabel(doc.namespace, workspaceId)} · {SOURCE_LABELS[doc.sourceType]} ·{" "}
                <TimeText prefix="Added" value={doc.createdAt} />
              </p>
            </li>
          ))}
        </ul>
      ) : null}
      {documents.data?.truncated ? <p>Showing the newest {plural(items?.length ?? 0, "source")}.</p> : null}
    </Section>
  );
}
