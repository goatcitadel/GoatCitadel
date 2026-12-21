import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { workspaceDurableRunsOptions } from "../areas/work/work-queries";
import { preloadCockpitArea } from "./area-loaders";
import { canPreload } from "./preloadable";
import type { CockpitArea } from "./routes";

function needsFirstPage(state: { data: unknown; errorUpdatedAt: number } | undefined): boolean {
  return state?.data === undefined && !(state?.errorUpdatedAt && Date.now() - state.errorUpdatedAt < 10_000);
}

export function preloadCockpitDestination(client: QueryClient, area: CockpitArea, workspaceId: string): void {
  if (!canPreload()) return;
  preloadCockpitArea(area);
  if (area === "work" && workspaceId) {
    // The board can reuse a warm runs page. Tasks require a fresh read after
    // mount before writes are allowed, so a speculative read would be repeated.
    const runs = workspaceDurableRunsOptions(workspaceId);
    if (needsFirstPage(client.getQueryState(runs.queryKey)))
      void client.prefetchInfiniteQuery({ ...runs, pages: 1, retry: false });
  }
}

export function useCockpitPreload() {
  const client = useQueryClient();
  const { activeWorkspaceId } = useUiPreferences();
  return (area: CockpitArea) => preloadCockpitDestination(client, area, activeWorkspaceId ?? "default");
}
