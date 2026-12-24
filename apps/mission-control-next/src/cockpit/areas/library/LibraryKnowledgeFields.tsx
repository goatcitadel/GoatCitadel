import type { Ref } from "react";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import type { KnowledgeRequest } from "./use-knowledge-request";

/** The conversation a Knowledge request acts for. A select's own width is its longest option, so it is bounded here. */
export function KnowledgeConversationField({
  request,
  value,
  onChange,
  error,
  controlRef,
}: {
  request: KnowledgeRequest;
  value: string;
  onChange: (sessionId: string) => void;
  error?: string;
  controlRef?: Ref<HTMLSelectElement>;
}) {
  const none = request.sessions.isSuccess && !request.conversations.length;
  return (
    <Field
      label="Conversation"
      help={
        none
          ? "This workspace has no active conversations. Start or restore one in Chat first."
          : "Its permissions decide what may be read."
      }
      error={error}
    >
      {(props) => (
        <select
          {...props}
          ref={controlRef}
          className={`${cockpitInputClass} max-w-full`}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">Choose a conversation</option>
          {request.conversations.map((item) => (
            <option key={item.sessionId} value={item.sessionId}>
              {item.title || "Untitled conversation"}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

/** Where the knowledge is stored. An empty path means the workspace's own. */
export function KnowledgePathField({
  value,
  fallback,
  onChange,
}: {
  value: string;
  fallback: string;
  onChange: (namespace: string) => void;
}) {
  return (
    <TechnicalDetails>
      <Field label="Stored under" help="Leave empty to use this workspace's own path.">
        {(props) => (
          <input
            {...props}
            className={`${cockpitInputClass} max-w-full`}
            value={value}
            placeholder={fallback}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
      </Field>
    </TechnicalDetails>
  );
}
