import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatLearnedFact, ChatLearnedFactAction } from "@goatcitadel/contracts";
import { changeChatLearnedFact, fetchChatLearnedFacts } from "@goatcitadel/mission-control-shared/api/chat-learning";
import { subscribeRefresh, type RefreshSignal } from "@goatcitadel/mission-control-shared/state/refresh-bus";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { LearnedNotice } from "./LearnedNotice";

type ChatScope = { workspaceId: string; sessionId: string };

const QUERY_ROOT = ["chat", "learned-facts"] as const;
const STALE_MS = 30_000;
/** Every turn on screen hears the same signal; the first one refreshes for all of them. */
const handledSignals = new WeakSet<RefreshSignal>();

const TITLES: Record<ChatLearnedFact["state"], string> = {
  saved: "Saved to memory:",
  asks: "Save to memory?",
  undone: "Removed from memory:",
  declined: "Not saved to memory:",
};
const ACTIONS: Record<ChatLearnedFactAction, { label: string; busyLabel: string }> = {
  undo: { label: "Undo", busyLabel: "Undoing…" },
  save: { label: "Save", busyLabel: "Saving…" },
  dismiss: { label: "Don’t save", busyLabel: "Dismissing…" },
};

function actionsFor(fact: ChatLearnedFact): ChatLearnedFactAction[] {
  if (fact.state === "saved") return ["undo"];
  if (fact.state !== "asks") return [];
  return fact.canSave === false ? ["dismiss"] : ["save", "dismiss"];
}

/** The facts this message taught. One read serves every turn of the chat. */
export function ChatLearnedFactNotices({
  messageId,
  readOnly,
  ...chat
}: ChatScope & { messageId: string; readOnly?: boolean }) {
  const client = useQueryClient();
  const access = useProjectAccess(JSON.stringify([chat.workspaceId, chat.sessionId]));
  const queryKey = [...QUERY_ROOT, access.identity];
  const query = useQuery({
    queryKey,
    queryFn: () => fetchChatLearnedFacts(chat.sessionId, chat.workspaceId),
    staleTime: STALE_MS,
    // Turns mount and unmount while scrolling; a failed read waits for the next refresh instead of repeating.
    retry: false,
    retryOnMount: false,
  });
  useEffect(
    () =>
      subscribeRefresh("memory", (signal) => {
        if (handledSignals.has(signal)) return;
        handledSignals.add(signal);
        void client.invalidateQueries({ queryKey: QUERY_ROOT });
      }),
    [client],
  );
  const facts = query.data?.items.filter((fact) => fact.messageId === messageId);
  if (!facts?.length) return null;
  return facts.map((fact) => (
    <LearnedFactNotice
      key={fact.candidateId}
      fact={fact}
      chat={chat}
      readOnly={readOnly}
      isCurrent={access.current}
      onChanged={() => client.invalidateQueries({ queryKey })}
    />
  ));
}

function LearnedFactNotice({
  fact,
  chat,
  readOnly,
  isCurrent,
  onChanged,
}: {
  fact: ChatLearnedFact;
  chat: ChatScope;
  readOnly?: boolean;
  isCurrent: () => boolean;
  onChanged: () => Promise<void>;
}) {
  const change = useMutation({
    mutationFn: (action: ChatLearnedFactAction) => changeChatLearnedFact(chat, fact, action),
    // The button stays busy until the new state is on screen.
    onSettled: onChanged,
  });
  return (
    <LearnedNotice
      label={`Memory: ${fact.text}`}
      name={fact.text}
      title={`${TITLES[fact.state]} ${fact.text}`}
      reason={
        fact.state === "saved" ? (
          <>
            {fact.reason}{" "}
            <a className="underline" href={`/library/memory?${new URLSearchParams({ workspaceId: chat.workspaceId })}`}>
              See it in Library
            </a>
          </>
        ) : (
          fact.reason
        )
      }
      actions={(readOnly ? [] : actionsFor(fact)).map((action) => ({
        ...ACTIONS[action],
        active: change.variables === action,
        run: () => change.mutateAsync(action),
      }))}
      pending={change.isPending}
      failed={change.isError}
      isCurrent={isCurrent}
    />
  );
}
