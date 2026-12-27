import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  AutonomyRevertEntryResult,
  AutonomyRevertPreview,
  AutonomyRevertPreviewEntry,
} from "@goatcitadel/contracts";
import { previewAutomaticChanges, undoAutomaticChanges } from "@goatcitadel/mission-control-shared/api/automatic-work";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { reloadSkills } from "@goatcitadel/mission-control-shared/api/skills-operations";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { queryKeys } from "../../data/query-keys";
import { cn } from "../../lib/cn";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { TimeText } from "../../ui/TimeText";
import { GovernedSettingNoticeLine } from "./GovernedSettingParts";

const HOUR_MS = 3_600_000;
const SPANS = {
  hour: { choice: "Last hour", words: "in the last hour", ms: HOUR_MS },
  day: { choice: "Last 24 hours", words: "in the last 24 hours", ms: 24 * HOUR_MS },
  week: { choice: "Last 7 days", words: "in the last 7 days", ms: 7 * 24 * HOUR_MS },
};
type Span = keyof typeof SPANS;

/** What the operator is looking at: the changes an undo would undo, or what became of each. */
interface Shown {
  headline: string;
  failed?: true;
  preview?: AutonomyRevertPreview;
  results?: AutonomyRevertEntryResult[];
  skillsNotReloaded?: true;
}

function readSkillsAgain(client: QueryClient) {
  for (const queryKey of [["skills"], ["capability"], queryKeys.capabilities()])
    void client.invalidateQueries({ queryKey });
}

/** Lists what GoatCitadel changed by itself since a chosen time, then undoes exactly that list. */
export function AutomaticWorkUndo() {
  const client = useQueryClient();
  const [span, setSpan] = useState<Span>("day");
  const [busy, setBusy] = useState<"looking" | "undoing">();
  const [shown, setShown] = useState<Shown>();
  const headline = useRef<HTMLParagraphElement>(null);
  const showButton = useRef<HTMLButtonElement>(null);
  // Focus on the headline is how a new list or result is read out.
  useEffect(() => headline.current?.focus(), [shown]);

  const { words, ms } = SPANS[span];
  const count = ({ changes }: AutonomyRevertPreview) =>
    changes.length ? `${plural(changes.length, "change")} ${words}` : `Nothing to undo ${words}.`;
  const look = async () => {
    setBusy("looking");
    try {
      const preview = await previewAutomaticChanges(new Date(Date.now() - ms).toISOString());
      setShown({ headline: count(preview), preview });
    } catch (error) {
      const reason = describeApiError(error).summary;
      setShown({ headline: `GoatCitadel couldn't look up the changes. ${reason}`, failed: true });
    }
    setBusy(undefined);
  };
  const undo = async (preview: AutonomyRevertPreview) => {
    setBusy("undoing");
    try {
      const { results, skillsNotReloaded } = await undoAutomaticChanges(preview);
      const undone = results.filter((result) => result.status === "reverted").length;
      const headline = `${undone} of ${plural(results.length, "change")} undone`;
      setShown({ headline, preview, results, skillsNotReloaded });
      readSkillsAgain(client);
    } catch (error) {
      setShown((await lookAgain(preview, error)) ?? unconfirmed(preview, error));
    }
    setBusy(undefined);
  };
  /** The Gateway undoes nothing when the list has changed, so the operator decides on the list as it is now. */
  const lookAgain = async (preview: AutonomyRevertPreview, error: unknown): Promise<Shown | undefined> => {
    if (!isApiRequestError(error) || error.status !== 409) return undefined;
    const current = await previewAutomaticChanges(preview.since).catch(() => undefined);
    return current && { headline: `The list has changed, so nothing was undone. ${count(current)}`, preview: current };
  };

  return (
    <div className="mt-4 max-w-2xl">
      <h4 className="text-sm font-semibold text-fg">Undo recent automatic changes</h4>
      <p className="mt-1 text-sm text-fg-secondary">
        This can undo two kinds of change that GoatCitadel made by itself: a skill file it wrote or rewrote from a
        suggestion you approved, and a skill it switched off as unused or a duplicate. It can't undo saved facts, chats,
        sent messages or files.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <Field label="How far back">
          {(props) => (
            <select
              {...props}
              className={cockpitInputClass}
              value={span}
              disabled={busy !== undefined}
              onChange={(event) => {
                setSpan(event.currentTarget.value as Span);
                setShown(undefined);
              }}
            >
              {Object.entries(SPANS).map(([value, { choice }]) => (
                <option key={value} value={value}>
                  {choice}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Button
          ref={showButton}
          disabled={busy === "undoing"}
          loading={busy === "looking"}
          loadingLabel="Looking…"
          onClick={() => void look()}
        >
          Show changes
        </Button>
      </div>
      {shown ? (
        <p
          ref={headline}
          tabIndex={-1}
          className={cn("mt-3 text-sm font-medium", shown.failed ? "text-status-failed" : "text-fg")}
        >
          {shown.headline}
        </p>
      ) : null}
      {shown?.preview?.changes.length ? (
        shown.results ? (
          <Results changes={shown.preview.changes} results={shown.results} />
        ) : (
          <Changes
            changes={shown.preview.changes}
            busy={busy}
            onUndo={() => void undo(shown.preview!)}
            onCancel={() => {
              // The list leaves the page with the button that was pressed.
              showButton.current?.focus();
              setShown(undefined);
            }}
          />
        )
      ) : null}
      {shown?.skillsNotReloaded ? <LoadSkillsAgain /> : null}
    </div>
  );
}

/** The undo is done, but chats use the skills GoatCitadel has in memory. */
function LoadSkillsAgain() {
  const client = useQueryClient();
  const load = useMutation({ mutationFn: reloadSkills, onSuccess: () => readSkillsAgain(client) });
  const done = useRef<HTMLParagraphElement>(null);
  // The button leaves the page, so focus moves to what came of it.
  useEffect(() => done.current?.focus(), [load.isSuccess]);
  if (load.isSuccess) {
    return (
      <p ref={done} tabIndex={-1} className="mt-3 text-sm text-fg">
        Chats now use the skills as they are after the undo.
      </p>
    );
  }
  return (
    <div className="mt-3 space-y-2 text-sm text-fg-secondary">
      <p>GoatCitadel couldn't load the changed skills again, so chats still use the skills from before the undo.</p>
      {load.isError ? (
        <GovernedSettingNoticeLine notice={{ tone: "failed", message: describeApiError(load.error).summary }} />
      ) : null}
      <Button loading={load.isPending} loadingLabel="Loading…" onClick={() => load.mutate()}>
        Load skills again
      </Button>
    </div>
  );
}

function unconfirmed(preview: AutonomyRevertPreview, error: unknown): Shown {
  const reason = describeApiError(error).summary;
  return {
    headline: `GoatCitadel couldn't confirm the undo. Show the changes again to see what is left. ${reason}`,
    failed: true,
    preview,
  };
}

type Change = AutonomyRevertPreviewEntry;

/** Every kind that can be undone is about one of GoatCitadel's own skills, whose id is its name, or "self:" and its name. */
const skillName = ({ targetKey }: Pick<Change, "targetKey">) => targetKey.slice(targetKey.lastIndexOf(":") + 1);
const deletedSkills = (changes: readonly Change[]) =>
  new Set(changes.filter((change) => change.removesTarget).map(skillName));

function Changes({
  changes,
  busy,
  onUndo,
  onCancel,
}: {
  changes: readonly Change[];
  busy: "looking" | "undoing" | undefined;
  onUndo: () => void;
  onCancel: () => void;
}) {
  const deleted = deletedSkills(changes);
  const label = `Undo ${plural(changes.length, "change")}`;
  return (
    <>
      <ol className="divide-y divide-line-subtle">
        {changes.map((change) => (
          <Row key={change.auditId} change={change}>
            <p>{describeChange(change, deleted.has(skillName(change)))}</p>
          </Row>
        ))}
      </ol>
      <p className="mt-2 text-sm text-fg-secondary">
        This covers every workspace. If you changed one of these skills since, that change is replaced too
        {deleted.size
          ? ". Neither that change nor a deleted skill can be brought back here."
          : ", and it can't be brought back here."}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          variant={deleted.size ? "danger" : "primary"}
          loading={busy === "undoing"}
          loadingLabel="Undoing…"
          disabled={busy === "looking"}
          onClick={onUndo}
        >
          {deleted.size ? `${label} and delete ${plural(deleted.size, "skill")}` : label}
        </Button>
        <Button variant="ghost" disabled={busy !== undefined} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </>
  );
}

function describeChange({ kind, removesTarget }: Change, skillGoes: boolean): string {
  if (removesTarget) return "GoatCitadel wrote this skill. Undoing deletes it.";
  if (kind === "curator_archive") {
    const what = "GoatCitadel switched this skill off as unused or a duplicate.";
    return skillGoes
      ? what
      : `${what} Undoing brings its earlier setting back. If it stays unused, it can be switched off again.`;
  }
  const what = "GoatCitadel rewrote this skill's file.";
  return skillGoes ? what : `${what} Undoing brings the earlier version back.`;
}

// What still needs attention comes first.
const RESULT_ORDER = ["failed", "skipped", "reverted"];

function Results({ changes, results }: { changes: readonly Change[]; results: readonly AutonomyRevertEntryResult[] }) {
  const undone = new Set(results.filter((result) => result.status === "reverted").map((result) => result.auditId));
  const deleted = deletedSkills(changes.filter((change) => undone.has(change.auditId)));
  const ordered = [...results].sort((a, b) => RESULT_ORDER.indexOf(a.status) - RESULT_ORDER.indexOf(b.status));
  return (
    <ol className="divide-y divide-line-subtle">
      {ordered.map((result) => (
        <Row key={result.auditId} change={result}>
          <p>{describeResult(result, deleted.has(skillName(result)))}</p>
          {result.error ? <TechnicalDetails>{result.error}</TechnicalDetails> : null}
        </Row>
      ))}
    </ol>
  );
}

function describeResult({ kind, status }: AutonomyRevertEntryResult, skillGone: boolean): string {
  if (status === "failed") return "Not undone: its earlier state couldn't be put back. You can try again.";
  if (status === "skipped") return "Nothing to undo: it was already undone, or no earlier state was saved.";
  if (skillGone) return "Undone. The skill is deleted.";
  return kind === "curator_archive" ? "Undone. Its earlier setting is back." : "Undone. The earlier version is back.";
}

function Row({
  change,
  children,
}: {
  change: Pick<Change, "targetKey"> & { occurredAt?: string };
  children: ReactNode;
}) {
  return (
    <li className="grid gap-1 py-3 text-sm text-fg-secondary">
      <div className="flex flex-wrap justify-between gap-2">
        <strong className="break-words text-fg">{skillName(change)}</strong>
        {change.occurredAt ? <TimeText value={change.occurredAt} /> : null}
      </div>
      {children}
    </li>
  );
}
