import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { REMOTE_OPT_IN_LABEL, remoteDraftProblem, type MemorySearchDraft } from "./memory-search-state";

/**
 * Under "A remote embeddings service": the service fields, the allowlist step for a host the Gateway would refuse,
 * then the opt-in. The key itself is never entered here, only the name of the environment variable that holds it.
 */
export function MemorySearchRemoteFields({
  draft,
  locked,
  gapHost,
  allowlistBusy,
  allowlistDisabled,
  onEdit,
  onAddHost,
}: {
  draft: MemorySearchDraft;
  locked: boolean;
  /** The service's host when the outbound allowlist does not cover it. */
  gapHost?: string;
  allowlistBusy: boolean;
  allowlistDisabled: boolean;
  onEdit: (patch: Partial<MemorySearchDraft>) => void;
  onAddHost: () => void;
}) {
  const problems = remoteDraftProblem(draft);
  return (
    <div className="mt-2 max-w-xl space-y-3 pl-6">
      <Field
        label="Service address"
        help="The address of an OpenAI-compatible embeddings service."
        error={problems.url}
      >
        {(props) => (
          <input
            {...props}
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            className={`${cockpitInputClass} w-full`}
            placeholder="https://api.example.com/v1/embeddings"
            disabled={locked}
            value={draft.url ?? ""}
            onChange={(event) => onEdit({ url: event.target.value })}
          />
        )}
      </Field>
      <Field label="Model name">
        {(props) => (
          <input
            {...props}
            type="text"
            autoComplete="off"
            spellCheck={false}
            className={`${cockpitInputClass} w-full`}
            disabled={locked}
            value={draft.model ?? ""}
            onChange={(event) => onEdit({ model: event.target.value })}
          />
        )}
      </Field>
      <Field
        label="Dimensions"
        help="How many numbers the model returns for each text, for example 1536. The service's documentation lists it."
        error={problems.dimensions}
      >
        {(props) => (
          <input
            {...props}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            className={`${cockpitInputClass} w-32`}
            disabled={locked}
            value={draft.dimensions ?? ""}
            onChange={(event) => onEdit({ dimensions: event.target.value })}
          />
        )}
      </Field>
      <Field
        label="Key variable name (optional)"
        help="The name of the environment variable that holds the service's key. GoatCitadel never stores the key itself."
        error={problems.apiKeyEnv}
      >
        {(props) => (
          <input
            {...props}
            type="text"
            autoComplete="off"
            spellCheck={false}
            className={`${cockpitInputClass} w-full font-mono`}
            disabled={locked}
            value={draft.apiKeyEnv ?? ""}
            onChange={(event) => onEdit({ apiKeyEnv: event.target.value })}
          />
        )}
      </Field>
      {gapHost ? (
        <Callout tone="warning" announce={false}>
          <p>
            {gapHost} is not in the outbound allowlist. GoatCitadel can&apos;t reach it, so memory search stays on word
            match until the host is allowed.
          </p>
          <Button size="sm" className="mt-2" disabled={allowlistDisabled || allowlistBusy} onClick={onAddHost}>
            {allowlistBusy ? "Adding…" : `Add ${gapHost} to the outbound allowlist`}
          </Button>
        </Callout>
      ) : null}
      <label className="flex items-start gap-2 text-sm text-fg">
        <input
          type="checkbox"
          className="mt-0.5"
          disabled={locked}
          checked={draft.remoteOptIn === true}
          onChange={(event) => onEdit({ remoteOptIn: event.target.checked })}
        />
        <span>{REMOTE_OPT_IN_LABEL}</span>
      </label>
    </div>
  );
}
