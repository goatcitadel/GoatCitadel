import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Check, FolderOpen } from "lucide-react";
import type { ChatProjectFilterOption, FilterRail } from "./ChatConversationFilters";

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

export function ConversationFilterChoices({
  rail,
  projects,
  projectId,
  folderId,
  missingFolder,
  onOpenProjects,
}: {
  rail: FilterRail;
  projects: readonly ChatProjectFilterOption[];
  projectId: string;
  folderId: string;
  missingFolder: boolean;
  onOpenProjects?: () => void;
}) {
  const choices = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // A slow first open can leave focus on the panel while its choices load.
    const root = choices.current;
    if (root && root.closest('[role="dialog"]') === document.activeElement)
      root.querySelector("button")?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="space-y-2" ref={choices}>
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
          onClick={onOpenProjects}
          className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm font-medium text-accent hover:bg-sunken max-sm:min-h-11"
        >
          <FolderOpen aria-hidden="true" className="size-4 shrink-0" />
          Open Projects
        </button>
      ) : null}
    </div>
  );
}
