import { useEffect, useRef, useState } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { fetchMemoryFiles } from "@goatcitadel/mission-control-shared/api/memory";
import { formatBytes } from "@goatcitadel/mission-control-shared/content/format";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { EmptyState } from "../../ui/EmptyState";
import { Field } from "../../ui/Field";
import { HeaderAction } from "../../ui/HeaderAction";
import { cockpitInputClass } from "../../ui/input-class";
import { Section } from "../../ui/Section";
import { TimeText } from "../../ui/TimeText";
import { LibraryEngineeringLearnings } from "./LibraryEngineeringLearnings";
import { LibraryExternalSources } from "./LibraryExternalSources";
import { LibraryKnowledgeAdd, useKnowledgeAddDraft } from "./LibraryKnowledgeAdd";
import { LibraryKnowledgeEvidence } from "./LibraryKnowledgeEvidence";
import { LibraryKnowledgeFold } from "./LibraryKnowledgeFold";
import { LibraryKnowledgeReview } from "./LibraryKnowledgeReview";
import { LibraryKnowledgeSearch, useKnowledgeSearchDraft } from "./LibraryKnowledgeSearch";
import { LibraryKnowledgeSources, useKnowledgeDocuments } from "./LibraryKnowledgeSources";
import { LibraryResourceDetail } from "./LibraryResourceDetail";
import { LIBRARY_SECTION_LABELS } from "./library-sections";
import { resourceTitle } from "./resource-title";
import { useKnowledgeRequest, type KnowledgeInput } from "./use-knowledge-request";
import { useLibraryOperation } from "./use-library-operation";

export function LibraryKnowledgeWorkspace({ workspaceId }: { workspaceId: string }) {
  const access = useLibraryOperation(JSON.stringify(["knowledge", workspaceId]));
  return <KnowledgeWorkspace key={access.identity} workspaceId={workspaceId} />;
}

/** Opens on what is saved. Adding is one button away, and the rarely used parts stay folded below. */
function KnowledgeWorkspace({ workspaceId }: { workspaceId: string }) {
  const request = useKnowledgeRequest(workspaceId);
  const { operation, sessions, review, outcome } = request;
  const addDraft = useKnowledgeAddDraft(operation.presentationScope, workspaceId);
  const searchDraft = useKnowledgeSearchDraft(operation.presentationScope, workspaceId);
  const route = useCockpitRoute();
  const params = new URLSearchParams(route.search);
  const [adding, setAdding] = useState(addDraft.isDirty);
  // Whether the operator opened or closed the form here, so focus follows the press and never a page load.
  const [toggled, setToggled] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const files = useQuery({
    queryKey: ["library", "knowledge-files", operation.identity],
    queryFn: () => fetchMemoryFiles("memory"),
    staleTime: 0,
  });
  const documents = useKnowledgeDocuments(workspaceId);
  // A failed read keeps its last list, so only two successful reads can say there is nothing here.
  const empty = documents.isSuccess && files.isSuccess && !documents.data.items.length && !files.data.items.length;
  useEffect(() => {
    if (toggled && !adding) addButton.current?.focus();
  }, [adding, toggled]);
  function openForm() {
    setToggled(true);
    setAdding(true);
  }
  function discardForm() {
    addDraft.discard();
    setToggled(true);
    setAdding(false);
  }
  /** A saved document takes its own text out of the form; text typed for another kind is still unfinished work. */
  function finishAdd(saved: KnowledgeInput) {
    const typed = addDraft.value.sources;
    const rest = (kind: keyof typeof typed) =>
      kind === saved.sourceType && typed[kind] === saved.source ? "" : typed[kind];
    const sources = { file: rest("file"), url: rest("url"), text: rest("text") };
    const left = (["file", "url", "text"] as const).find((kind) => sources[kind].trim());
    if (!left) discardForm();
    else addDraft.setValue((current) => ({ ...current, kind: left, sources, title: "" }));
  }
  return (
    <section className={AREA_PAGE} aria-label="Library Knowledge">
      <AreaHeader
        title={LIBRARY_SECTION_LABELS.knowledge}
        description="Sources and files the AI can look up while it works."
        actions={
          adding || empty ? undefined : (
            <HeaderAction
              ref={addButton}
              icon={Plus}
              wideIcon
              label="Add knowledge"
              phoneLabel="Add"
              variant="primary"
              onClick={openForm}
            />
          )
        }
      />
      {sessions.error ? <Callout tone="error">{describeApiError(sessions.error).summary}</Callout> : null}
      {operation.locked && operation.attempt?.message ? (
        <Callout tone="warning">{operation.attempt.message}</Callout>
      ) : null}
      {adding ? (
        <LibraryKnowledgeAdd
          request={request}
          draft={addDraft}
          workspaceId={workspaceId}
          focusOnOpen={toggled}
          onDiscard={discardForm}
        />
      ) : null}
      {empty ? (
        adding ? null : (
          <EmptyState
            title="No knowledge yet"
            description="Add a file, a web page or some text, and the AI can look it up in your conversations."
            action={
              <Button ref={addButton} variant="primary" onClick={openForm}>
                <Plus aria-hidden="true" className="size-4" />
                Add knowledge
              </Button>
            }
          />
        )
      ) : (
        <>
          <LibraryKnowledgeSources workspaceId={workspaceId} />
          <MemoryFiles files={files} accessIdentity={operation.identity} workspaceId={workspaceId} />
        </>
      )}
      <div>
        <LibraryKnowledgeFold
          title="Test a search"
          description="See what one conversation can find, or rebuild the index."
          linked={searchDraft.isDirty}
        >
          <LibraryKnowledgeSearch request={request} draft={searchDraft} workspaceId={workspaceId} />
        </LibraryKnowledgeFold>
        <LibraryKnowledgeFold title="Retrieval history" description="What recent answers looked up.">
          <LibraryKnowledgeEvidence workspaceId={workspaceId} />
        </LibraryKnowledgeFold>
        <LibraryKnowledgeFold
          id="external-sources"
          title="External sources"
          description="Bring in work from Codex or Claude."
          linked={params.get("sourceId") || route.hash === "#external-sources"}
        >
          <LibraryExternalSources workspaceId={workspaceId} />
        </LibraryKnowledgeFold>
        <LibraryKnowledgeFold
          title="Engineering learnings"
          description="Lessons saved from past work."
          linked={params.get("learningId")}
        >
          <LibraryEngineeringLearnings workspaceId={workspaceId} />
        </LibraryKnowledgeFold>
      </div>
      <LibraryKnowledgeReview
        request={request}
        workspaceId={workspaceId}
        onClose={() => {
          // Only a confirmed document finishes its form; anything else keeps the text.
          if (review?.action === "ingest" && outcome?.documentId) finishAdd(review.draft);
          request.close();
        }}
      />
    </section>
  );
}

function MemoryFiles({
  files,
  accessIdentity,
  workspaceId,
}: {
  files: UseQueryResult<Awaited<ReturnType<typeof fetchMemoryFiles>>>;
  accessIdentity: string;
  workspaceId: string;
}) {
  const [filter, setFilter] = useState("");
  const [selectedPath, setSelectedPath] = useState<string>();
  return (
    <Section title="Memory files" description="Files the AI keeps for itself. Every workspace here shares them.">
      {files.error ? <Callout tone="error">{describeApiError(files.error).summary}</Callout> : null}
      {files.isPending ? <p role="status">Reading memory files…</p> : null}
      {files.data?.items.length === 0 ? <p className="text-sm text-fg-secondary">No memory files yet.</p> : null}
      {/* The filter sits in the list it filters and appears once there is something to filter (LB-N04). */}
      {files.data?.items.length ? (
        <Field label="Filter Knowledge files">
          {(props) => (
            <input
              {...props}
              className={cockpitInputClass}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          )}
        </Field>
      ) : null}
      <ul className="divide-y divide-line-subtle">
        {files.data?.items
          .filter((file) => file.relativePath.toLowerCase().includes(filter.toLowerCase()))
          .map((file) => (
            <li key={file.relativePath} className="flex flex-wrap items-center gap-3 py-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <h3 className="wrap-anywhere">{resourceTitle({ kind: "files", item: file })}</h3>
                <p className="text-sm wrap-anywhere text-fg-muted">{file.relativePath}</p>
                <p className="text-sm text-fg-muted">
                  {formatBytes(file.size)} · <TimeText prefix="Changed" value={file.modifiedAt} />
                </p>
              </div>
              <Button aria-label={`Preview ${file.relativePath}`} onClick={() => setSelectedPath(file.relativePath)}>
                Preview
              </Button>
              {file.relativePath === selectedPath ? (
                <div className="min-w-0 basis-full">
                  <LibraryResourceDetail
                    key={accessIdentity + file.relativePath}
                    resource={{ kind: "files", item: file }}
                    workspaceId={workspaceId}
                    citadelId="personal"
                  />
                </div>
              ) : null}
            </li>
          ))}
      </ul>
    </Section>
  );
}
