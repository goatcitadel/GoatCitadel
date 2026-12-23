import { Command } from "cmdk";
import type { ReactNode, Ref } from "react";
import {
  CommandPaletteCoverage,
  CommandPaletteResults,
  PALETTE_GROUP_CLASS,
  PALETTE_ITEM_CLASS,
} from "./CommandPaletteResults";
import type { PaletteObject } from "./command-palette-search";
import type { useCommandPaletteSearch } from "./use-command-palette-search";
import { Button } from "../ui/Button";
import { TechnicalDetails } from "../ui/TechnicalDetails";
import { paletteMatches, paletteStart, type PaletteActions, type PaletteChoice } from "./palette-choices";
export { PaletteResourcePreview } from "./CommandPaletteResults";
export interface CommandPaletteViewProps extends PaletteActions {
  query: string;
  setQuery: (value: string) => void;
  inputRef: Ref<HTMLInputElement>;
  activeWorkspaceId: string | null | undefined;
  workspaceName: string | null | undefined;
  creationNotice: ReactNode;
  search: ReturnType<typeof useCommandPaletteSearch>;
  selectObject: (item: PaletteObject) => void;
}

function ChoiceGroup({ heading, choices }: { heading: string; choices: readonly PaletteChoice[] }) {
  return (
    <Command.Group heading={heading} className={PALETTE_GROUP_CLASS}>
      {choices.map((choice) => {
        const place = [choice.place, choice.experimental ? "Experimental" : undefined].filter(Boolean).join(" · ");
        const detail = [place, choice.note].filter(Boolean).join(" · ");
        return (
          <Command.Item
            key={choice.id}
            value={choice.id}
            disabled={choice.disabled}
            onSelect={choice.run}
            className={PALETTE_ITEM_CLASS}
          >
            {choice.title ?? choice.label}
            {detail ? <span className="block break-words text-xs text-fg-secondary">{detail}</span> : null}
          </Command.Item>
        );
      })}
    </Command.Group>
  );
}

/** Presentation and matching only. State, reads, uncertainty and all dispatch callbacks remain in CommandPalette. */
export function CommandPaletteView({
  query,
  setQuery,
  inputRef,
  activeWorkspaceId,
  workspaceName,
  creationNotice,
  search,
  selectObject,
  ...actions
}: CommandPaletteViewProps) {
  const typed = Boolean(query.trim());
  const matches = typed ? paletteMatches(query, actions) : [];
  const nothingFound =
    typed && !matches.length && !search.loading && !search.groups.some((group) => group.items.length);
  return (
    <Command label="Search or run a command" shouldFilter={false} className="flex min-w-0 flex-col">
      <Command.Input
        ref={inputRef}
        value={query}
        onValueChange={setQuery}
        maxLength={200}
        placeholder="Search or run a command"
        className="h-10 min-w-0 border-b border-line-subtle bg-transparent px-3 text-base text-fg outline-none"
      />
      <p className="px-3 py-2 text-xs text-fg-muted">
        {activeWorkspaceId ? `Workspace: ${workspaceName ?? "current workspace"}.` : "No workspace selected."}
        {query.trim().length < 2 ? " Type at least two characters to search." : ""}
      </p>
      {creationNotice}
      <div className="max-h-80 overflow-y-auto p-1">
        <Command.List aria-busy={search.loading}>
          {/* cmdk overrides a `hidden` prop on Group, so an empty group is left out instead of hidden. */}
          {typed ? (
            matches.length ? (
              <ChoiceGroup heading="Best matches" choices={matches} />
            ) : null
          ) : (
            paletteStart(actions).map((group) => <ChoiceGroup key={group.heading} {...group} />)
          )}
          <CommandPaletteResults groups={search.groups} onSelect={selectObject} />
        </Command.List>
        {nothingFound ? (
          <p role="status" className="px-3 py-2 text-sm text-fg-secondary">
            Nothing matches “{query.trim()}”. Try fewer words, or a page name such as Settings or Health.
          </p>
        ) : null}
        {search.loading || search.retrying ? (
          <p role="status" className="px-3 py-2 text-sm text-fg-secondary">
            Searching…
          </p>
        ) : null}
        {search.error && !search.retrying ? (
          <div
            role="alert"
            className="space-y-1 px-3 py-2 text-sm text-fg-secondary"
            // The palette runs its selected command on Enter; a key pressed on this button is the button's own.
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") event.stopPropagation();
            }}
          >
            <p>Search didn't respond.</p>
            <Button size="sm" onClick={search.retry}>
              Try again
            </Button>
            <TechnicalDetails>{search.error}</TechnicalDetails>
          </div>
        ) : null}
        <CommandPaletteCoverage groups={search.groups} />
      </div>
    </Command>
  );
}
