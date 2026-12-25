import { useEffect, useRef, type RefObject } from "react";
import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { CircleCheck, CirclePause } from "lucide-react";
import type {
  ChatGoalRunAction,
  ChatGoalRunRecord,
  ChatGoalRunResponse,
  ChatGoalRunStartInput,
} from "@goatcitadel/contracts";
import { changeChatGoalRun, startChatGoalRun } from "@goatcitadel/mission-control-shared/api/chat-goal-runs";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/client";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { emitRefresh } from "@goatcitadel/mission-control-shared/state/refresh-bus";
import type { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { Button } from "../../ui/Button";
import { ChatGoalForm } from "./ChatGoalForm";
import { goalPausedDetail, goalProgress, goalTitle, goalTotal } from "./chat-goal-text";
import { CHAT_GOAL_SIGNAL, closeChatGoalForm, setRunningChatGoal } from "./chat-goal-ui";

/** A step is named just before it is sent, so the first reload can be too early. */
const STEP_RELOADS = 3;

/** The Gateway starts each step itself, so the chat is told to show it while it works, not only once it is finished. */
function useShowRunningStep(input: {
  sessionId: string;
  stepTurnId: string | undefined;
  latestTurnId: string | undefined;
  readAt: number;
}) {
  const { sessionId, stepTurnId, latestTurnId, readAt } = input;
  const reloads = useRef({ turnId: "", count: 0 });
  useEffect(() => {
    if (!stepTurnId || stepTurnId === latestTurnId) return;
    const count = reloads.current.turnId === stepTurnId ? reloads.current.count : 0;
    if (count >= STEP_RELOADS) return;
    reloads.current = { turnId: stepTurnId, count: count + 1 };
    emitRefresh("chat", {
      reason: "goal step",
      eventType: "chat_thread_updated",
      source: CHAT_GOAL_SIGNAL,
      sessionId,
    });
  }, [stepTurnId, latestTurnId, readAt, sessionId]);
}

export function ChatGoalCard({
  sessionId,
  latestTurnId,
  readOnly,
  access,
  queryKey,
  query,
  requested,
}: {
  sessionId: string;
  latestTurnId: string | undefined;
  readOnly: boolean;
  access: ReturnType<typeof useProjectAccess>;
  queryKey: string[];
  query: UseQueryResult<ChatGoalRunResponse>;
  /** The + menu asked for the form in this chat. */
  requested: boolean;
}) {
  const client = useQueryClient();
  const run = query.data?.goalRun ?? null;
  const active = run?.status === "running" || run?.status === "paused";
  const formOpen = requested && !active;
  const title = useRef<HTMLParagraphElement>(null);

  const save = useMutation({
    mutationFn: (send: () => Promise<ChatGoalRunResponse>) => send(),
    onSuccess: async (response) => {
      // A read that started before the change must not put the old state back.
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, response);
    },
    onError: () => void client.invalidateQueries({ queryKey }),
  });
  const running = run?.status === "running";
  const stepTurnId = running ? run.lastTurnId : undefined;
  useShowRunningStep({ sessionId, stepTurnId, latestTurnId, readAt: query.dataUpdatedAt });
  useEffect(() => {
    if (!running) return;
    setRunningChatGoal(sessionId);
    return () => setRunningChatGoal(undefined);
  }, [running, sessionId]);
  // The + menu was asked for a form while a goal is still open: that goal is the answer.
  useEffect(() => {
    if (!requested || !active) return;
    closeChatGoalForm();
    title.current?.focus();
  }, [requested, active]);

  const start = async (input: ChatGoalRunStartInput) => {
    if (save.isPending || !access.current()) return;
    await save.mutateAsync(() => startChatGoalRun(sessionId, input)).catch(() => undefined);
  };
  const act = async (action: ChatGoalRunAction) => {
    if (!run || save.isPending || !access.current()) return;
    const changed = await save.mutateAsync(() => changeChatGoalRun(sessionId, run.goalId, action)).catch(() => null);
    if (!changed) return;
    if (action === "end") focusComposer();
    else title.current?.focus({ preventScroll: true });
  };
  const error = save.isError ? goalErrorText(save.error) : undefined;
  // Only said while nothing was read yet: once there is an answer, the form and the goal stay through every re-read.
  const firstRead = query.data ? undefined : query.isFetching ? ("loading" as const) : ("failed" as const);
  // A finished goal stays until the chat moves on.
  const shown = run && (active || (run.status === "done" && run.lastTurnId === latestTurnId)) ? run : null;

  return (
    <div className="px-3 pb-2">
      <div className="mx-auto max-w-3xl">
        <p role="status" className="sr-only">
          {shown ? (shown.status === "running" ? "Goal started" : goalTitle(shown)) : ""}
        </p>
        {shown ? (
          <GoalStatus run={shown} title={title} pending={save.isPending} readOnly={readOnly} onAct={act} />
        ) : null}
        {formOpen && !readOnly ? (
          query.data ? (
            <ChatGoalForm
              checksAvailable={query.data.checksAvailable}
              pending={save.isPending}
              scope={access.identity}
              onStart={(input) => void start(input)}
              onCancel={() => {
                save.reset();
                closeChatGoalForm();
                focusComposer();
              }}
            />
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
              <p aria-busy={firstRead === "loading" || undefined}>
                {firstRead === "loading" ? "Loading goal…" : "Goals could not be loaded."}
              </p>
              {firstRead === "failed" ? (
                <Button size="sm" onClick={() => void query.refetch()}>
                  Try again
                </Button>
              ) : null}
            </div>
          )
        ) : null}
        {error && (shown || formOpen) ? (
          <p role="alert" className="mt-1 text-sm text-status-failed wrap-anywhere">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function GoalStatus({
  run,
  title,
  pending,
  readOnly,
  onAct,
}: {
  run: ChatGoalRunRecord;
  title: RefObject<HTMLParagraphElement | null>;
  pending: boolean;
  readOnly: boolean;
  onAct: (action: ChatGoalRunAction) => Promise<void>;
}) {
  const running = run.status === "running";
  const done = run.status === "done";
  const detail = running ? goalProgress(run) : run.status === "paused" ? goalPausedDetail(run) : undefined;
  const action = (label: string, next: ChatGoalRunAction, variant: "primary" | "secondary" = "secondary") => (
    <Button size="sm" variant={variant} disabled={pending} onClick={() => void onAct(next)}>
      {label}
    </Button>
  );
  const Icon = done ? CircleCheck : CirclePause;
  return (
    <section aria-label="Goal" className="min-w-0 space-y-1 border-y border-line py-2 text-sm text-fg-secondary">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <p
          ref={title}
          tabIndex={-1}
          title={run.goal}
          className="line-clamp-2 min-w-0 flex-1 basis-48 rounded-sm text-fg wrap-anywhere focus-visible:outline-2"
        >
          {running ? (
            <>
              <span className="font-medium">Goal:</span> {run.goal}
            </>
          ) : (
            <span className="font-medium">
              <Icon
                aria-hidden="true"
                className={`mr-1.5 inline size-4 align-text-bottom ${
                  !done ? "text-status-waiting" : run.reason === "check_passed" ? "text-status-done" : "text-fg-muted"
                }`}
              />
              {goalTitle(run)}
            </span>
          )}
        </p>
        {done || readOnly ? null : (
          <div className="flex shrink-0 gap-2">
            {running ? action("Pause", "pause") : action("Keep going", "keep_going", "primary")}
            {action("End goal", "end")}
          </div>
        )}
      </div>
      {run.status === "paused" ? <p className="line-clamp-2 wrap-anywhere">{run.goal}</p> : null}
      {detail ? <p className="whitespace-pre-line wrap-anywhere">{detail}</p> : null}
      {done && run.reason !== "check_passed" ? (
        <p>GoatCitadel says it’s done. There was no command to confirm it.</p>
      ) : null}
      {done ? (
        <p className="wrap-anywhere">
          {run.checkCommand ? <code className="font-mono">{run.checkCommand}</code> : null}
          {run.checkCommand ? " · " : null}
          {goalTotal(run)}
        </p>
      ) : null}
      {run.lastCheck && !run.lastCheck.passed ? (
        <details>
          <summary className="w-fit cursor-pointer">Last check</summary>
          <pre
            tabIndex={0}
            aria-label="Last check output"
            className="mt-1 max-h-48 overflow-auto rounded-md border border-status-failed/60 bg-sunken p-2 font-mono text-xs whitespace-pre-wrap text-fg wrap-anywhere"
          >
            {`${run.checkCommand ?? ""}\n${run.lastCheck.output || "It printed nothing."}`}
          </pre>
        </details>
      ) : null}
    </section>
  );
}

function focusComposer() {
  document.getElementById("cockpit-chat-draft")?.focus();
}

/** These refusals say what to do, so they are shown instead of the shared "changed somewhere else" text. */
function goalErrorText(error: unknown): string {
  const body = isApiRequestError(error) && error.status === 409 ? error.body : undefined;
  const reason = body && typeof body === "object" && "error" in body ? body.error : undefined;
  return describeApiError(typeof reason === "string" ? new Error(reason) : error).summary;
}
