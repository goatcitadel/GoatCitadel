import { useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { buildGatewayUrl, readGatewayAuthHeaders } from "@goatcitadel/mission-control-shared/api/client-core";
import { CanvasReportRenderer } from "./CanvasReportRenderer";
import { CanvasWidgetFrame } from "./CanvasWidgetFrame";
import { useStableHandler } from "../../../../features/threaded-surface/useStableHandler";
import { Button } from "../../../ui/Button";
import { CANVAS_WIDGETS_ROUTE, type CanvasWidget, type SessionCanvas } from "./use-session-canvas";

export function CanvasTurnWidgets({
  turnId,
  canvas,
  onDraft,
}: {
  turnId: string;
  canvas: SessionCanvas;
  onDraft: (text: string) => boolean | void;
}) {
  return canvas.widgets
    .filter((widget) => widget.turnId === turnId)
    .map((widget) => <CanvasCard key={widget.widgetId} widget={widget} canvas={canvas} onDraft={onDraft} />);
}

/** Calls back when the element leaves the page while focus is on or inside it. */
function useRemovedWithFocus<Element extends HTMLElement>(onRemoved: (() => void) | undefined) {
  const ref = useRef<Element>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    return () => {
      if (element?.contains(globalThis.document.activeElement)) onRemoved?.();
    };
  }, [onRemoved]);
  return ref;
}

function PinnedSummary({ onRemovedWithFocus }: { onRemovedWithFocus: () => void }) {
  return <summary ref={useRemovedWithFocus<HTMLElement>(onRemovedWithFocus)}>Pinned widgets</summary>;
}

export function CanvasPinnedPanel({
  canvas,
  onDraft,
  onFocusLost,
}: {
  canvas: SessionCanvas;
  onDraft: (text: string) => boolean | void;
  /** The panel went away while it held focus. */
  onFocusLost?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDetailsElement>(null);
  // Runs once the card is gone: focus stays in the panel while it has other widgets.
  const returnFocus = useStableHandler(() =>
    queueMicrotask(() => {
      const summary = panel.current?.querySelector("summary");
      if (summary) summary.focus();
      else onFocusLost?.();
    }),
  );
  const pinned = canvas.widgets.filter((widget) => widget.pinned);
  if (!pinned.length) return null;
  return (
    <details ref={panel} className="canvas-pins" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <PinnedSummary onRemovedWithFocus={returnFocus} />
      {open &&
        pinned.map((widget) => (
          <CanvasCard
            key={widget.widgetId}
            widget={widget}
            canvas={canvas}
            onDraft={onDraft}
            onRemovedWithFocus={returnFocus}
          />
        ))}
    </details>
  );
}

function CanvasCard({
  widget,
  canvas,
  onDraft,
  onRemovedWithFocus,
}: {
  widget: CanvasWidget;
  canvas: SessionCanvas;
  onDraft: (text: string) => boolean | void;
  onRemovedWithFocus?: () => void;
}) {
  const card = useRemovedWithFocus<HTMLElement>(onRemovedWithFocus);
  const path = `${CANVAS_WIDGETS_ROUTE}/${encodeURIComponent(widget.widgetId)}/document?${canvas.scope}`;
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
    <section ref={card} className="canvas-card" aria-label={widget.title}>
      <header>
        <strong>{widget.title}</strong>
        <Button size="sm" variant="secondary" onClick={() => pin.mutate()} loading={pin.isPending}>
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
          <p>Loading widget…</p>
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
