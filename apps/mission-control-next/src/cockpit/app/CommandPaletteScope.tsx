/** Keep the workspace line and hint in place while the command list loads. */
export function CommandPaletteScope({
  workspaceId,
  name,
  query,
}: {
  workspaceId?: string | null;
  name?: string | null;
  query: string;
}) {
  return (
    <p className="shrink-0 px-3 py-2 text-sm text-fg-secondary">
      <span className="block truncate" title={workspaceId ? (name ?? undefined) : undefined}>
        {workspaceId ? `Workspace: ${name ?? "current workspace"}.` : "No workspace selected."}
      </span>
      {query.trim().length < 2 ? " Type at least two characters to search." : ""}
    </p>
  );
}
