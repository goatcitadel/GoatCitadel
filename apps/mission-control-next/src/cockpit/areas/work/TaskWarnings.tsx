import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { resolveTaskDistress } from "@goatcitadel/mission-control-shared/api/tasks";
import type { TaskRecord } from "@goatcitadel/mission-control-shared/api/types";
import { queryKeys } from "../../data/query-keys";
import { Button } from "../../ui/Button";
import { restoreFocusAfterClose } from "../../ui/focus-return";

/** Open warnings on a task. Dismissing one only marks it handled; it does not retry or change the work itself. */
export function TaskWarnings({ task, workspaceId }: { task: TaskRecord; workspaceId: string }) {
  const client = useQueryClient();
  const section = useRef<HTMLElement>(null);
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
  return (
    <section ref={section} aria-label="Task warnings" className="grid min-w-0 gap-2">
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
            onClick={({ currentTarget }) =>
              // The pressed button goes away with its warning, so focus moves to the next one or the page heading.
              dismiss.mutate(signal.signalId, {
                onSettled: () => restoreFocusAfterClose(currentTarget, section.current),
              })
            }
          >
            Dismiss warning
          </Button>
        </div>
      ))}
      {dismiss.isError ? (
        <p role="alert" className="text-sm text-status-failed">
          The warning was not dismissed. {describeApiError(dismiss.error).summary}
        </p>
      ) : null}
    </section>
  );
}
