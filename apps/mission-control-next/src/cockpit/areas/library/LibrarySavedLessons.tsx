import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CircleCheck } from "lucide-react";
import type { MemoryLearningRecord } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { forgetMemoryLearning, rewordMemoryLearning } from "@goatcitadel/mission-control-shared/api/memory";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { Section } from "../../ui/Section";
import { restoreFocus } from "../../ui/focus-return";
import { cockpitInputClass } from "../../ui/input-class";

type Action = "edit" | "forget";
const CHANGED: Readonly<Record<Action, string>> = {
  edit: "This lesson changed somewhere else, so your change wasn’t saved. Choose Cancel to see the current lessons.",
  forget: "This lesson changed somewhere else, so it wasn’t forgotten. Choose Keep it to see the current lessons.",
};

/** The row being changed, with the lesson as it read when it was opened: that version is the one sent. */
interface OpenRow {
  lesson: MemoryLearningRecord;
  action: Action;
  /** The words typed so far. */
  text: string;
  error?: string;
}

/** The workspace's saved lessons, each of which can be reworded or forgotten in its row. */
export function LibrarySavedLessons({
  workspaceId,
  lessons,
  reading,
  problem,
}: {
  workspaceId: string;
  lessons: readonly MemoryLearningRecord[];
  reading: boolean;
  /** Why the lessons could not be read, if they could not. */
  problem?: ReactNode;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState<OpenRow>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const status = useRef<HTMLParagraphElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const returnTo = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (notice) status.current?.focus();
  }, [notice]);
  // The row's buttons exist again only once it has closed.
  useEffect(() => {
    if (open || !returnTo.current) return;
    // A lesson that changed elsewhere has no button to return to, so focus stays with the list, or goes to the page's
    // heading when that was the last lesson.
    const target = document.getElementById(returnTo.current) ?? list.current;
    if (target) target.focus();
    else restoreFocus(null, null);
    returnTo.current = undefined;
  }, [open]);

  const start = (lesson: MemoryLearningRecord, action: Action) => {
    setNotice(undefined);
    setOpen({ lesson, action, text: lesson.insight });
  };
  const close = ({ lesson, action }: OpenRow) => {
    returnTo.current = openerId(lesson, action);
    setOpen(undefined);
  };
  async function send(row: OpenRow, request: () => Promise<unknown>, done: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setOpen({ ...row, error: undefined });
    try {
      await request();
      setOpen(undefined);
      setNotice(done);
    } catch (cause) {
      const { category, summary } = describeApiError(cause);
      setOpen({ ...row, error: category === "conflict" ? CHANGED[row.action] : summary });
    } finally {
      lock.current = false;
      setBusy(false);
      // A lost answer may still have been carried out, so the lists are read again either way.
      for (const queryKey of [
        ["library", "memory", workspaceId],
        ["library", "memory-proposals", workspaceId],
        ["memory"],
      ])
        void client.invalidateQueries({ queryKey });
    }
  }

  // Opening another row would throw away words that aren't saved yet.
  const unsaved = open?.action === "edit" && open.text.trim() !== open.lesson.insight.trim();
  // A row being changed stays on screen, with what was typed, even if its lesson has gone from the list.
  const rows =
    open && !lessons.some((lesson) => lesson.learningId === open.lesson.learningId)
      ? [open.lesson, ...lessons]
      : lessons;
  if (!rows.length && !reading && !problem && !notice) return null;
  return (
    <Section title="Saved workspace lessons" description="Recent trusted lessons in this workspace.">
      {notice ? (
        <p ref={status} tabIndex={-1} className="text-sm text-fg-secondary focus:outline-none">
          <CircleCheck aria-hidden="true" className="mr-1 inline size-4 text-status-done" />
          {notice}
        </p>
      ) : null}
      {reading && !rows.length ? <p aria-busy="true">Reading saved lessons…</p> : null}
      {problem}
      {rows.length ? (
        <ul ref={list} tabIndex={-1} className="min-w-0 divide-y divide-line-subtle focus:outline-none">
          {rows.map((lesson) => (
            <li key={lesson.learningId} className="min-w-0 py-3">
              {open?.lesson.learningId !== lesson.learningId ? (
                <div className="flex min-w-0 flex-wrap items-start justify-end gap-2">
                  <p className="min-w-0 flex-1 basis-60 pt-0.5 whitespace-pre-wrap wrap-anywhere">{lesson.insight}</p>
                  <div className="flex shrink-0 gap-2">
                    {(["edit", "forget"] as const).map((action) => (
                      <Button
                        key={action}
                        id={openerId(lesson, action)}
                        size="sm"
                        disabled={busy || unsaved}
                        aria-label={`${action === "edit" ? "Edit" : "Forget"}: ${lesson.insight}`}
                        onClick={() => start(lesson, action)}
                      >
                        {action === "edit" ? "Edit" : "Forget"}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : open.action === "edit" ? (
                <EditLesson
                  text={open.text}
                  changed={unsaved}
                  error={open.error}
                  busy={busy}
                  onType={(text) => setOpen({ ...open, text })}
                  onSave={() =>
                    void send(open, () => rewordMemoryLearning(open.lesson, open.text.trim()), "Lesson changed.")
                  }
                  onCancel={() => close(open)}
                />
              ) : (
                <ForgetLesson
                  lesson={open.lesson}
                  error={open.error}
                  busy={busy}
                  onForget={() => void send(open, () => forgetMemoryLearning(open.lesson), "Lesson forgotten.")}
                  onKeep={() => close(open)}
                />
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </Section>
  );
}

const openerId = (lesson: MemoryLearningRecord, action: Action) =>
  `lesson-${action}-${lesson.learningId.replace(/[^\w-]/g, "_")}`;

function EditLesson({
  text,
  changed,
  error,
  busy,
  onType,
  onSave,
  onCancel,
}: {
  text: string;
  changed: boolean;
  error?: string;
  busy: boolean;
  onType: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave();
  };
  return (
    <form className="min-w-0 space-y-3" onSubmit={submit}>
      <Field label="Edit lesson" error={error}>
        {(props) => (
          <textarea
            {...props}
            ref={field}
            rows={3}
            className={cockpitInputClass}
            value={text}
            readOnly={busy}
            onChange={(event) => onType(event.target.value)}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          size="sm"
          variant="primary"
          loading={busy}
          loadingLabel="Saving…"
          disabled={!text.trim() || !changed}
        >
          Save change
        </Button>
        <Button size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function ForgetLesson({
  lesson,
  error,
  busy,
  onForget,
  onKeep,
}: {
  lesson: MemoryLearningRecord;
  error?: string;
  busy: boolean;
  onForget: () => void;
  onKeep: () => void;
}) {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => keep.current?.focus(), []);
  return (
    <div className="min-w-0 space-y-3">
      <p className="whitespace-pre-wrap wrap-anywhere">{lesson.insight}</p>
      <p className="text-sm text-fg-secondary">
        Forget this lesson? Chats in this workspace stop using it. You can&apos;t undo this here.
      </p>
      {error ? (
        <p role="alert" className="text-sm text-status-failed">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="danger" loading={busy} loadingLabel="Forgetting…" onClick={onForget}>
          Forget lesson
        </Button>
        <Button ref={keep} size="sm" disabled={busy} onClick={onKeep}>
          Keep it
        </Button>
      </div>
    </div>
  );
}
