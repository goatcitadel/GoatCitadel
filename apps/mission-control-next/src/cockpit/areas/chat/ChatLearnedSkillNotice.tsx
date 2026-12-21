import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatLearnedSkill } from "@goatcitadel/contracts";
import { changeChatLearnedSkill, fetchChatLearnedSkills } from "@goatcitadel/mission-control-shared/api/chat-learning";
import { subscribeRefresh, type RefreshSignal } from "@goatcitadel/mission-control-shared/state/refresh-bus";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { Button } from "../../ui/Button";

const Instructions = lazy(async () => ({
  default: (await import("@goatcitadel/mission-control-shared/components/chat/AssistantMessageRenderer"))
    .AssistantMessageBody,
}));

type ChatScope = { workspaceId: string; sessionId: string };

const QUERY_ROOT = ["chat", "learned-skills"] as const;
const STALE_MS = 30_000;
/** Every turn on screen hears the same signal; the first one refreshes for all of them. */
const handledSignals = new WeakSet<RefreshSignal>();

const TITLES: Record<ChatLearnedSkill["state"], (name: string) => string> = {
  switched_on_automatically: (name) => `Learned: ${name}, switched on`,
  switched_on: (name) => `Learned: ${name}, switched on`,
  off: (name) => `Learned: ${name}, off`,
  archived: (name) => `Learned: ${name}, archived`,
  undone: (name) => `Undone. ${name} is off.`,
};
const ACTIONS: Partial<Record<ChatLearnedSkill["state"], "undo" | "switch-on">> = {
  switched_on_automatically: "undo",
  switched_on: "undo",
  off: "switch-on",
  archived: "switch-on",
};

/** The skills this turn taught. One read serves every turn of the chat. */
export function ChatLearnedSkillNotices({
  turnId,
  readOnly,
  ...chat
}: ChatScope & { turnId: string; readOnly?: boolean }) {
  const client = useQueryClient();
  const access = useProjectAccess(JSON.stringify([chat.workspaceId, chat.sessionId]));
  const queryKey = [...QUERY_ROOT, access.identity];
  const query = useQuery({
    queryKey,
    queryFn: () => fetchChatLearnedSkills(chat.sessionId, chat.workspaceId),
    staleTime: STALE_MS,
    // Turns mount and unmount while scrolling; a failed read waits for the next refresh instead of repeating.
    retry: false,
    retryOnMount: false,
  });
  useEffect(
    () =>
      subscribeRefresh("skills", (signal) => {
        if (handledSignals.has(signal)) return;
        handledSignals.add(signal);
        void client.invalidateQueries({ queryKey: QUERY_ROOT });
      }),
    [client],
  );
  const skills = query.data?.items.filter((skill) => skill.turnId === turnId);
  if (!skills?.length) return null;
  return skills.map((skill) => (
    <LearnedSkillNotice
      key={skill.versionId}
      skill={skill}
      chat={chat}
      readOnly={readOnly}
      isCurrent={access.current}
      onChanged={() => client.invalidateQueries({ queryKey })}
    />
  ));
}

function LearnedSkillNotice({
  skill,
  chat,
  readOnly,
  isCurrent,
  onChanged,
}: {
  skill: ChatLearnedSkill;
  chat: ChatScope;
  readOnly?: boolean;
  isCurrent: () => boolean;
  onChanged: () => Promise<void>;
}) {
  const errorId = useId();
  const titleRef = useRef<HTMLParagraphElement>(null);
  const busy = useRef(false);
  const [open, setOpen] = useState(false);
  const change = useMutation({
    mutationFn: ({ action }: { action: "undo" | "switch-on"; from: ChatLearnedSkill["state"] }) =>
      changeChatLearnedSkill(chat, skill, action),
    // The button stays busy until the new state is on screen.
    onSettled: onChanged,
  });
  const action = readOnly || skill.canSwitchOn === false ? undefined : ACTIONS[skill.state];
  // Once the state has moved on, the approval has been given.
  const waiting =
    change.data?.status === "waiting" && change.variables?.from === skill.state ? change.data.approvalId : undefined;

  async function run(next: "undo" | "switch-on") {
    if (busy.current || !isCurrent()) return;
    busy.current = true;
    try {
      await change.mutateAsync({ action: next, from: skill.state });
      if (isCurrent()) titleRef.current?.focus({ preventScroll: true });
    } catch {
      // Already shown below the notice; the button stays for another try.
    } finally {
      busy.current = false;
    }
  }

  return (
    <section aria-label={`Learned skill: ${skill.name}`} className="mt-3 border-t border-line-subtle pt-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Not a live region: it is in every old turn too, and a change made here moves focus to it. */}
        <p
          ref={titleRef}
          tabIndex={-1}
          className="min-w-0 rounded-sm font-medium text-fg wrap-anywhere focus-visible:outline-2"
        >
          {TITLES[skill.state](skill.name)}
        </p>
        {action ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={change.isPending}
            aria-label={`${action === "undo" ? "Undo" : "Switch on"}: ${skill.name}`}
            aria-describedby={change.isError ? errorId : undefined}
            onClick={() => void run(action)}
          >
            {action === "undo"
              ? change.isPending
                ? "Undoing…"
                : "Undo"
              : change.isPending
                ? "Switching on…"
                : "Switch on"}
          </Button>
        ) : null}
      </div>
      {skill.state === "undone" || skill.reason ? (
        <p className="mt-1 text-fg-secondary">{skill.state === "undone" ? "Chat won’t use it." : skill.reason}</p>
      ) : null}
      {change.isError ? (
        <p id={errorId} role="alert" className="mt-1 text-status-failed">
          Could not confirm the change. Try again.
        </p>
      ) : null}
      {waiting ? (
        <p className="mt-1 text-fg-secondary">
          This change needs a separate approval.{" "}
          <a
            className="underline"
            href={`/inbox?${new URLSearchParams({ item: `approval:${waiting}`, workspaceId: chat.workspaceId })}`}
          >
            Review it
          </a>
        </p>
      ) : null}
      <details className="mt-2" onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer text-fg-secondary">What it learned</summary>
        {open ? (
          <div className="mt-2 min-w-0 [&_:is(h1,h2,h3)]:mt-3! [&_:is(h1,h2,h3)]:mb-1! [&_:is(h1,h2,h3)]:text-sm! [&_h1]:hidden!">
            <Suspense fallback={<p aria-busy="true">Loading…</p>}>
              <Instructions role="assistant" content={skill.instructions} />
            </Suspense>
          </div>
        ) : null}
      </details>
    </section>
  );
}
