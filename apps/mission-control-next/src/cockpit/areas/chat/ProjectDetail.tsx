import { ProjectHome } from "./ProjectHome";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import type { ChatProjectRecord } from "@goatcitadel/contracts";
import {
  archiveChatProject,
  restoreChatProject,
  createChatSession,
  fetchChatSessions,
  fetchChatProjects,
} from "@goatcitadel/mission-control-shared/api/client";
import { projectWorkspacePathProblem } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useWorkspaceName } from "../../data/use-workspace-name";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Dialog } from "../../ui/Dialog";
import { restoreFocus } from "../../ui/focus-return";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { hasSessionDraft, useSessionDraftVersion } from "../../../features/native-routes/library/session-drafts";
import { ProjectEditor, projectDraftKey } from "./ProjectEditor";
import { PreferredAgentsLine } from "./PreferredAgents";
import { ProjectFanout } from "./ProjectFanout";
import { ProjectReviewSection } from "./project-review/ProjectReviewSection";

export function ProjectDetail({
  project,
  workspaceId,
  citadelId,
  refresh,
  available,
  pinned,
  togglePin,
}: {
  project: ChatProjectRecord;
  workspaceId: string;
  citadelId?: string;
  available: boolean;
  pinned: boolean;
  refresh: () => Promise<unknown>;
  togglePin: () => void;
}) {
  const route = useCockpitRoute();
  const workspaceName = useWorkspaceName(citadelId, workspaceId) ?? "this workspace";
  const access = useProjectAccess(JSON.stringify([citadelId, workspaceId, project]));
  const [editing, setEditing] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  useSessionDraftVersion();
  const hasDraft =
    !editing && hasSessionDraft(projectDraftKey({ citadelId, workspaceId, projectId: project.projectId }));
  const [review, setReview] = useState<{ token: object; action: "archive" | "restore" } | null>(null);
  const pending = useRef(false);
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    pending.current = false;
    setBusy(false);
    setReview(null);
  }, [access.identity]);
  const sessions = useQuery({
    queryKey: ["chat-project-sessions", access.identity],
    queryFn: ({ signal }) =>
      fetchChatSessions({ workspaceId, citadelId, scope: "mission", view: "active", limit: 200 }, { signal }),
    staleTime: 30_000,
  });
  const currentSessions = sessions.data?.items.filter((item) => item.workspaceId === workspaceId) ?? [];
  const projectSessions = currentSessions.filter((item) => item.projectId === project.projectId);
  const [assignment, setAssignment] = useState("");
  async function action(kind: "archive" | "restore" | "conversation") {
    if (
      !access.current() ||
      !available ||
      pending.current ||
      (kind !== "conversation" && review?.token !== access.token)
    )
      return;
    pending.current = true;
    setBusy(true);
    setError("");
    setReview(null);
    try {
      const fresh = (
        await fetchChatProjects("all", 300, workspaceId, citadelId, { signal: new AbortController().signal })
      ).items.find((item) => item.projectId === project.projectId && item.workspaceId === workspaceId);
      if (!access.current()) return;
      if (!fresh || fresh.revision !== project.revision || fresh.lifecycleStatus !== project.lifecycleStatus)
        throw new Error("This project changed. Refresh and review its current version before trying again.");
      if (kind === "conversation") {
        if (fresh.lifecycleStatus !== "active") throw new Error("Restore this project before starting a conversation.");
        const session = await createChatSession(
          {
            workspaceId,
            citadelId,
            projectId: project.projectId,
            mode: "chat",
            origin: "operator",
            title: `Chat - ${project.name}`,
          },
          { originSurface: "chat" },
        );
        if (access.current())
          route.navigate(
            `/chat?sessionId=${encodeURIComponent(session.sessionId)}&projectId=${encodeURIComponent(project.projectId)}`,
          );
      } else {
        await (kind === "archive" ? archiveChatProject : restoreChatProject)(project.projectId, project.revision);
        if (access.current()) {
          pending.current = false;
          setBusy(false);
          await refresh();
        }
      }
    } catch (cause) {
      if (access.current()) {
        setError(describeApiError(cause).summary);
        pending.current = false;
        setBusy(false);
        await refresh();
      }
    } finally {
      if (access.current()) {
        pending.current = false;
        setBusy(false);
      }
    }
  }
  return (
    <div className="grid min-w-0 grid-cols-1 gap-4">
      <section className="grid gap-3">
        <h2 className="break-words text-xl font-semibold">{project.name}</h2>
        <p className="break-words text-sm text-fg-secondary">{project.description || "No description provided."}</p>
        <p className="text-sm">{project.lifecycleStatus === "archived" ? "Archived project" : "Active project"}</p>
        <p className="break-all text-sm">Workspace path: {project.workspacePath}</p>
        {project.preferredAgentIds ? <PreferredAgentsLine agentIds={project.preferredAgentIds} /> : null}
        {projectWorkspacePathProblem(project.workspacePath) ? (
          <Callout tone="warning" announce={false}>
            This project's folder is outside the workspace folder. Edit the project and choose a folder inside it, for
            example projects/website.
          </Callout>
        ) : null}
        {error ? <Callout tone="error">{error}</Callout> : null}
        <div className="flex flex-wrap gap-2">
          <Button onClick={togglePin}>{pinned ? "Unpin project" : "Pin project"}</Button>
          <Button
            disabled={!available || busy || project.lifecycleStatus !== "active"}
            onClick={() => setEditing(true)}
          >
            {hasDraft ? "Edit project · Unsaved draft" : "Edit project"}
          </Button>
          <Button
            disabled={!available || busy}
            onClick={() =>
              setReview({ token: access.token, action: project.lifecycleStatus === "archived" ? "restore" : "archive" })
            }
          >
            {project.lifecycleStatus === "archived" ? "Restore project" : "Archive project"}
          </Button>
          <Button
            disabled={!available || busy || project.lifecycleStatus !== "active"}
            onClick={() => void action("conversation")}
          >
            New conversation in project
          </Button>
        </div>
        {hasDraft ? (
          <p className="text-sm text-fg-secondary">
            You have an unsaved draft of this project. Open Edit project to finish it.
          </p>
        ) : null}
        <TechnicalDetails label="Project identity and provenance">
          <p className="break-all">
            Project {project.projectId} · Revision {project.revision} · Workspace {workspaceId} · Citadel{" "}
            {citadelId ?? "default"}
          </p>
          <p>
            Created {project.createdAt} · Updated {project.updatedAt}
          </p>
          <p>Color: {project.color || "Not set"}. Pins are local presentation preferences.</p>
        </TechnicalDetails>
      </section>
      {editing ? (
        <div ref={editor}>
          <ProjectEditor
            project={project}
            workspaceId={workspaceId}
            citadelId={citadelId}
            available={available}
            refresh={refresh}
            onSaved={() => setEditing(false)}
            onClose={() => setEditing(false)}
          />
        </div>
      ) : null}
      <ProjectReviewSection
        project={{ projectId: project.projectId, workspaceId, citadelId }}
        folder={project.workspacePath}
        archived={project.lifecycleStatus === "archived"}
        onEditProject={() => {
          flushSync(() => setEditing(true));
          restoreFocus(null, editor.current);
        }}
      />
      <section aria-label="Project conversations" className="grid gap-3 border-t border-line-subtle pt-4">
        <h2 className="text-lg font-semibold">Conversations</h2>
        {sessions.isFetching ? <p role="status">Reading conversations…</p> : null}
        {sessions.error ? <Callout tone="error">{describeApiError(sessions.error).summary}</Callout> : null}
        {!sessions.isPending && !sessions.error && !projectSessions.length ? (
          <p>No active conversations in the loaded history.</p>
        ) : null}
        {projectSessions.length ? (
          <ul aria-label="Conversations in this project" className="divide-y divide-line-subtle">
            {projectSessions.map((session) => (
              <li key={session.sessionId} className="py-1">
                <Button
                  variant="ghost"
                  className="h-auto w-full justify-start whitespace-normal break-words py-2 text-left"
                  onClick={() => route.navigate(`/chat?sessionId=${encodeURIComponent(session.sessionId)}`)}
                >
                  {session.title || "Untitled conversation"}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        <label className="grid gap-1 text-sm">
          Conversation to assign
          <select
            aria-label="Conversation to assign"
            className="min-w-0 rounded-md border border-line-control bg-raised p-2"
            value={assignment}
            onChange={(event) => setAssignment(event.target.value)}
          >
            <option value="">Choose a conversation</option>
            {currentSessions
              .filter((session) => session.projectId !== project.projectId)
              .map((session) => (
                <option key={session.sessionId} value={session.sessionId}>
                  {session.title || "Untitled conversation"}
                </option>
              ))}
          </select>
        </label>
        <p className="text-sm text-fg-secondary">
          Review destination context in the selected conversation before assigning it. Existing turns and drafts stay;
          future turns use this project's context and GoatCitadel resets workbench context.
        </p>
        <Button
          disabled={!available || !assignment || Boolean(sessions.error) || project.lifecycleStatus !== "active"}
          onClick={() =>
            route.navigate(
              `/chat?sessionId=${encodeURIComponent(assignment)}&assignProjectId=${encodeURIComponent(project.projectId)}`,
            )
          }
        >
          Review conversation assignment
        </Button>
        <p className="text-xs text-fg-muted">
          Showing up to 200 recent conversations. Use Chat history to locate older conversations.
        </p>
      </section>
      <ProjectHome
        key={`home:${access.identity}`}
        project={project}
        workspaceId={workspaceId}
        citadelId={citadelId}
        available={available}
      />
      <ProjectFanout
        key={`fanout:${access.identity}`}
        project={project}
        workspaceId={workspaceId}
        citadelId={citadelId}
      />
      <Dialog
        open={Boolean(review)}
        onOpenChange={(open) => {
          if (!open) setReview(null);
        }}
        title={review?.action === "restore" ? "Restore project" : "Archive project"}
        description={`Review ${project.name} in ${workspaceName}.`}
      >
        <p className="mb-3 text-sm">
          {review?.action === "restore"
            ? "Restore returns this project to active lists. Previously revoked or expired grants remain unchanged."
            : "Archive removes this project from active lists. This does not delete it or its conversations. Archived projects cannot authorize automatic fan-out."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => setReview(null)}>Cancel</Button>
          <Button
            variant="primary"
            disabled={busy || !available || review?.token !== access.token}
            onClick={() => {
              if (review) void action(review.action);
            }}
          >
            {review?.action === "restore" ? "Confirm restore" : "Confirm archive"}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
