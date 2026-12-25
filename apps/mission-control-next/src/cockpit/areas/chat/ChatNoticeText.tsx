import { lazy, Suspense, type ReactNode } from "react";

const ChatCommandNotice = lazy(() =>
  import("./ChatCommandNotice").then(
    ({ ChatCommandNotice }) => ({ default: ChatCommandNotice }),
    () => ({ default: ({ fallback }: { fallback: ReactNode }) => fallback }),
  ),
);

export function ChatNoticeText({ content }: { content: string }) {
  if (!content.includes("\n")) return <>{content}</>;
  const text = <span className="whitespace-pre-line">{content}</span>;
  if (!content.includes(" - ")) return text;
  return (
    <Suspense fallback={text}>
      <ChatCommandNotice content={content} fallback={text} />
    </Suspense>
  );
}

/** The latest notice above the build editor, where the transcript that normally shows it is hidden. */
export function ChatNoticeStrip({ content }: { content: string }) {
  return (
    <div role="status" className="border-b border-line-subtle bg-sunken px-3 py-2 text-sm text-fg-secondary">
      <ChatNoticeText content={content} />
    </div>
  );
}
