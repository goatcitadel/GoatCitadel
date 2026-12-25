import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { CanvasReport, CanvasWidgetRecord } from "@goatcitadel/contracts";
import {
  getGatewayAccessRevision,
  subscribeGatewayAccessChange,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { request } from "@goatcitadel/mission-control-shared/api/client-core";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";

export type CanvasWidget = CanvasWidgetRecord & { report?: CanvasReport };
type SessionWidgets = { widgets: CanvasWidget[]; htmlEnabled: boolean };
export type SessionCanvas = ReturnType<typeof useSessionCanvas>;
export const CANVAS_WIDGETS_ROUTE = "/api/v1/canvas/widgets";

function isPassingFailure(error: unknown) {
  return error instanceof ApiRequestError && (error.kind === "network" || (error.status ?? 0) >= 500);
}

export function useSessionCanvas(
  sessionId: string | null,
  workspaceId: string | undefined,
  hasSessionWidgets: boolean,
) {
  const scope = new URLSearchParams({ sessionId: sessionId ?? "", workspaceId: workspaceId ?? "default" }).toString();
  const [state, setState] = useState<{ scope: string; access: number; data: SessionWidgets }>();
  // Signing in again as the same caller keeps this mounted, so widgets are tied to the access they were read with.
  const access = useSyncExternalStore(subscribeGatewayAccessChange, getGatewayAccessRevision, () => 0);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!sessionId || !hasSessionWidgets) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const data = await request<SessionWidgets>(`${CANVAS_WIDGETS_ROUTE}?${scope}`);
        if (stopped) return;
        setState({ scope, access, data });
      } catch (error) {
        if (stopped) return;
        // A dropped connection or a restarting Gateway keeps what is shown, so a widget in use is not reset.
        // Anything else, such as refused access, takes it down.
        if (!isPassingFailure(error)) setState(undefined);
      }
      timer = setTimeout(() => void read(), 4000);
    }
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [sessionId, hasSessionWidgets, scope, access, revision]);
  const current = sessionId && hasSessionWidgets && state?.scope === scope && state.access === access;
  const data = current ? state.data : undefined;
  return useMemo(
    () => ({
      widgets: data?.widgets ?? [],
      htmlEnabled: data?.htmlEnabled === true,
      scope,
      pin: async (widget: CanvasWidget) => {
        await request(`${CANVAS_WIDGETS_ROUTE}/${encodeURIComponent(widget.widgetId)}/pin?${scope}`, {
          method: "PUT",
          body: JSON.stringify({ pinned: !widget.pinned }),
        });
        refresh((count) => count + 1);
      },
    }),
    [data, scope],
  );
}
