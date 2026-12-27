import { lazy, Suspense, type ReactNode } from "react";
import type * as LaterNotices from "./ChatLaterNotices";

/** A part of the notice area that loads when it is first shown. When it can't load, only its fallback shows. */
export const laterNotice = <Name extends keyof typeof LaterNotices>(name: Name) =>
  lazy(() =>
    import("./ChatLaterNotices").then(
      (notices) => ({ default: notices[name] }),
      () => ({ default: (({ fallback }: { fallback?: ReactNode }) => fallback) as (typeof LaterNotices)[Name] }),
    ),
  );
const ChatCommandNotice = laterNotice("ChatCommandNotice");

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
