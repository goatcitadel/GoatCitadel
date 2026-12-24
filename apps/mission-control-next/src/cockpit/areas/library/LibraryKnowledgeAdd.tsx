import { useEffect, useRef, useState } from "react";
import { useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import { Button } from "../../ui/Button";
import { ChoiceCards } from "../../ui/ChoiceCards";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { KnowledgeConversationField, KnowledgePathField } from "./LibraryKnowledgeFields";
import { defaultKnowledgeNamespace, type KnowledgeRequest } from "./use-knowledge-request";

type SourceKind = "file" | "url" | "text";
const KINDS = [
  { id: "file", title: "File", description: "A file GoatCitadel may read, on the computer it runs on." },
  { id: "url", title: "Web page", description: "One page, saved as it is today." },
  { id: "text", title: "Text", description: "Paste or type it here." },
] as const satisfies readonly { id: SourceKind; title: string; description: string }[];
const SOURCE_FIELD: Readonly<Record<SourceKind, { label: string; missing: string; placeholder?: string }>> = {
  file: { label: "File path", missing: "Enter the path of the file to add.", placeholder: "docs/style-guide.md" },
  url: { label: "Web address", missing: "Enter the address of the page to add.", placeholder: "https://" },
  text: { label: "Text", missing: "Enter the text to add." },
};

/** The unfinished "Add knowledge" form, kept for this app session. Each kind keeps its own text. */
export function useKnowledgeAddDraft(presentationScope: string, workspaceId: string) {
  return useSessionDraft(
    JSON.stringify(["cockpit-knowledge", presentationScope]),
    {
      kind: "" as SourceKind | "",
      sources: { file: "", url: "", text: "" },
      title: "",
      sessionId: "",
      namespace: defaultKnowledgeNamespace(workspaceId),
    },
    undefined,
    { label: "Knowledge source" },
  );
}

/** Asks what to add first, then shows only the fields that kind needs. */
export function LibraryKnowledgeAdd({
  request,
  draft,
  workspaceId,
  focusOnOpen,
  onDiscard,
}: {
  request: KnowledgeRequest;
  draft: ReturnType<typeof useKnowledgeAddDraft>;
  workspaceId: string;
  /** True when the operator just asked for the form, not when an unfinished one reopens with the page. */
  focusOnOpen: boolean;
  onDiscard: () => void;
}) {
  const { kind, sources, title, sessionId, namespace } = draft.value;
  const heading = useRef<HTMLHeadingElement>(null);
  const sourceControl = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const conversationControl = useRef<HTMLSelectElement>(null);
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    if (focusOnOpen) heading.current?.focus();
  }, [focusOnOpen]);
  const source = kind ? sources[kind] : "";
  const sourceMissing = !source.trim();
  function review() {
    if (!kind) return;
    setChecked(true);
    if (sourceMissing || !sessionId) {
      (sourceMissing ? sourceControl : conversationControl).current?.focus();
      return;
    }
    request.start("ingest", {
      title,
      source,
      sourceType: kind,
      sessionId,
      namespace: namespace.trim() || defaultKnowledgeNamespace(workspaceId),
      query: "",
    });
  }
  const sourceField = kind ? SOURCE_FIELD[kind] : undefined;
  return (
    <section
      className="grid min-w-0 max-w-full grid-cols-1 gap-4 border-b border-line-subtle pb-6 wrap-anywhere"
      aria-label="Add knowledge"
    >
      <h2 ref={heading} tabIndex={-1} className="font-display text-lg font-semibold text-fg outline-none">
        What do you want to add?
      </h2>
      <ChoiceCards
        label="Kind of knowledge"
        choices={KINDS}
        selected={kind}
        onChoose={(next) => {
          setChecked(false);
          draft.setValue((current) => ({ ...current, kind: next }));
        }}
        className="sm:grid-cols-3"
      />
      {kind && sourceField ? (
        <>
          <Field label={sourceField.label} error={checked && sourceMissing ? sourceField.missing : undefined}>
            {(props) => {
              const control = {
                ...props,
                ref: sourceControl,
                className: `${cockpitInputClass} max-w-full`,
                value: source,
                placeholder: sourceField.placeholder,
                onChange: (event: { target: { value: string } }) => {
                  const value = event.target.value;
                  draft.setValue((current) => ({ ...current, sources: { ...current.sources, [kind]: value } }));
                },
              };
              return kind === "text" ? (
                <textarea {...control} rows={5} />
              ) : (
                <input {...control} inputMode={kind === "url" ? "url" : undefined} />
              );
            }}
          </Field>
          <Field label="Title (optional)">
            {(props) => (
              <input
                {...props}
                className={`${cockpitInputClass} max-w-full`}
                value={title}
                onChange={(event) => {
                  const value = event.target.value;
                  draft.setValue((current) => ({ ...current, title: value }));
                }}
              />
            )}
          </Field>
          <KnowledgeConversationField
            request={request}
            value={sessionId}
            controlRef={conversationControl}
            error={checked && !sessionId ? "Choose a conversation first." : undefined}
            onChange={(value) => draft.setValue((current) => ({ ...current, sessionId: value }))}
          />
          <KnowledgePathField
            value={namespace}
            fallback={defaultKnowledgeNamespace(workspaceId)}
            onChange={(value) => draft.setValue((current) => ({ ...current, namespace: value }))}
          />
        </>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {kind ? (
          <Button
            variant="primary"
            disabled={request.busy || request.operation.locked || request.sessions.isError}
            onClick={review}
          >
            Review and add
          </Button>
        ) : null}
        <Button variant={draft.isDirty ? "danger" : "secondary"} disabled={request.busy} onClick={onDiscard}>
          {draft.isDirty ? "Discard" : "Cancel"}
        </Button>
      </div>
    </section>
  );
}
