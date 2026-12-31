import { DeferredControlStatus } from "../../ui/DeferredControlStatus";
import {
  createDeferredDialogRuntime,
  useDeferredDialogRuntime,
} from "@goatcitadel/mission-control-shared/components/ui/deferred-dialog";
import { useLayoutEffect, useRef, useState } from "react";
import { ListFilter, Search, X } from "lucide-react";
import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/Popover";

export type ChatProjectFilterOption = { value: string; label: string };
export type FilterRail = Pick<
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

const filterLoader = createDeferredDialogRuntime(() => import("./ConversationFilterChoices"));

function projectChoices(options: readonly ChatProjectFilterOption[], projectId: string): ChatProjectFilterOption[] {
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
  const { runtime: filters, failed } = useDeferredDialogRuntime(open, filterLoader);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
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
  const projects = open || projectId !== "all" ? projectChoices(projectOptions, projectId) : [];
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
            ref={panel}
            onEscapeKeyDown={(event) => {
              if (!event.defaultPrevented && panel.current?.contains(document.activeElement)) {
                trigger.current?.focus({ preventScroll: true });
              }
            }}
            align="end"
            aria-label="Filter conversations"
            className="cockpit-popover-scroll w-64 space-y-2"
          >
            {filters ? (
              <filters.ConversationFilterChoices
                rail={rail}
                projects={projects}
                projectId={projectId}
                folderId={folderId}
                missingFolder={missingFolder}
                onOpenProjects={
                  onOpenProjects
                    ? () => {
                        setOpen(false);
                        onOpenProjects();
                      }
                    : undefined
                }
              />
            ) : (
              <DeferredControlStatus failed={failed} className="p-2 text-xs text-fg-muted">
                {failed ? "Couldn’t load filters. Close and reopen the panel to try again." : "Loading filters…"}
              </DeferredControlStatus>
            )}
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
