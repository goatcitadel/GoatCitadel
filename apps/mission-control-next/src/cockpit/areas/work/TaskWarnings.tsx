import { useMutation, useQueryClient } from "@tanstack/react-query";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { resolveTaskDistress } from "@goatcitadel/mission-control-shared/api/tasks";
import type { TaskRecord } from "@goatcitadel/mission-control-shared/api/types";
import { queryKeys } from "../../data/query-keys";
import { Button } from "../../ui/Button";
import { restoreFocusAfterClose } from "../../ui/focus-return";

/** The warning after this button's, or the one before it when this is the last. */
function warningBeside(button: HTMLElement): HTMLElement | null {
  const row = button.parentElement;
  const beside = [row?.nextElementSibling, row?.previousElementSibling].find((item) => item?.querySelector("button"));
  return beside instanceof HTMLElement ? beside : null;
}

/** Open warnings on a task. Dismissing one only marks it handled; it does not retry or change the work itself. */
export function TaskWarnings({ task, workspaceId }: { task: TaskRecord; workspaceId: string }) {
  const client = useQueryClient();
  const dismiss = useMutation({
    mutationFn: (signalId: string) =>
      resolveTaskDistress(task.taskId, signalId, { expectedRevision: task.revision, workspaceId }),
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["tasks", "work-task", workspaceId, task.taskId] }),
        client.invalidateQueries({ queryKey: queryKeys.workTasks(workspaceId) }),
      ]),
  });
  const open = task.distressSignals?.filter((signal) => !signal.resolvedAt) ?? [];
  if (!open.length) return null;
  // An answer can be lost after the dismissal was saved, so a failure counts only while the task still shows the warning.
  const refused = dismiss.isError && open.some((signal) => signal.signalId === dismiss.variables);
  const dismissFrom = async (button: HTMLElement, signalId: string) => {
    const beside = warningBeside(button);
    // The alert below reports a failure. Awaiting here, not in a mutate callback, still runs if this list has gone.
    await dismiss.mutateAsync(signalId).catch(() => undefined);
    restoreFocusAfterClose(button, beside);
  };
  return (
    <section aria-label="Task warnings" className="grid min-w-0 gap-2">
      {open.map((signal) => (
        <div
          key={signal.signalId}
          className="flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-md border border-line p-3"
        >
          <p role="status" className="min-w-0 flex-1 basis-60 wrap-anywhere text-sm text-fg-secondary">
            {signal.title}: {signal.summary}
          </p>
          <Button
            size="sm"
            aria-label={`Dismiss warning: ${signal.title}`}
            loading={dismiss.isPending && dismiss.variables === signal.signalId}
            disabled={dismiss.isPending}
            onClick={({ currentTarget }) => void dismissFrom(currentTarget, signal.signalId)}
          >
            Dismiss warning
          </Button>
        </div>
      ))}
      {refused ? (
        <p role="alert" className="text-sm text-status-failed">
          The warning was not dismissed. {describeApiError(dismiss.error).summary}
        </p>
      ) : null}
    </section>
  );
}
