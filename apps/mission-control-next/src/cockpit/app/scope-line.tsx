import { createContext, useContext, type ReactNode } from "react";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useCitadelNameRead } from "../data/use-citadel-name";
import { useWorkspaceNameRead } from "../data/use-workspace-name";

/** The Citadel and workspace the page belongs to, in the wording the More sheet uses. */
export function cockpitScopeLine(citadelName: string, workspaceName: string | undefined): string {
  return citadelName.startsWith("Reading Citadel")
    ? "Loading workspace…"
    : `${citadelName} / ${workspaceName ?? "Workspace"}`;
}

const ScopeLineContext = createContext(false);

/**
 * Below the desktop width the sidebar that names the workspace is not on screen, so pages say where they are. The
 * provider only decides whether that applies; the names are read by the line itself, so the shell reads nothing
 * (and needs no query client) on a desktop.
 */
export function ScopeLineProvider({ children }: { children: ReactNode }) {
  const small = useMediaQuery(RESPONSIVE_QUERIES.belowDesktop);
  return <ScopeLineContext.Provider value={small}>{children}</ScopeLineContext.Provider>;
}

type Read = { phase: "loading" | "failed" | "ready"; name?: string };

/** What the page line says: loading until both names are read, unavailable if either read failed, else the names. Branches on the read phase, never on the name text. */
export function pageScopeLine(citadel: Read, workspace: Read): string {
  if (citadel.phase === "failed" || workspace.phase === "failed") return "Workspace unavailable";
  if (citadel.phase === "loading" || workspace.phase === "loading" || !citadel.name || !workspace.name)
    return "Loading workspace…";
  return `In ${citadel.name} / ${workspace.name}`;
}

function ScopeLineText({ className }: { className: string }) {
  const { activeCitadelId, activeWorkspaceId } = useUiPreferences();
  const workspace = useWorkspaceNameRead(activeCitadelId, activeWorkspaceId);
  const citadel = useCitadelNameRead(activeCitadelId, true);
  return (
    <p data-cockpit-page-scope="" className={`${className} truncate text-xs text-fg-muted`}>
      {pageScopeLine(citadel, workspace)}
    </p>
  );
}

/** One quiet line under a page heading naming the Citadel and workspace; nothing outside a provider or on a desktop. */
export function ScopeLine({ className = "mt-1" }: { className?: string }) {
  return useContext(ScopeLineContext) ? <ScopeLineText className={className} /> : null;
}
