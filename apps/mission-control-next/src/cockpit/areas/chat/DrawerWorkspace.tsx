import { ChevronDown, Layers } from "lucide-react";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { pageScopeLine } from "../../app/scope-line";
import { useCitadelNameRead } from "../../data/use-citadel-name";
import { useWorkspaceNameRead } from "../../data/use-workspace-name";

/** Load names only while the drawer is mounted, using the same scoped records as the page header. */
export function DrawerWorkspace({ onChange }: { onChange: () => void }) {
  const { activeCitadelId, activeWorkspaceId } = useUiPreferences();
  const name = pageScopeLine(
    useCitadelNameRead(activeCitadelId, true),
    useWorkspaceNameRead(activeCitadelId, activeWorkspaceId),
  );
  return (
    <button
      type="button"
      onClick={onChange}
      title={name}
      aria-haspopup="dialog"
      aria-label={name + ", change Citadel and workspace"}
      className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md border border-line-control px-3 py-2 text-left text-sm font-medium text-fg hover:bg-raised"
    >
      <Layers aria-hidden="true" className="size-4 shrink-0" />
      <span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere">{name}</span>
      <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
    </button>
  );
}
