import { lazy, type ComponentProps } from "react";
import { DeferredChatLeaf } from "./DeferredChatLeaves";

const ChatComposerPalette = lazy(async () => ({
  default: (await import("./ChatComposerPalette")).ChatComposerPalette,
}));

export function DeferredComposerPalette({
  props,
  ...handlers
}: ComponentProps<typeof ChatComposerPalette> & { props: { selectedSessionId?: string | null } }) {
  const { composerPalette, commandSuggestions, selectedSessionId } = props;
  if (!composerPalette?.globalOpen && !composerPalette?.loading && commandSuggestions.length === 0) return null;
  return (
    <DeferredChatLeaf label="Suggestions" identity={selectedSessionId ?? ""}>
      <ChatComposerPalette props={props} {...handlers} />
    </DeferredChatLeaf>
  );
}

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
