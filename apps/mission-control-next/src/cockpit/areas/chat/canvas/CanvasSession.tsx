import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { CanvasReport, CanvasWidgetRecord } from "@goatcitadel/contracts";
import { buildGatewayUrl, readGatewayAuthHeaders, request } from "@goatcitadel/mission-control-shared/api/client-core";
import { CanvasReportRenderer } from "./CanvasReportRenderer";
import { CanvasWidgetFrame } from "./CanvasWidgetFrame";
import { Button } from "../../../ui/Button";

type Widget = CanvasWidgetRecord & { report?: CanvasReport };
type SessionWidgets = { widgets: Widget[]; htmlEnabled: boolean };
const route = "/api/v1/canvas/widgets";

export function useSessionCanvas(
  sessionId: string | null,
  workspaceId: string | undefined,
  hasSessionWidgets: boolean,
) {
  const scope = new URLSearchParams({ sessionId: sessionId ?? "", workspaceId: workspaceId ?? "default" }).toString();
  const [state, setState] = useState<{ scope: string; data: SessionWidgets }>();
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!sessionId || !hasSessionWidgets) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const data = await request<SessionWidgets>(`${route}?${scope}`).catch(() => undefined);
      if (stopped) return;
      setState(data ? { scope, data } : undefined);
      timer = setTimeout(() => void read(), 4000);
    }
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [sessionId, hasSessionWidgets, scope, revision]);
  const data = sessionId && hasSessionWidgets && state?.scope === scope ? state.data : undefined;
  return {
    widgets: data?.widgets ?? [],
    htmlEnabled: data?.htmlEnabled === true,
    scope,
    pin: async (widget: Widget) => {
      await request(`${route}/${encodeURIComponent(widget.widgetId)}/pin?${scope}`, {
        method: "PUT",
        body: JSON.stringify({ pinned: !widget.pinned }),
      });
      refresh((current) => current + 1);
    },
  };
}

export function CanvasTurnWidgets({
  turnId,
  canvas,
  onDraft,
}: {
  turnId: string;
  canvas: ReturnType<typeof useSessionCanvas>;
  onDraft: (text: string) => boolean | void;
}) {
  return canvas.widgets
    .filter((widget) => widget.turnId === turnId)
    .map((widget) => <CanvasCard key={widget.widgetId} widget={widget} canvas={canvas} onDraft={onDraft} />);
}

export function CanvasPinnedPanel({
  canvas,
  onDraft,
}: {
  canvas: ReturnType<typeof useSessionCanvas>;
  onDraft: (text: string) => boolean | void;
}) {
  const [open, setOpen] = useState(false);
  const pinned = canvas.widgets.filter((widget) => widget.pinned);
  if (!pinned.length) return null;
  return (
    <details className="canvas-pins" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Pinned widgets</summary>
      {open &&
        pinned.map((widget) => <CanvasCard key={widget.widgetId} widget={widget} canvas={canvas} onDraft={onDraft} />)}
    </details>
  );
}

function CanvasCard({
  widget,
  canvas,
  onDraft,
}: {
  widget: Widget;
  canvas: ReturnType<typeof useSessionCanvas>;
  onDraft: (text: string) => boolean | void;
}) {
  const path = `${route}/${encodeURIComponent(widget.widgetId)}/document?${canvas.scope}`;
  const document = useQuery({
    queryKey: ["canvas-document", path, widget.contentHash],
    enabled: widget.kind === "html_sandboxed" && canvas.htmlEnabled,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(buildGatewayUrl(path), { headers: readGatewayAuthHeaders(path), signal });
      if (!response.ok) throw new Error("Canvas document is unavailable.");
      return response.text();
    },
  });
  const pin = useMutation({ mutationFn: () => canvas.pin(widget) });
  return (
    <section className="canvas-card" aria-label={widget.title}>
      <header>
        <strong>{widget.title}</strong>
        <Button size="sm" variant="secondary" onClick={() => pin.mutate()} disabled={pin.isPending}>
          {widget.pinned ? "Unpin" : "Pin"}
        </Button>
      </header>
      {pin.isError && <p role="status">The pin couldn’t be saved.</p>}
      {widget.report && <CanvasReportRenderer report={widget.report} />}
      {widget.kind === "html_sandboxed" &&
        (!canvas.htmlEnabled ? (
          <CanvasWidgetFrame title={widget.title} document="" enabled={false} allowPrompt={false} onPrompt={onDraft} />
        ) : document.isError ? (
          <p role="status">
            Widget couldn’t load.{" "}
            <Button size="sm" variant="secondary" onClick={() => void document.refetch()}>
              Try again
            </Button>
          </p>
        ) : document.data === undefined ? (
          <p role="status">Loading widget…</p>
        ) : (
          <CanvasWidgetFrame
            title={widget.title}
            document={document.data}
            enabled
            allowPrompt={widget.capabilities.prompt === true}
            onPrompt={onDraft}
          />
        ))}
    </section>
  );
}
