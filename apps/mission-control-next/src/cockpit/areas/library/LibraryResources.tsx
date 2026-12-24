import { HeaderAction } from "../../ui/HeaderAction";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { LibraryLinkedArtifact } from "./LibraryLinkedArtifact";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { chatSelectionHref } from "../chat/chat-selection-evidence";
import type { ChatGeneratedArtifactMediaFilter } from "@goatcitadel/contracts";
import { LibraryArtifactFilters } from "./LibraryArtifactFilters";
import { LibraryMediaThumbnail, MEDIA_FILTERS } from "./LibraryArtifactMedia";
import { useEffect, useRef, useState } from "react";
import { FilePlus, RefreshCw } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { CHECKING_FOR_CHANGES, keepRecordForSameItem, lastVersionNote, recordView } from "../../data/record-view";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { Sheet } from "../../ui/Sheet";
import { LibraryResourceDetail } from "./LibraryResourceDetail";
import { LibraryFileUpload } from "./LibraryFileUpload";
import { LibraryFileTemplates } from "./LibraryFileTemplates";
import { LibraryNotesWorkspace } from "./LibraryNotesWorkspace";
import { LibraryMemoryWorkspace } from "./LibraryMemoryWorkspace";
import { LibraryFileFolders } from "./LibraryFileFolders";
import { LibraryKindFilter } from "./LibraryKindFilter";
import { LIBRARY_SEARCH, LIBRARY_SEARCH_SLOT, LIBRARY_TOOLBAR } from "./library-toolbar";
import {
  loadLibraryResources,
  RESOURCE_LIMIT,
  resourceBinding,
  resourceDescription,
  resourceId,
  resourceTime,
  resourceTitle,
  type ResourceKind,
} from "./library-resources";
import { TimeText } from "../../ui/TimeText";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { LIBRARY_SEARCH_DEBOUNCE_MS, LIBRARY_SECTION_LABELS } from "./library-sections";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";

const TITLES = LIBRARY_SECTION_LABELS;
export function LibraryResources({
  kind,
  workspaceId,
  citadelId,
}: {
  kind: ResourceKind;
  workspaceId: string;
  citadelId: string;
}) {
  if (kind === "notes") return <LibraryNotesWorkspace key={workspaceId} workspaceId={workspaceId} />;
  if (kind === "memory")
    return <LibraryMemoryWorkspace key={workspaceId} workspaceId={workspaceId} citadelId={citadelId} />;
  return <LibraryResourceDirectory kind={kind} workspaceId={workspaceId} citadelId={citadelId} />;
}

function LibraryResourceDirectory({
  kind,
  workspaceId,
  citadelId,
}: {
  kind: "files" | "artifacts";
  workspaceId: string;
  citadelId: string;
}) {
  const route = useCockpitRoute();
  const params = new URLSearchParams(route.search);
  const projectId = kind === "artifacts" ? (params.get("projectId") ?? undefined) : undefined;
  const artifactId = kind === "artifacts" ? (params.get("artifactId") ?? undefined) : undefined;
  const sourceSurface = params.get("sourceSurface") ?? "all";
  const requestedMedia = params.get("mediaType");
  const mediaType =
    requestedMedia && Object.hasOwn(MEDIA_FILTERS, requestedMedia)
      ? (requestedMedia as ChatGeneratedArtifactMediaFilter)
      : undefined;
  const sourceAvailable = ["all", "chat", "cowork", "code"].includes(sourceSurface);
  const access = useProjectAccess(JSON.stringify([workspaceId, citadelId]));
  const [draftQuery, setDraftQuery] = useState("");
  const [query, setQuery] = useState("");
  const [dir, setDir] = useState(".");
  const [limit, setLimit] = useState(RESOURCE_LIMIT);
  const [selected, setSelected] = useState<string>();
  const folderRef = useRef<HTMLSpanElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const pendingFocus = useRef<"folder" | "more">(undefined);
  // One live search pattern: typing searches after a short pause; Enter searches at once.
  useEffect(() => {
    const next = draftQuery.trim();
    if (next === query) return;
    const timer = window.setTimeout(() => {
      setSelected(undefined);
      setLimit(RESOURCE_LIMIT);
      setQuery(next);
    }, LIBRARY_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draftQuery, query]);
  // "Load more" only grows the window (the last key segment), so the loaded records stay while it reads.
  const resourceKey = [
    "library",
    "resources",
    kind,
    workspaceId,
    citadelId,
    access.identity,
    projectId,
    query,
    ...(kind === "files" ? [dir] : []),
    ...(kind === "artifacts" ? [sourceSurface, mediaType] : []),
    limit,
  ];
  const resourceQuery = useQuery({
    queryKey: resourceKey,
    placeholderData: keepRecordForSameItem(resourceKey),
    queryFn: () => {
      if (kind === "artifacts" && !sourceAvailable)
        throw new Error("Choose a supported recorded artifact source before reading this directory.");
      return loadLibraryResources({
        kind,
        workspaceId,
        citadelId,
        projectId,
        query,
        status: "active",
        limit,
        ...(kind === "files" ? { dir } : {}),
        ...(kind === "artifacts" && mediaType ? { mediaType } : {}),
        ...(kind === "artifacts" && sourceSurface !== "all" && sourceAvailable
          ? { sourceSurface: sourceSurface as "chat" | "cowork" | "code" }
          : {}),
      });
    },
    staleTime: 0,
    enabled: kind !== "artifacts" || sourceAvailable,
  });
  // The last good directory window (and an open preview) stays while it is read again.
  const view = recordView(resourceQuery);
  const data = view.record;
  const lastVersion = lastVersionNote(view);
  const selection = data?.items.find((item) => resourceBinding(item) === selected);
  useEffect(() => {
    if (resourceQuery.isFetching || !pendingFocus.current) return;
    const target = pendingFocus.current;
    pendingFocus.current = undefined;
    if (target === "folder") folderRef.current?.focus();
    // "Load more" keeps focus while it is still there; once everything is loaded, focus the last record.
    else if (!data?.hasMore) listRef.current?.querySelector<HTMLButtonElement>("li:last-child button")?.focus();
  }, [resourceQuery.isFetching, data]);
  // On a phone the two ways to add a file wait behind Add, so Show, Search and the list stay near the top.
  const [adding, setAdding] = useState(false);
  const addClassName = adding ? undefined : "max-sm:hidden";
  function reset() {
    setSelected(undefined);
    setLimit(RESOURCE_LIMIT);
  }
  function openFolder(next: string) {
    reset();
    pendingFocus.current = "folder";
    setDir(next);
  }
  const searchLabel = kind === "files" ? "Search files in this folder" : `Search ${TITLES[kind].toLowerCase()}`;
  return (
    <section className={AREA_PAGE} aria-label={`Library ${TITLES[kind]}`}>
      <AreaHeader
        title={TITLES[kind]}
        description={
          kind === "files"
            ? "Files, artifacts, notes and scripts. Shared files are the same in every workspace."
            : `Read-only ${TITLES[kind].toLowerCase()} inspection for the selected workspace.`
        }
        actions={
          <HeaderAction
            icon={RefreshCw}
            label={`Refresh ${TITLES[kind].toLowerCase()}`}
            size="sm"
            disabled={resourceQuery.isFetching || (kind === "artifacts" && !sourceAvailable)}
            onClick={() => {
              reset();
              void resourceQuery.refetch();
            }}
          />
        }
      />
      {artifactId ? (
        <LibraryLinkedArtifact
          key={JSON.stringify([access.identity, projectId, artifactId])}
          artifactId={artifactId}
          projectId={projectId}
          workspaceId={workspaceId}
          citadelId={citadelId}
        />
      ) : null}
      {projectId ? (
        <div className="grid gap-1 text-sm">
          <p>Showing artifacts from one project.</p>
          <TechnicalDetails label="Project scope">
            <p className="break-all">Project ID: {projectId}</p>
          </TechnicalDetails>
        </div>
      ) : null}
      <div className={LIBRARY_TOOLBAR}>
        <LibraryKindFilter value={kind} />
        {kind === "files" ? (
          <Button className="sm:hidden" aria-expanded={adding} onClick={() => setAdding((value) => !value)}>
            <FilePlus aria-hidden="true" className="size-4" /> Add
          </Button>
        ) : null}
        <form
          role="search"
          className={`${LIBRARY_TOOLBAR} ${LIBRARY_SEARCH_SLOT}`}
          onSubmit={(event) => {
            event.preventDefault();
            reset();
            setQuery(draftQuery.trim());
          }}
        >
          <div className={LIBRARY_SEARCH_SLOT}>
            <input
              type="search"
              aria-label={searchLabel}
              placeholder={searchLabel}
              className={LIBRARY_SEARCH}
              maxLength={200}
              value={draftQuery}
              onChange={(event) => setDraftQuery(event.target.value)}
            />
          </div>
          {kind === "artifacts" ? (
            <LibraryArtifactFilters
              mediaType={mediaType}
              sourceSurface={sourceSurface}
              sourceAvailable={sourceAvailable}
              isCurrent={access.current}
              onChange={reset}
            />
          ) : null}
        </form>
        {kind === "files" ? (
          <>
            <LibraryFileUpload workspaceId={workspaceId} citadelId={citadelId} triggerClassName={addClassName} />
            <LibraryFileTemplates workspaceId={workspaceId} citadelId={citadelId} triggerClassName={addClassName} />
          </>
        ) : null}
      </div>
      {kind === "files" ? (
        <LibraryFileFolders
          ref={folderRef}
          dir={dir}
          folders={data?.folders ?? []}
          disabled={resourceQuery.isFetching}
          onOpen={openFolder}
        />
      ) : null}
      {kind === "artifacts" && !sourceAvailable ? (
        <EmptyState
          title="Artifact source filter unavailable"
          description="Choose a supported recorded source to inspect this artifact directory."
        />
      ) : null}
      {view.phase === "loading" && (kind !== "artifacts" || sourceAvailable) ? (
        <p role="status" className="text-sm text-fg-muted">
          Loading {TITLES[kind].toLowerCase()}…
        </p>
      ) : view.phase === "checking" ? (
        <p role="status" className="text-sm text-fg-muted">
          {CHECKING_FOR_CHANGES}
        </p>
      ) : null}
      {resourceQuery.isError && data ? (
        <p role="alert" className="text-sm text-status-failed">
          {describeApiError(resourceQuery.error).summary} {lastVersion}
        </p>
      ) : null}
      {resourceQuery.isError && !data ? (
        <EmptyState
          title={`${TITLES[kind]} unavailable`}
          description={describeApiError(resourceQuery.error).summary}
          action={
            <Button
              onClick={() => {
                reset();
                void resourceQuery.refetch();
              }}
            >
              Reload directory
            </Button>
          }
        />
      ) : null}
      {data ? (
        <>
          {data.coverage ? <p className="text-xs text-fg-muted">{data.coverage}</p> : null}
          {data.items.length ? (
            <ul ref={listRef} className="divide-y divide-line-subtle">
              {data.items.map((resource) => (
                <li key={resourceId(resource)} className="py-3">
                  <div className="flex items-center justify-between gap-3">
                    {resource.kind === "artifacts" && resource.item.media ? (
                      <LibraryMediaThumbnail kind={resource.item.kind} media={resource.item.media} />
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <h2 className="break-words text-sm font-semibold text-fg">{resourceTitle(resource)}</h2>
                      <p className="mt-1 text-xs text-fg-muted">
                        {resourceDescription(resource)} ·{" "}
                        <TimeText prefix={resourceTime(resource).label} value={resourceTime(resource).value} />
                      </p>
                    </div>
                    {resource.kind === "artifacts" && resource.item.media ? (
                      <NativeOwnerLink
                        scope={resourceBinding(resource)}
                        href={chatSelectionHref({
                          sessionId: resource.item.sessionId,
                          turnId: resource.item.turnId,
                        })}
                      >
                        Open in Chat
                      </NativeOwnerLink>
                    ) : (
                      <Button
                        size="sm"
                        onClick={() => setSelected(resourceBinding(resource))}
                        aria-label={`Inspect ${resourceTitle(resource)}`}
                      >
                        Inspect
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              title={
                query ? `No ${TITLES[kind].toLowerCase()} match “${query}”` : `No ${TITLES[kind].toLowerCase()} here`
              }
              description={
                query ? "Try a shorter search, or clear it to see everything here." : "Nothing has been saved here yet."
              }
            />
          )}
          {data.hasMore ? (
            <div>
              <Button
                loading={resourceQuery.isFetching}
                loadingLabel="Loading more…"
                onClick={() => {
                  pendingFocus.current = "more";
                  setLimit((value) => value + RESOURCE_LIMIT);
                }}
              >
                Load more {TITLES[kind].toLowerCase()}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      <Sheet
        open={Boolean(selection)}
        onOpenChange={(open) => {
          if (!open) setSelected(undefined);
        }}
        title={`${TITLES[kind]} preview`}
        sideOnDesktop
      >
        {selection ? (
          <LibraryResourceDetail key={selected} resource={selection} workspaceId={workspaceId} citadelId={citadelId} />
        ) : null}
      </Sheet>
    </section>
  );
}
