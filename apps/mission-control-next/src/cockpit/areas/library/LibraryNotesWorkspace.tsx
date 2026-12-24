import { RefreshCw, Plus } from "lucide-react";
import { HeaderAction } from "../../ui/HeaderAction";
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { listNotes } from "@goatcitadel/mission-control-shared/api/personal-ops";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { useAuthorizedQueryData } from "../../data/use-authorized-query-data";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { EmptyState } from "../../ui/EmptyState";
import { LibraryNoteEditor } from "./LibraryNoteEditor";
import { LibraryKindFilter } from "./LibraryKindFilter";
import {
  LIBRARY_FILTER_LABEL,
  LIBRARY_SEARCH,
  LIBRARY_SEARCH_SLOT,
  LIBRARY_SELECT,
  LIBRARY_TOOLBAR,
} from "./library-toolbar";
import { LibraryReminders } from "./LibraryReminders";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";
import { LIBRARY_SECTION_LABELS } from "./library-sections";
import { TimeText } from "../../ui/TimeText";

export function LibraryNotesWorkspace({ workspaceId }: { workspaceId: string }) {
  const route = useCockpitRoute();
  const noteId = new URLSearchParams(route.search).get("noteId");
  const creating = !noteId && new URLSearchParams(route.search).get("view") === "create";
  const [filter, setFilter] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<"active" | "archived" | "all">("active");
  const queryKey = ["library", "notes", workspaceId];
  const notes = useQuery({
    queryKey,
    queryFn: () => listNotes(workspaceId, { lifecycleStatus: "all" }),
    staleTime: 0,
  });
  const directory = useAuthorizedQueryData(queryKey, notes);
  const scoped = directory?.items.filter((item) => item.workspaceId === workspaceId) ?? [];
  const selected = scoped.find((item) => item.noteId === noteId);
  const visible = scoped.filter(
    (item) =>
      (status === "all" || item.lifecycleStatus === status) &&
      `${item.title} ${item.body} ${item.tags.join(" ")}`.toLowerCase().includes(filter.toLowerCase()),
  );
  function select(id?: string) {
    const params = new URLSearchParams(route.search);
    if (id) params.set("noteId", id);
    else params.delete("noteId");
    params.delete("view");
    params.set("shell", "cockpit");
    route.requestTransition((review) => {
      if (review.isCurrent()) {
        review.navigate(`/library/notes?${params}`);
      }
    });
  }
  const empty = notes.isSuccess && !scoped.length && !noteId && !creating;
  const newNote = (
    <HeaderAction
      icon={Plus}
      label="New note"
      variant="primary"
      onClick={() =>
        route.requestTransition((review) => {
          if (!review.isCurrent()) return;
          const params = new URLSearchParams(route.search);
          params.delete("noteId");
          params.set("view", "create");
          params.set("shell", "cockpit");
          review.navigate(`/library/notes?${params}`);
        })
      }
    />
  );
  return (
    <section className={AREA_PAGE} aria-label="Library Notes">
      <AreaHeader
        title={LIBRARY_SECTION_LABELS.notes}
        description="Workspace notes, version history, sources and reminders."
        actions={
          <>
            {notes.isSuccess && !creating && !empty ? newNote : null}
            <HeaderAction
              icon={RefreshCw}
              label="Refresh notes"
              loading={notes.isFetching}
              onClick={() => void notes.refetch()}
            />
          </>
        }
      />
      <div className={LIBRARY_TOOLBAR}>
        <LibraryKindFilter value="notes" />
        {scoped.length ? (
          <>
            <div className={LIBRARY_SEARCH_SLOT}>
              <input
                ref={searchInput}
                type="search"
                aria-label="Search notes"
                placeholder="Search notes"
                className={LIBRARY_SEARCH}
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </div>
            <label className={LIBRARY_FILTER_LABEL}>
              Note status
              <select
                aria-label="Note status"
                className={LIBRARY_SELECT}
                value={status}
                onChange={(event) => setStatus(event.target.value as typeof status)}
              >
                <option value="active">Active</option>
                <option value="archived">Archived</option>
                <option value="all">All notes</option>
              </select>
            </label>
          </>
        ) : null}
      </div>
      {notes.isPending ? <p role="status">Loading notes…</p> : null}
      {notes.error ? (
        <Callout tone="error">{describeApiError(notes.error).summary} Refresh notes to resume editing.</Callout>
      ) : null}
      {empty ? (
        <EmptyState
          title="No notes yet"
          description="Save a thought or a reference here. You can link a reminder to it later."
          action={newNote}
        />
      ) : null}
      {creating ? (
        <LibraryNoteEditor
          key={`create:${workspaceId}`}
          workspaceId={workspaceId}
          available={!notes.isError && !notes.isFetching}
          onClose={() => select()}
        />
      ) : noteId && selected ? (
        <LibraryNoteEditor
          key={`${workspaceId}:${noteId}`}
          note={selected}
          historyRequested={new URLSearchParams(route.search).get("view") === "history"}
          workspaceId={workspaceId}
          available={!notes.isError && !notes.isFetching}
          onClose={() => select()}
        />
      ) : noteId && !notes.isPending && !notes.isError ? (
        <Callout tone="warning">The selected note was not found in this workspace. Check its link or access.</Callout>
      ) : null}
      {scoped.length > 0 && !visible.length && notes.isSuccess ? (
        <EmptyState
          title="No matching notes"
          description="Show all notes in this workspace, including archived notes."
          action={
            <Button
              onClick={() => {
                setFilter("");
                setStatus("all");
                searchInput.current?.focus();
              }}
            >
              Show all notes
            </Button>
          }
        />
      ) : null}
      {visible.length > 100 ? (
        <p className="text-sm text-fg-muted">
          Showing 100 of {visible.length} matching notes. Narrow your search to find others.
        </p>
      ) : null}
      {visible.length ? (
        <ul className="divide-y divide-line-subtle">
          {visible.slice(0, 100).map((note) => (
            <li key={note.noteId} className="space-y-1 py-3">
              <h2 className="font-semibold text-fg">{note.title}</h2>
              <p className="text-sm text-fg-secondary">
                {note.lifecycleStatus} · Version {note.revision} · <TimeText prefix="Updated" value={note.updatedAt} />
              </p>
              <Button size="sm" onClick={() => select(note.noteId)}>
                Open {note.title}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {!noteId || selected ? (
        <LibraryReminders key={selected?.noteId ?? "unlinked"} workspaceId={workspaceId} note={selected} />
      ) : null}
    </section>
  );
}
