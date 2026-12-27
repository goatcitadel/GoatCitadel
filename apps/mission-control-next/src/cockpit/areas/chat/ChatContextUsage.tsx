import { useEffect, useId } from "react";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import type { ChatContextCompactionPause, ChatContextUsageResponse } from "@goatcitadel/contracts";
import { compactChatContext } from "@goatcitadel/mission-control-shared/api/chat";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { formatClockTime } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { PROGRESS_BAR_CLASS } from "../../ui/progress-bar";
import { useChatContextUsageQuery, type ChatContextUsageProps } from "./chat-context-usage-query";
import { describePause, retryShortening, takeUpApproval, useShorteningApproval } from "./ChatShorteningRetry";
import { contextPercent, describeContextUsage } from "./context-usage-words";

const NOTHING_TEXT = "There is nothing more to shorten right now.";

/** What was asked for or why it is paused, or undefined when there is nothing to say about it. */
function describeShortening(usage: ChatContextUsageResponse | undefined): string | undefined {
  if (usage?.compaction === "paused") return describePause(usage.sessionId, usage.pause);
  if (usage?.compaction !== "requested") return undefined;
  return usage.retryUntil
    ? `Your next message shortens the older ones first. Send it before ${formatClockTime(usage.retryUntil)}.`
    : "Older messages will be shortened from the next message on.";
}

interface CompactRequest {
  /** The query of the conversation and turn it was asked for, which may no longer be the ones on screen. */
  asked: ReturnType<typeof useChatContextUsageQuery>["queryKey"];
  paused?: ChatContextCompactionPause;
  /** Nobody pressed anything here: it goes on with an approval that was asked for earlier or elsewhere. */
  goesOn?: true;
}

function useContextUsage(props: ChatContextUsageProps) {
  const client = useQueryClient();
  const { usage, queryKey } = useChatContextUsageQuery(props);
  const pause = usage.data?.pause;
  const canCompact = props.active?.historicalReadOnly !== true;
  // The conversation can be shown in two places at once, and what was pressed in one is under way in both.
  const mutationKey = queryKey.slice(0, 3);
  const compacting = useIsMutating({ mutationKey, exact: true }) > 0;
  const compact = useMutation({
    mutationKey,
    mutationFn: async ({ asked, paused }: CompactRequest) =>
      paused ? { retryUntil: await retryShortening(asked[2]!, paused) } : await compactChatContext(asked[2]!),
    onSuccess: (response, { asked }) => {
      if ("sessionId" in response) return void client.setQueryData(asked, response);
      // Shown at once, and also if the conversation went on meanwhile: a started try must not look like the pause it
      // came from until the state is read again.
      const conversation = { queryKey: asked.slice(0, 3) };
      client.setQueriesData<ChatContextUsageResponse>(
        conversation,
        (known) => known && { ...known, ...response, compaction: "requested", pause: undefined },
      );
      return client.invalidateQueries(conversation);
    },
    onError: (_error, { asked }) => client.invalidateQueries({ queryKey: asked.slice(0, 3) }),
  });
  useEffect(() => {
    if (pause && canCompact && !compacting && takeUpApproval(pause))
      compact.mutate({ asked: queryKey, paused: pause, goesOn: true });
  });
  const approval = useShorteningApproval(queryKey[2], compact.isPending && !compact.variables.goesOn);
  // Another window may have done what failed here, and then nothing is wrong.
  const failed = compact.isError && usage.data?.compaction !== "requested";
  return {
    usage,
    pause,
    compact: () => compact.mutate({ asked: queryKey, paused: pause }),
    compacting,
    compactError: failed && compact.variables.asked[3] === queryKey[3] ? compact.error : undefined,
    canCompact,
    approval,
  };
}

// The place whose buttons, or whose approval, were used last.
let usedPlace: string | undefined;

/** `lead` starts the line that says what was asked for or why it is paused, and whether that is still certain. */
function CompactControl({ context, lead }: { context: ReturnType<typeof useContextUsage>; lead?: string }) {
  const { usage, pause, compact, compacting, compactError, canCompact, approval } = context;
  const place = useId();
  // The pressed button is replaced by what happens next, so focus moves to that text and it is read out.
  const focusResult = (element: HTMLParagraphElement | null) => {
    if (!element || usedPlace !== place) return;
    usedPlace = undefined;
    // Only when the button took focus with it, which leaves focus on the page or the sheet around this; never away from
    // something the operator moved to meanwhile.
    if (document.activeElement && !document.activeElement.contains(element)) return;
    element.focus({ preventScroll: true });
  };
  const offered = canCompact && (usage.data?.compaction === "available" || pause !== undefined);
  const stale = usage.data && usage.isError && "GoatCitadel couldn't read this again, so it may be out of date.";
  const text = [lead, describeShortening(usage.data), stale].filter(Boolean).join(" ");
  return (
    <>
      {text ? (
        <p
          ref={offered || compactError ? undefined : focusResult}
          tabIndex={-1}
          className="min-w-0 flex-1 basis-64 text-fg-secondary"
        >
          {text}
        </p>
      ) : null}
      {offered ? (
        <div className="flex flex-wrap items-center gap-2" onClickCapture={() => void (usedPlace = place)}>
          <Button
            size="sm"
            loading={compacting}
            loadingLabel={approval ? "Waiting for approval…" : pause ? "One moment…" : "Compacting…"}
            onClick={compact}
          >
            {pause ? "Try shortening again" : "Compact now"}
          </Button>
          {approval}
        </div>
      ) : null}
      {compactError ? (
        <p ref={offered ? undefined : focusResult} tabIndex={-1} role="alert" className="basis-full text-status-failed">
          {describeApiError(compactError).summary}
        </p>
      ) : null}
    </>
  );
}

/** Chat details › Context: always says how full the conversation is. */
export function ChatContextUsagePanel(props: ChatContextUsageProps) {
  return <UsagePanel key={props.sessionId} {...props} />;
}

function UsagePanel(props: ChatContextUsageProps) {
  const context = useContextUsage(props);
  const { usage } = context;
  if (!usage.data && !usage.isError) return null;
  const percent = contextPercent(usage.data?.usage);
  const explanation =
    usage.data?.compaction === "nothing_to_compact"
      ? NOTHING_TEXT
      : usage.data?.compaction === "paused"
        ? "Nothing is deleted. The model gets a summary of the older messages. You still see all of them."
        : "Compacting shortens older messages for the model. You still see all of them.";
  return (
    <section aria-label="Conversation size" className="space-y-2 border-b border-line-subtle pb-3">
      <h3 className="font-medium text-fg">This conversation</h3>
      {usage.data ? (
        <>
          <p className="text-fg-secondary">{describeContextUsage(usage.data.usage)}</p>
          {percent === undefined ? null : (
            <progress aria-label="Conversation size" className={PROGRESS_BAR_CLASS} value={percent} max={100} />
          )}
          <CompactControl context={context} />
          <p className="text-fg-muted">{explanation}</p>
        </>
      ) : (
        <p className="text-fg-muted">The size of this conversation could not be loaded.</p>
      )}
    </section>
  );
}

/** Above the message box. ChatContextFullNotice loads it once the conversation is getting full. */
export function ChatContextNotice({ percent, ...props }: ChatContextUsageProps & { percent: number }) {
  const context = useContextUsage(props);
  return (
    <div className="border-t border-line-subtle bg-raised px-3 py-2 max-sm:px-2">
      <section
        role="group"
        aria-label="Conversation size"
        className="mx-auto flex min-h-7 max-w-3xl flex-wrap items-center justify-between gap-2 text-sm"
      >
        <CompactControl context={context} lead={`This conversation is about ${percent}% full.`} />
        {context.usage.data?.compaction === "nothing_to_compact" ? (
          <p className="text-fg-muted">{NOTHING_TEXT}</p>
        ) : null}
      </section>
    </div>
  );
}
