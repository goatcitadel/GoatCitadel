import { ChevronRight } from "lucide-react";
import { Button } from "../../../ui/Button";
import { EmptyState } from "../../../ui/EmptyState";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { TimeText } from "../../../ui/TimeText";
import { PromptPackLink, type PromptPackGo } from "./PromptPackLink";
import type { PromptPacksState } from "./prompt-pack-state";

export function PromptPacksList({ state, go }: { state: PromptPacksState; go: PromptPackGo }) {
  if (!state.packs.length)
    return state.error ? (
      <Button className="self-start" loading={state.isRefreshing} onClick={() => void state.load({ background: true })}>
        Try again
      </Button>
    ) : (
      <EmptyState
        title="No prompt packs yet"
        description="Import a pack to see how well a model answers its prompts."
      />
    );
  return (
    <ul aria-label="Prompt packs" className="divide-y divide-line-subtle border-y border-line-subtle">
      {state.packs.map((pack) => (
        <li key={pack.packId}>
          <PromptPackLink
            place={{ packId: pack.packId }}
            go={go}
            className="group flex min-h-15 items-center gap-3 py-2.5 text-fg"
          >
            <span className="min-w-0 flex-1">
              <span className="block break-words font-semibold group-hover:underline">{pack.name}</span>
              <span className="block text-xs text-fg-muted">
                {pack.testCount} {pack.testCount === 1 ? "prompt" : "prompts"}
                {" · "}
                <TimeText value={pack.updatedAt} prefix="Changed" />
              </span>
            </span>
            <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
          </PromptPackLink>
        </li>
      ))}
    </ul>
  );
}

export function PromptPackImport({
  state,
  onImported,
  onClose,
}: {
  state: PromptPacksState;
  onImported: (packId: string) => void;
  onClose: () => void;
}) {
  return (
    <section aria-label="Import a pack" className="space-y-3">
      <Field label="Paste the pack" help="Markdown, as written for a prompt pack.">
        {(props) => (
          <textarea
            {...props}
            rows={7}
            autoFocus
            className={cockpitInputClass}
            value={state.importText}
            onChange={(event) => state.setImportText(event.target.value)}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          loading={state.importing}
          loadingLabel="Importing…"
          onClick={async () => {
            const packId = await state.handleImport();
            if (packId) onImported(packId);
          }}
        >
          Import pack
        </Button>
        {/* What was pasted is kept, so closing loses nothing. */}
        <Button onClick={onClose}>Close</Button>
      </div>
    </section>
  );
}
