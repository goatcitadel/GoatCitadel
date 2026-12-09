import { lazy, Suspense, type ComponentProps } from "react";

// The strip and its icons load only once Talk starts, so they stay out of the Cockpit's first download.
const ChatTalkStrip = lazy(async () => ({ default: (await import("./ChatTalkStrip")).ChatTalkStrip }));

export function DeferredChatTalkStrip(props: ComponentProps<typeof ChatTalkStrip>) {
  if (!props.state) return null;
  return (
    <Suspense fallback={null}>
      <ChatTalkStrip {...props} />
    </Suspense>
  );
}
