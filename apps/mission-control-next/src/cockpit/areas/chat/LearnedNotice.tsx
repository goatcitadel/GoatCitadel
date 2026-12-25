import { useId, useRef, type ReactNode } from "react";
import { Button } from "../../ui/Button";

export interface LearnedNoticeAction {
  label: string;
  busyLabel: string;
  /** This is the one under way. */
  active: boolean;
  /** Rejects when the change could not be confirmed. */
  run: () => Promise<unknown>;
}

/** One thing a turn taught, with its actions in place. A change made here moves focus to the new title. */
export function LearnedNotice({
  label,
  name,
  title,
  reason,
  actions,
  pending,
  failed,
  isCurrent,
  children,
}: {
  label: string;
  /** What the actions apply to, for their accessible names. */
  name: string;
  title: string;
  reason?: ReactNode;
  actions: LearnedNoticeAction[];
  pending: boolean;
  failed: boolean;
  isCurrent: () => boolean;
  children?: ReactNode;
}) {
  const errorId = useId();
  const titleRef = useRef<HTMLParagraphElement>(null);
  const busy = useRef(false);

  async function run(action: LearnedNoticeAction) {
    if (busy.current || !isCurrent()) return;
    busy.current = true;
    try {
      await action.run();
      if (isCurrent()) titleRef.current?.focus({ preventScroll: true });
    } catch {
      // Already shown below the notice; the buttons stay for another try.
    } finally {
      busy.current = false;
    }
  }

  return (
    <section aria-label={label} className="mt-3 border-t border-line-subtle pt-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Not a live region: it is in every old turn too, and a change made here moves focus to it. */}
        <p
          ref={titleRef}
          tabIndex={-1}
          className="min-w-0 rounded-sm font-medium text-fg wrap-anywhere focus-visible:outline-2"
        >
          {title}
        </p>
        {actions.length ? (
          <div className="flex flex-wrap gap-2">
            {actions.map((action) => (
              <Button
                key={action.label}
                type="button"
                size="sm"
                variant="secondary"
                disabled={pending}
                aria-label={`${action.label}: ${name}`}
                aria-describedby={failed ? errorId : undefined}
                onClick={() => void run(action)}
              >
                {pending && action.active ? action.busyLabel : action.label}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {reason ? <p className="mt-1 text-fg-secondary wrap-anywhere">{reason}</p> : null}
      {failed ? (
        <p id={errorId} role="alert" className="mt-1 text-status-failed">
          Could not confirm the change. Try again.
        </p>
      ) : null}
      {children}
    </section>
  );
}
