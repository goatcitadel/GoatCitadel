import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, FolderOpen, ListFilter, Search, X } from "lucide-react";
import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/Popover";

export type ChatProjectFilterOption = { value: string; label: string };
type FilterRail = Pick<
  MissionThreadedSessionRailData,
  | "availableFolders"
  | "selectedFolderId"
  | "onSelectFolderId"
  | "selectedProjectId"
  | "onSelectProjectId"
  | "historyView"
  | "onHistoryViewChange"
  | "search"
  | "onSearchChange"
>;
type FilterChoice = { value: string; label: string; count?: number };

const HISTORY_VIEWS = [
  { value: "active", label: "Recent" },
  { value: "archived", label: "Archived" },
] as const;

/** One group of either-or choices; the chosen one has a check mark, not only a colour. */
function FilterGroup({
  title,
  choices,
  chosen,
  onChoose,
  note,
}: {
  title: string;
  choices: readonly FilterChoice[];
  chosen: string;
  onChoose: (value: string) => void;
  note?: ReactNode;
}) {
  return (
    <div role="group" aria-label={title} className="border-b border-line-subtle pb-2">
      <p aria-hidden="true" className="px-2 py-1 text-xs text-fg-muted">
        {title}
      </p>
      {note}
      <div className="max-h-48 overflow-y-auto">
        {choices.map((choice) => (
          <button
            key={choice.value}
            type="button"
            aria-pressed={choice.value === chosen}
            onClick={() => onChoose(choice.value)}
            className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm text-fg hover:bg-sunken max-sm:min-h-11"
          >
            <Check
              aria-hidden="true"
              className={`size-4 shrink-0 text-accent ${choice.value === chosen ? "" : "invisible"}`}
            />
            <span className="min-w-0 flex-1 truncate">{choice.label}</span>
            {choice.count === undefined ? null : (
              <span className="text-xs tabular-nums text-fg-muted">{choice.count}</span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

function projectChoices(options: readonly ChatProjectFilterOption[], projectId: string): FilterChoice[] {
  const projects = options.filter((option) => option.value !== "all" && option.value !== "none");
  const missing = !["all", "none"].includes(projectId) && !projects.some((option) => option.value === projectId);
  return [
    { value: "all", label: "All projects" },
    { value: "none", label: "No project" },
    ...(missing ? [{ value: projectId, label: "Current project · unavailable in this catalog" }] : []),
    ...projects,
  ];
}

/**
 * Search, with everything else that narrows the list behind one Filter button: Recent or Archived, project and folder.
 * A filter that is on fills the button and is named in a line with Clear, so a short list is never a mystery.
 * It presents the shared Chat controller's own state; Projects opens from here, where the list's scope is chosen.
 */
export function ChatConversationFilters({
  rail,
  sidebar = false,
  projectOptions = [],
  onOpenProjects,
}: {
  rail: FilterRail;
  sidebar?: boolean;
  projectOptions?: readonly ChatProjectFilterOption[];
  onOpenProjects?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [searching, setSearching] = useState(false);
  const searchField = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const showSearch = searching || Boolean(rail.search);
  useLayoutEffect(() => {
    if (searching) searchField.current?.focus();
  }, [searching]);
  const closeSearch = () => {
    if (rail.search) rail.onSearchChange("");
    setSearching(false);
    searchButton.current?.focus();
  };
  const projectId = rail.selectedProjectId ?? "all";
  const folderId = rail.selectedFolderId ?? "all";
  const projects = projectChoices(projectOptions, projectId);
  const folder = rail.availableFolders.find((item) => item.folderId === folderId);
  const missingFolder = !["all", "none"].includes(folderId) && !folder;
  const active = [
    projectId === "all" ? null : projects.find((choice) => choice.value === projectId)?.label,
    folderId === "all"
      ? null
      : folderId === "none"
        ? "No folder"
        : (folder?.name ?? "A folder with nothing in it here"),
    rail.historyView === "archived" ? "Archived" : null,
  ]
    .filter(Boolean)
    .join(", ");
  const clear = () => {
    if (projectId !== "all") rail.onSelectProjectId("all");
    if (folderId !== "all") rail.onSelectFolderId("all");
    if (rail.historyView !== "active") rail.onHistoryViewChange("active");
    // Clear leaves with its line, so focus goes to the control it belongs to instead of the page.
    trigger.current?.focus();
  };
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        {sidebar && !showSearch ? (
          <h2 className="min-w-0 flex-1 px-2 text-base font-semibold text-fg">
            {rail.historyView === "archived" ? "Archived" : "Recent"}
          </h2>
        ) : (
          <div className="relative min-w-0 flex-1">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-muted"
            />
            <input
              ref={searchField}
              aria-label="Search conversations"
              value={rail.search}
              onFocus={() => {
                if (sidebar) setSearching(true);
              }}
              onChange={(event) => rail.onSearchChange(event.target.value)}
              onKeyDown={(event) => {
                if (sidebar && event.key === "Escape" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  closeSearch();
                }
              }}
              placeholder="Find a conversation"
              className="h-8 w-full rounded-md border border-line-control bg-canvas pl-8 pr-2 text-md text-fg placeholder:text-fg-muted max-sm:h-11 sm:text-sm"
            />
          </div>
        )}
        {sidebar ? (
          <button
            ref={searchButton}
            type="button"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-secondary max-sm:size-11 hover:bg-raised hover:text-fg"
            aria-label={showSearch ? "Clear and close search" : "Search conversations"}
            title={showSearch ? "Clear and close search" : "Search conversations"}
            aria-expanded={showSearch}
            onClick={() => (showSearch ? closeSearch() : setSearching(true))}
          >
            {showSearch ? (
              <X aria-hidden="true" className="size-4" />
            ) : (
              <Search aria-hidden="true" className="size-4" />
            )}
          </button>
        ) : null}
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            ref={trigger}
            aria-label={active ? `Filter, on: ${active}` : "Filter"}
            title="Filter"
            className={`inline-flex size-8 shrink-0 items-center justify-center rounded-md border max-sm:size-11 ${
              active
                ? "border-transparent bg-accent text-accent-ink hover:bg-accent-hover"
                : sidebar
                  ? "border-transparent text-fg-secondary hover:bg-raised hover:text-fg data-[state=open]:border-accent"
                  : "border-line-control text-fg-secondary hover:border-fg hover:text-fg data-[state=open]:border-accent"
            }`}
          >
            <ListFilter aria-hidden="true" className="size-4" />
          </PopoverTrigger>
          <PopoverContent
            align="end"
            aria-label="Filter conversations"
            className="cockpit-popover-scroll w-64 space-y-2"
          >
            <FilterGroup
              title="Show"
              choices={HISTORY_VIEWS}
              chosen={rail.historyView}
              onChoose={(value) => rail.onHistoryViewChange(value === "archived" ? "archived" : "active")}
            />
            <FilterGroup
              title="Project"
              choices={projects}
              chosen={projectId}
              onChoose={(value) => rail.onSelectProjectId(value)}
            />
            {rail.availableFolders.length || folderId !== "all" ? (
              <FilterGroup
                title="Folder"
                choices={[
                  { value: "all", label: "All folders" },
                  { value: "none", label: "No folder" },
                  ...rail.availableFolders.map((item) => ({
                    value: item.folderId,
                    label: item.name,
                    count: item.count,
                  })),
                ]}
                chosen={folderId}
                onChoose={(value) => rail.onSelectFolderId(value)}
                note={
                  missingFolder ? (
                    <p className="px-2 pb-1 text-xs text-fg-muted">
                      The selected folder has no conversations in these results. Choose All folders to clear it.
                    </p>
                  ) : null
                }
              />
            ) : null}
            {onOpenProjects ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpenProjects();
                }}
                className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm font-medium text-accent hover:bg-sunken max-sm:min-h-11"
              >
                <FolderOpen aria-hidden="true" className="size-4 shrink-0" />
                Open Projects
              </button>
            ) : null}
          </PopoverContent>
        </Popover>
      </div>
      {active ? (
        <div className="flex min-h-6 items-center gap-2 text-xs text-fg-secondary max-sm:min-h-11">
          <span className="min-w-0 flex-1 truncate" title={active}>
            Showing {active}
          </span>
          <button
            type="button"
            aria-label="Clear filters"
            onClick={clear}
            className="shrink-0 font-medium text-accent hover:underline max-sm:min-h-11 max-sm:px-2"
          >
            Clear
          </button>
        </div>
      ) : null}
    </div>
  );
}
