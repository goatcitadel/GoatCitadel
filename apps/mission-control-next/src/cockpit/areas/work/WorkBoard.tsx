import { HeaderAction } from "../../ui/HeaderAction";
import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ListChecks, Plus, Search } from "lucide-react";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { presentRunStatus, presentTaskStatus } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { AreaHeader } from "../../ui/AreaHeader";
import { PageRefresh, usePageRefreshNeeded } from "../../ui/PageRefresh";
import { AREA_PAGE } from "../../ui/area-layout";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { isModifiedClick } from "../../lib/modified-click";
import { initialWorkColumn, WORK_COLUMNS, projectWorkBoard, workRunTitle, type WorkBoardGroup } from "./work-board";
import { projectWorkTasks } from "./work-tasks";
import { WorkTaskCreate } from "./WorkTaskCreate";
import { useWorkspaceDurableRuns } from "./useWorkspaceDurableRuns";
import { workspaceTasksOptions } from "./work-queries";
import { WorkWaitingDecisions } from "./WorkWaitingDecisions";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { recordView } from "../../data/record-view";
import { workColumnStatus } from "./work-column-status";
import { WorkTaskBulkActions } from "./WorkTaskBulkActions";
import { WorkBoardColumn } from "./WorkBoardColumn";
import { WorkBoardColumnPicker } from "./WorkBoardColumnPicker";
import { WorkMoreViews } from "./WorkMoreViews";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";

/** The Done column is an overview; history and the Kanban own older records. */
const DONE_LIMIT = 25;
const CONTROL = "rounded-md border border-line bg-sunken py-2 text-sm text-fg";

export function WorkBoard() {
  const { navigate, search: routeSearch } = useCockpitRoute();
  const searchId = useId();
  const kindId = useId();
  const [creating, setCreating] = useState(false);
  // WK-12: closing the form returns focus to "New task" once it is enabled again, never to <body>.
  const newTaskButton = useRef<HTMLButtonElement>(null);
  const [returnFocus, setReturnFocus] = useState(false);
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState("all");
  // Select mode turns operator task cards into checkboxes for reviewed task actions; runtime runs stay links.
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [bulkNotice, setBulkNotice] = useState<string>();
  // Below the four-column width one column shows at a time, starting with the work that needs the operator.
  const stacked = useMediaQuery(RESPONSIVE_QUERIES.belowDesktop);
  const [preferredColumn, setPreferredColumn] = useState(() => initialWorkColumn(routeSearch));
  const [filteredColumn, setFilteredColumn] = useState<WorkBoardGroup>();
  const { activeWorkspaceId } = useUiPreferences();
  const workspaceId = activeWorkspaceId ?? "default";
  const runs = useWorkspaceDurableRuns(workspaceId);
  const tasks = useInfiniteQuery(workspaceTasksOptions(workspaceId));
  // Only an unconfirmed list locks New task: live updates refetch it often while agents work.
  const writable = tasks.isSuccess && tasks.isFetchedAfterMount && !tasks.isPlaceholderData;
  useEffect(() => {
    if (!returnFocus || creating || !writable) return;
    newTaskButton.current?.focus();
    setReturnFocus(false);
  }, [returnFocus, creating, writable]);
  const board = runs.data
    ? projectWorkBoard(
        runs.data.pages.flatMap((page) => page.items),
        workspaceId,
      )
    : null;
  const taskBoard = tasks.data
    ? projectWorkTasks(
        tasks.data.pages.flatMap((page) => page.items),
        workspaceId,
      )
    : null;
  const loadedTasks = taskBoard ? Object.values(taskBoard).flat() : [];
  // WK-N05: with nothing loaded at all the board is one empty state, not four empty columns.
  const boardEmpty =
    Boolean(board && taskBoard) &&
    !runs.isError &&
    !tasks.isError &&
    !runs.hasNextPage &&
    !tasks.hasNextPage &&
    !loadedTasks.length &&
    !(board ? Object.values(board).flat().length : 0);
  const taskView = recordView(tasks);
  const runView = recordView(runs);
  const query = search.trim().toLowerCase();
  const taskMatches = (task: (typeof loadedTasks)[number]) =>
    `${task.title} ${task.status} ${presentTaskStatus(task.status).label} ${task.description ?? ""}`
      .toLowerCase()
      .includes(query);
  const limit = (group: WorkBoardGroup) => (group === "done" ? DONE_LIMIT : undefined);
  const matchingTasks = (group: WorkBoardGroup) => (taskBoard?.[group] ?? []).filter(taskMatches);
  const matchingRuns = (group: WorkBoardGroup) =>
    (board?.[group] ?? []).filter((run) =>
      `${workRunTitle(run)} ${run.status} ${presentRunStatus(run.status).label} ${run.lastError ?? ""}`
        .toLowerCase()
        .includes(query),
    );
  const visibleTasks = (group: WorkBoardGroup) => (kind === "run" ? [] : matchingTasks(group).slice(0, limit(group)));
  const visibleRuns = (group: WorkBoardGroup) => (kind === "task" ? [] : matchingRuns(group).slice(0, limit(group)));
  // WK-06: a column counts what the filters leave, and says when the list under it is capped.
  const columnCount = (group: WorkBoardGroup) =>
    [
      kind === "run"
        ? null
        : workColumnStatus(taskView, taskBoard ? matchingTasks(group).length : undefined, "tasks", {
            shown: visibleTasks(group).length,
            matching: Boolean(query),
            partial: tasks.hasNextPage,
          }),
      kind === "task"
        ? null
        : workColumnStatus(runView, board ? matchingRuns(group).length : undefined, "runs", {
            shown: visibleRuns(group).length,
            matching: Boolean(query),
            partial: runs.hasNextPage,
          }),
    ]
      .filter(Boolean)
      .join(" · ");
  const columnDataReady = (kind === "run" || tasks.isSuccess) && (kind === "task" || runs.isSuccess);
  const unavailable = !board && !taskBoard && runs.isError && tasks.isError;
  // Check all columns, including ones hidden by the phone column picker.
  const filtered = Boolean(query) || kind !== "all";
  const hasMatches = (id: WorkBoardGroup) => visibleTasks(id).length > 0 || visibleRuns(id).length > 0;
  const firstMatch = filtered ? WORK_COLUMNS.find(({ id }) => hasMatches(id)) : undefined;
  const noMatches = columnDataReady && Boolean(query) && !firstMatch;
  // Follow results on narrow screens, but let an explicit pick (even an empty column) win until filters change.
  const shownColumn =
    stacked && filtered
      ? (filteredColumn ?? (hasMatches(preferredColumn) ? preferredColumn : (firstMatch?.id ?? preferredColumn)))
      : preferredColumn;
  const shownColumns = WORK_COLUMNS.filter((column) => !stacked || column.id === shownColumn);
  const visibleTaskIds = new Set(shownColumns.flatMap((column) => visibleTasks(column.id).map((task) => task.taskId)));
  const selectedTasks = loadedTasks.filter((task) => selectedIds.has(task.taskId) && visibleTaskIds.has(task.taskId));
  const hiddenSelected = loadedTasks.filter(
    (task) => selectedIds.has(task.taskId) && !visibleTaskIds.has(task.taskId),
  ).length;
  const toggle = (taskId: string) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  const toggleSelecting = () => {
    setSelecting((value) => !value);
    setSelectedIds(new Set());
    setBulkNotice(undefined);
  };
  // Events refresh the board, so its Refresh shows only while live updates are lost or a read failed.
  const live = !runs.isError && !tasks.isError;
  const refreshNeeded = usePageRefreshNeeded(live);
  const refreshingBoard = runs.isFetching || tasks.isFetching;
  const refreshBoard = () => {
    void runs.refetch();
    void tasks.refetch();
  };
  // Below the sm breakpoint the secondary header buttons fold into the "More" menu so the header stays one row.
  const phoneActions = [
    ...((boardEmpty || unavailable) && !selecting
      ? []
      : [{ label: "Select tasks", disabled: !selecting && !tasks.data, onSelect: toggleSelecting }]),
    ...(unavailable || !refreshNeeded ? [] : [{ label: "Refresh", disabled: refreshingBoard, onSelect: refreshBoard }]),
  ];
  const open = (path: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (isModifiedClick(event)) return;
    event.preventDefault();
    navigate(path);
  };
  return (
    <section className={`${AREA_PAGE} min-h-full`}>
      <AreaHeader
        title="Board"
        description="Workspace tasks and recent Chat or supervised plan runs."
        actions={
          <>
            <HeaderAction
              icon={Plus}
              label="New task"
              ref={newTaskButton}
              size="sm"
              variant="primary"
              onClick={() => setCreating(true)}
              disabled={creating || !writable}
            />
            {/* Bulk selection hides until the board has rows (DESIGN.md › Page anatomy). */}
            {(boardEmpty || unavailable) && !selecting ? null : (
              <HeaderAction
                icon={ListChecks}
                label={selecting ? "Done selecting" : "Select tasks"}
                size="sm"
                className={selecting ? undefined : "max-sm:hidden"}
                aria-pressed={selecting}
                disabled={!selecting && !tasks.data}
                onClick={toggleSelecting}
              />
            )}
            {unavailable ? null : (
              <PageRefresh live={live} className="max-sm:hidden" busy={refreshingBoard} onRefresh={refreshBoard} />
            )}
            <WorkMoreViews phoneActions={phoneActions} />
          </>
        }
      />
      <WorkWaitingDecisions workspaceId={workspaceId} />
      {boardEmpty || unavailable ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={searchId} className="sr-only">
            Search loaded work
          </label>
          <div className="relative min-w-0 flex-1 sm:max-w-sm">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-fg-muted"
            />
            <input
              id={searchId}
              type="search"
              value={search}
              placeholder="Search tasks and runs"
              onChange={(event) => {
                setSearch(event.target.value);
                setFilteredColumn(undefined);
              }}
              className={`${CONTROL} w-full pl-8 pr-2 placeholder:text-fg-muted`}
            />
          </div>
          <label htmlFor={kindId} className="sr-only">
            Record type
          </label>
          <select
            id={kindId}
            value={kind}
            onChange={(event) => {
              setKind(event.target.value);
              setFilteredColumn(undefined);
            }}
            className={`${CONTROL} px-2`}
          >
            <option value="all">Tasks and runs</option>
            <option value="task">Tasks</option>
            <option value="run">Runs</option>
          </select>
        </div>
      )}
      {selecting ? (
        <WorkTaskBulkActions
          workspaceId={workspaceId}
          selected={selectedTasks}
          onClear={() => setSelectedIds(new Set())}
          onRefresh={() => void tasks.refetch()}
          onSettled={(notice) => {
            setSelectedIds(new Set());
            setBulkNotice(notice);
            void tasks.refetch();
          }}
        />
      ) : null}
      {selecting && hiddenSelected ? (
        <p role="status" className="text-sm text-fg-secondary">
          {hiddenSelected === 1
            ? "1 selected task is outside the current view and won't change."
            : `${hiddenSelected} selected tasks are outside the current view and won't change.`}
        </p>
      ) : null}
      {bulkNotice ? (
        <p role="status" className="rounded-md border border-line bg-sunken p-3 text-sm text-fg">
          {bulkNotice}
        </p>
      ) : null}
      {creating ? (
        <WorkTaskCreate
          key={workspaceId}
          workspaceId={workspaceId}
          accessAvailable={writable}
          onClose={() => {
            setCreating(false);
            setReturnFocus(true);
          }}
          onCreated={(task) => {
            setCreating(false);
            navigate(`/work/tasks/${encodeURIComponent(task.taskId)}`);
          }}
        />
      ) : null}
      {runs.isLoading || tasks.isLoading ? (
        <p role="status" className="text-sm text-fg-muted">
          Loading recent work…
        </p>
      ) : null}
      {runs.isError && !unavailable ? (
        <p role="alert" className="text-sm text-status-failed">
          Run list could not be refreshed: {describeApiError(runs.error).summary}{" "}
          {runs.data ? "Previously loaded records remain visible; their status may have changed." : ""}
        </p>
      ) : null}
      {tasks.isError && !unavailable ? (
        <p role="alert" className="text-sm text-status-failed">
          Task list unavailable: {describeApiError(tasks.error).summary}
        </p>
      ) : null}
      {unavailable ? (
        <EmptyState
          tone="error"
          title="Board unavailable"
          description={[...new Set([describeApiError(tasks.error).summary, describeApiError(runs.error).summary])].join(
            " ",
          )}
          action={<Button onClick={refreshBoard}>Try again</Button>}
        />
      ) : boardEmpty ? (
        creating ? null : (
          <EmptyState
            title="No tasks or runs yet"
            description="Create a task here or start work in Chat to track it on this board."
            action={
              <NativeOwnerLink
                href="/chat"
                scope={workspaceId}
                className="inline-flex min-h-11 items-center font-medium"
              >
                Open Chat
              </NativeOwnerLink>
            }
          />
        )
      ) : noMatches ? (
        <EmptyState
          title="No matching work"
          description="No loaded tasks or runs match these filters."
          action={
            <Button
              onClick={() => {
                setSearch("");
                setKind("all");
                setFilteredColumn(undefined);
                document.getElementById(searchId)?.focus();
              }}
            >
              Clear filters
            </Button>
          }
        />
      ) : board || taskBoard ? (
        <>
          {stacked ? (
            <WorkBoardColumnPicker
              columns={WORK_COLUMNS.map((column) => ({
                id: column.id,
                title: column.title,
                shown: visibleTasks(column.id).length + visibleRuns(column.id).length,
              }))}
              current={shownColumn}
              onChange={filtered ? setFilteredColumn : setPreferredColumn}
            />
          ) : null}
          <div className="grid gap-6 lg:grid-cols-4">
            {shownColumns.map((column) => (
              <WorkBoardColumn
                key={column.id}
                title={column.title}
                description={column.description}
                count={columnCount(column.id)}
                tasks={visibleTasks(column.id)}
                runs={visibleRuns(column.id)}
                empty={columnDataReady && !visibleTasks(column.id).length && !visibleRuns(column.id).length}
                filtered={filtered}
                selecting={selecting}
                selectedIds={selectedIds}
                onToggle={toggle}
                onOpen={open}
              />
            ))}
          </div>
          <p className="text-xs text-fg-muted">
            {`The Done column shows the latest ${kind === "run" ? "" : `${DONE_LIMIT} tasks`}${kind === "all" ? " and " : ""}${kind === "task" ? "" : `${DONE_LIMIT} runs`}. `}
            <NativeOwnerLink href="/work/history" scope={workspaceId} className="underline">
              See History
            </NativeOwnerLink>
            {" for older work."}
          </p>
        </>
      ) : null}
      {!tasks.isError && tasks.hasNextPage ? (
        <p className="text-xs text-fg-muted">More tasks exist beyond the loaded pages.</p>
      ) : null}
      {runs.hasNextPage || (!tasks.isError && tasks.hasNextPage) ? (
        <div className="flex flex-wrap gap-2">
          {runs.hasNextPage ? (
            <Button size="sm" variant="secondary" disabled={runs.isFetching} onClick={() => void runs.fetchNextPage()}>
              {runs.isFetchingNextPage ? "Loading runs…" : "Load more runs"}
            </Button>
          ) : null}
          {!tasks.isError && tasks.hasNextPage ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={tasks.isFetching}
              onClick={() => void tasks.fetchNextPage()}
            >
              {tasks.isFetchingNextPage ? "Loading tasks…" : "Load more tasks"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
