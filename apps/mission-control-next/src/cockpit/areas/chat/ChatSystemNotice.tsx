import type { ChatThreadSystemNoticeRecord, ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { NativeMessageRenderer } from "./NativeMessageRenderer";
import { ActorTimestamp } from "@goatcitadel/mission-control-shared/components/chat/ChatThreadReadingPrimitives";

/** The Gateway opens the helpers' message with its own heading. */
const HELPERS_HEADING = /^\*\*(Helpers [^*\n]+)\*\*\n+/u;

export function ChatSystemNotice({ notice }: { notice: ChatThreadSystemNoticeRecord }) {
  if (notice.kind === "helpers_finished") return <HelpersNotice notice={notice} />;
  const label = notice.kind === "timer_due" ? "Timer due" : "Heartbeat";
  return (
    <section aria-label={label} className="mx-auto w-full max-w-4xl px-4 py-2">
      <div className="border-b border-line-subtle bg-sunken px-3 py-2">
        <p className="text-xs text-fg-muted">
          <strong className="text-fg">{label}</strong> · <ActorTimestamp timestamp={notice.message.timestamp} />
        </p>
        <p className="mt-1 whitespace-pre-wrap wrap-anywhere text-sm text-fg">{notice.message.content}</p>
      </div>
    </section>
  );
}

/** What the conversation shows above one message. */
export function BeforeTurn({
  notices,
  agentChange,
}: {
  notices?: readonly ChatThreadSystemNoticeRecord[];
  agentChange?: string;
}) {
  return (
    <>
      {notices?.map((notice) => (
        <ChatSystemNotice key={notice.noticeId} notice={notice} />
      ))}
      {agentChange ? (
        <p className="mx-auto w-full max-w-3xl px-3 pt-4 text-center text-xs text-fg-muted sm:px-6">{agentChange}</p>
      ) : null}
    </>
  );
}

function HelpersNotice({ notice }: { notice: ChatThreadSystemNoticeRecord }) {
  const { content, timestamp } = notice.message;
  const label = HELPERS_HEADING.exec(content)?.[1] ?? "Helpers finished";
  return (
    <section aria-label={label} className="mx-auto w-full max-w-4xl px-4 py-2">
      <p className="mb-1 text-xs text-fg-muted">
        <strong className="text-sm text-fg">{label}</strong> · <ActorTimestamp timestamp={timestamp} />
      </p>
      <NativeMessageRenderer role="assistant" content={content.replace(HELPERS_HEADING, "")} />
    </section>
  );
}

export function partitionSystemNotices(
  systemNotices: ChatThreadSystemNoticeRecord[] | undefined,
  visibleTurns: ChatThreadTurnRecord[],
) {
  const noticesBeforeTurn = new Map<string, ChatThreadSystemNoticeRecord[]>();
  // Helpers' findings belong to the branch of the reply that started them, as they do for the model.
  const shown = new Set(visibleTurns.map((turn) => turn.turnId));
  const notices = (systemNotices ?? []).filter(
    (notice) => notice.kind !== "helpers_finished" || shown.has(notice.turnId),
  );
  let nextNotice = 0;
  for (const turn of visibleTurns) {
    const start = nextNotice;
    const turnTime = Date.parse(turn.userMessage.timestamp);
    while (nextNotice < notices.length && Date.parse(notices[nextNotice]!.message.timestamp) < turnTime) {
      nextNotice += 1;
    }
    if (nextNotice > start) noticesBeforeTurn.set(turn.turnId, notices.slice(start, nextNotice));
  }
  return { noticesBeforeTurn, trailingNotices: notices.slice(nextNotice) };
}
