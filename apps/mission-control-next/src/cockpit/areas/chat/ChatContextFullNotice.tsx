import { lazy, Suspense } from "react";
import { useChatContextUsageQuery, type ChatContextUsageProps } from "./chat-context-usage-query";
import { CONTEXT_NOTICE_PERCENT, contextPercent } from "./context-usage-words";

/** Most conversations never get this full, so the notice itself is not part of what every start downloads. */
const Notice = lazy(() =>
  import("./ChatContextUsage").then(
    ({ ChatContextNotice }) => ({ default: ChatContextNotice }),
    () => ({
      default: ({ percent }: ChatContextUsageProps & { percent: number }) => (
        <p className="px-3 py-2 text-center text-sm text-fg-secondary">{`This conversation is about ${percent}% full.`}</p>
      ),
    }),
  ),
);

/** Above the message box, only once the conversation is getting full. */
export function ChatContextFullNotice(props: ChatContextUsageProps) {
  return <FullNotice key={props.sessionId} {...props} />;
}

function FullNotice(props: ChatContextUsageProps) {
  const percent = contextPercent(useChatContextUsageQuery(props).usage.data?.usage);
  if (percent === undefined || percent < CONTEXT_NOTICE_PERCENT) return null;
  return (
    <Suspense fallback={null}>
      <Notice {...props} percent={percent} />
    </Suspense>
  );
}
