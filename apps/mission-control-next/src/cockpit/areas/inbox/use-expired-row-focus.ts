import { useCallback, useEffect, useRef, type FocusEvent, type RefObject } from "react";
import type { OperatorInboxItem } from "@goatcitadel/contracts";
import type { WindowedRecordListHandle } from "../../ui/WindowedRecordList";
import type { InboxViewGroupId } from "./inbox-triage";

/**
 * A row that expires is rebuilt under Expired, so focus inside it would drop to the page. This moves it to the same
 * row's Details button in its new place; focus the operator has moved elsewhere is left alone.
 * `focusedRow` is the id of the row that last had focus; the page reports focus through `trackFocus`.
 */
export function useExpiredRowFocus({
  orderedItems,
  groupOf,
  listHandles,
}: {
  orderedItems: readonly OperatorInboxItem[];
  groupOf: (item: OperatorInboxItem) => InboxViewGroupId;
  listHandles: RefObject<Map<string, WindowedRecordListHandle>>;
}) {
  const focusedRow = useRef<string | null>(null);
  const trackFocus = useCallback((event: FocusEvent) => {
    focusedRow.current = event.target.closest("[data-inbox-row]")?.getAttribute("data-inbox-row") ?? null;
  }, []);
  const waiting = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const wasWaiting = waiting.current;
    waiting.current = new Set(orderedItems.filter((item) => groupOf(item) === "needs_decision").map((item) => item.id));
    const id = focusedRow.current;
    const item = orderedItems.find((entry) => entry.id === id);
    if (!item || !wasWaiting.has(item.id) || groupOf(item) !== "expired") return;
    const active = document.activeElement;
    const lost = !active || active === document.body || !active.isConnected;
    if (lost && !document.querySelector('[role="dialog"]'))
      listHandles.current.get("expired")?.focusRecord(item.id, "[data-inbox-detail]");
  }, [orderedItems, groupOf, listHandles]);
  return { focusedRow, trackFocus };
}
