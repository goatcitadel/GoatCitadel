import { lazy, type ComponentProps } from "react";
import { DeferredChatLeaf } from "./DeferredChatLeaves";

const CapturedWorkflowReview = lazy(async () => ({
  default: (await import("./ChatCapturedWorkflowReview")).ChatCapturedWorkflowReview,
}));

export function DeferredCapturedWorkflowReview(props: ComponentProps<typeof CapturedWorkflowReview>) {
  return (
    <DeferredChatLeaf label="Captured workflow" identity="">
      <CapturedWorkflowReview {...props} />
    </DeferredChatLeaf>
  );
}

const RouteNotices = lazy(async () => ({ default: (await import("./ChatRouteNotices")).ChatRouteNotices }));

export function DeferredChatRouteNotices(props: ComponentProps<typeof RouteNotices>) {
  return (
    <DeferredChatLeaf label="Model notice" identity="">
      <RouteNotices {...props} />
    </DeferredChatLeaf>
  );
}
