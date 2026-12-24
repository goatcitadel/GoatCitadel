import { useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatContextCompactionAvailability, ChatContextUsageResponse } from "@goatcitadel/contracts";
import { compactChatContext, fetchChatContextUsage } from "@goatcitadel/mission-control-shared/api/chat";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { Button } from "../../ui/Button";
import { CONTEXT_NOTICE_PERCENT, contextPercent, describeContextUsage } from "./context-usage-words";

const REQUESTED_TEXT = "Older messages will be shortened from the next message on.";
const UNAVAILABLE_TEXT: Partial<Record<ChatContextCompactionAvailability, string>> = {
  nothing_to_compact: "There is nothing more to shorten right now.",
  paused: "Shortening is paused here because earlier attempts didn't help.",
};

/** The browser's own bar ignores the theme. */
const BAR_CLASS =
  "block h-1.5 w-full appearance-none overflow-hidden rounded-full border-0 bg-line [&::-moz-progress-bar]:bg-accent [&::-webkit-progress-bar]:bg-line [&::-webkit-progress-value]:bg-accent";

interface Props {
  active: MissionThreadedActiveSessionSurfaceProps | null;
  sessionId: string | undefined;
}

/** The size changes when an answer finishes or another version of it is chosen, so the last turn is part of the key. */
function useContextUsage({ active, sessionId }: Props) {
  const client = useQueryClient();
  const known = active?.selectedSessionId === sessionId ? sessionId : undefined;
  const lastTurn = active?.thread?.turns.filter((turn) => turn.branch.isSelectedPath).at(-1);
  const queryKey = ["chat", "context-usage", known, lastTurn?.turnId, lastTurn?.trace.status] as const;
  const usage = useQuery({
    queryKey,
    queryFn: () => fetchChatContextUsage(known!),
    enabled: Boolean(known && lastTurn),
    placeholderData: (previous: ChatContextUsageResponse | undefined) =>
      previous?.sessionId === known ? previous : undefined,
  });
  const compact = useMutation({
    // The answer belongs to the conversation and turn it was asked for, which may no longer be the ones on screen.
    mutationFn: (asked: typeof queryKey) => compactChatContext(asked[2]!),
    onSuccess: (response, asked) => client.setQueryData(asked, response),
    onError: (_error, asked) => client.invalidateQueries({ queryKey: asked }),
  });
  return {
    usage,
    compact: () => compact.mutate(queryKey),
    compacting: compact.isPending,
    compactError: compact.isError && compact.variables?.[3] === lastTurn?.turnId ? compact.error : undefined,
    canCompact: active?.historicalReadOnly !== true,
  };
}

function CompactControl({ context }: { context: ReturnType<typeof useContextUsage> }) {
  const { usage, compact, compacting, compactError, canCompact } = context;
  // The pressed button is replaced by what happens next, so focus moves to that text and it is read out.
  const pressed = useRef(false);
  const focusResult = (element: HTMLParagraphElement | null) => {
    if (!element || !pressed.current) return;
    pressed.current = false;
    // Only when the button took focus with it; never away from something the operator moved to meanwhile.
    if (document.activeElement && document.activeElement !== document.body) return;
    element.focus({ preventScroll: true });
  };
  const availability = usage.data?.compaction;
  if (availability === "requested") {
    return (
      <p ref={focusResult} tabIndex={-1} className="text-fg-secondary">
        {REQUESTED_TEXT}
      </p>
    );
  }
  const offered = canCompact && availability === "available";
  if (!offered && !compactError) return null;
  return (
    <div className="flex flex-col items-start gap-1">
      {offered ? (
        <Button
          size="sm"
          loading={compacting}
          loadingLabel="Compacting…"
          onClick={() => {
            pressed.current = true;
            compact();
          }}
        >
          Compact now
        </Button>
      ) : null}
      {compactError ? (
        <p ref={offered ? undefined : focusResult} tabIndex={-1} role="alert" className="text-status-failed">
          {describeApiError(compactError).summary}
        </p>
      ) : null}
    </div>
  );
}

/** Chat details › Context: always says how full the conversation is. */
export function ChatContextUsagePanel(props: Props) {
  return <UsagePanel key={props.sessionId} {...props} />;
}

function UsagePanel(props: Props) {
  const context = useContextUsage(props);
  const { usage } = context;
  if (!usage.data && !usage.isError) return null;
  const percent = contextPercent(usage.data?.usage);
  const unavailable = usage.data ? UNAVAILABLE_TEXT[usage.data.compaction] : undefined;
  return (
    <section aria-label="Conversation size" className="space-y-2 border-b border-line-subtle pb-3">
      <h3 className="font-medium text-fg">This conversation</h3>
      {usage.data ? (
        <>
          <p className="text-fg-secondary">{describeContextUsage(usage.data.usage)}</p>
          {percent === undefined ? null : (
            <progress aria-label="Conversation size" className={BAR_CLASS} value={percent} max={100} />
          )}
          <CompactControl context={context} />
          <p className="text-fg-muted">
            {unavailable ?? "Compacting shortens older messages for the model. You still see all of them."}
          </p>
        </>
      ) : (
        <p className="text-fg-muted">The size of this conversation could not be loaded.</p>
      )}
    </section>
  );
}

/** Above the message box, only once the conversation is getting full. */
export function ChatContextFullNotice(props: Props) {
  return <FullNotice key={props.sessionId} {...props} />;
}

function FullNotice(props: Props) {
  const context = useContextUsage(props);
  const percent = contextPercent(context.usage.data?.usage);
  if (percent === undefined || percent < CONTEXT_NOTICE_PERCENT) return null;
  const unavailable = context.usage.data ? UNAVAILABLE_TEXT[context.usage.data.compaction] : undefined;
  return (
    <div className="border-t border-line-subtle bg-raised px-3 py-2 max-sm:px-2">
      <div
        role="group"
        aria-label="Conversation size"
        className="mx-auto flex min-h-7 max-w-3xl flex-wrap items-center justify-between gap-2 text-sm"
      >
        <p className="text-fg-secondary">{`This conversation is about ${percent}% full.`}</p>
        <CompactControl context={context} />
        {unavailable ? <p className="text-fg-muted">{unavailable}</p> : null}
      </div>
    </div>
  );
}
