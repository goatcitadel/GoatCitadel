import { lazy, type ComponentProps } from "react";
import { DeferredChatLeaf } from "../DeferredChatLeaves";

const CanvasTurnWidgets = lazy(async () => ({
  default: (await import("./CanvasSession")).CanvasTurnWidgets,
}));
const CanvasPinnedPanel = lazy(async () => ({
  default: (await import("./CanvasSession")).CanvasPinnedPanel,
}));

/** The Canvas widgets a turn made, below it. A turn without any loads no Canvas code. */
export function DeferredCanvasTurnWidgets(props: ComponentProps<typeof CanvasTurnWidgets>) {
  if (!props.canvas.widgets.some((widget) => widget.turnId === props.turnId)) return null;
  return (
    <div className="mx-auto w-full max-w-3xl space-y-3 px-3 pb-4 sm:px-6">
      <DeferredChatLeaf label="Canvas widgets" identity={props.turnId}>
        <CanvasTurnWidgets {...props} />
      </DeferredChatLeaf>
    </div>
  );
}

/** Pinned widgets stay above the messages; an open one scrolls in its own space and never hides the conversation. */
export function DeferredCanvasPinnedPanel(props: ComponentProps<typeof CanvasPinnedPanel>) {
  if (!props.canvas.widgets.some((widget) => widget.pinned)) return null;
  return (
    <div className="mx-auto max-h-1/2 w-full max-w-3xl shrink-0 overflow-y-auto px-3 py-2 sm:px-6">
      <DeferredChatLeaf label="Pinned widgets" identity={props.canvas.scope} loadingVisible={false}>
        <CanvasPinnedPanel key={props.canvas.scope} {...props} />
      </DeferredChatLeaf>
    </div>
  );
}
