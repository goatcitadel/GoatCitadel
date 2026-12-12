import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { RealtimeEvent } from "@goatcitadel/mission-control-shared/api/shell-client";
import { queryKeys } from "./query-keys";

const RETAINED_LIMIT = 100;
/** While the stream is open, live events extend the activity reads; polling them is only a fallback. */
export const ACTIVITY_FALLBACK_MS = 120_000;
interface ActivityPage {
  items: RealtimeEvent[];
  nextCursor?: string;
}

/**
 * Live events extend the last read of the retained window instead of re-reading it on a timer.
 * System Activity is global. Work History only gains events linked to its workspace.
 * Nothing is written before the first read, so an empty cache never looks like a complete window.
 */
export function appendRetainedActivity(queryClient: QueryClient, event: RealtimeEvent): void {
  const append = (queryKey: QueryKey) =>
    queryClient.setQueryData<ActivityPage>(queryKey, (current) => {
      if (!current) return current;
      if (current.items.some((item) => item.eventId === event.eventId)) return current;
      return { ...current, items: [event, ...current.items].slice(0, RETAINED_LIMIT) };
    });
  append(queryKeys.systemActivity());
  if (event.links?.workspaceId) append(queryKeys.workActivity(event.links.workspaceId));
}
