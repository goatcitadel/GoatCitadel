import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TraceMemoryCandidateRecord, TraceMemoryCandidateResolution } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { fetchTrustedMemoryLearnings } from "@goatcitadel/mission-control-shared/api/memory";
import { replaceableLessons } from "@goatcitadel/mission-control-shared/content/memory-replacement";
import { Button } from "../../ui/Button";

/** The most saved lessons the Gateway lists in one read. */
const LESSON_LIMIT = 500;
const CHOOSE = "Choose a lesson to replace, or save this as a new one.";

/** Under the "memory" topic, so a saved, reworded or forgotten lesson refreshes the choices. */
export const replaceableLessonsKey = (workspaceId: string) => ["memory", "replaceable-lessons", workspaceId];

/** The operator's choice for the version of a suggestion on screen; another version starts without one. */
export function useLessonChoice(candidate: TraceMemoryCandidateRecord | undefined) {
  const eligibility = candidate?.status === "proposed" ? candidate.promotionEligibility : undefined;
  const needed = eligibility?.needsChoice === true;
  const review = JSON.stringify([candidate?.candidateId, candidate?.reviewHash]);
  const [state, setState] = useState<{
    review: string;
    resolution?: TraceMemoryCandidateResolution;
    missing?: boolean;
  }>();
  const current = needed && state?.review === review ? state : undefined;
  const resolution = current?.resolution;
  return {
    needed,
    /** This suggestion can't be saved, whatever is chosen. */
    blocked: eligibility?.allowed === false && !needed,
    resolution,
    error: current?.missing ? CHOOSE : undefined,
    choose: (next: TraceMemoryCandidateResolution | undefined) => setState({ review, resolution: next }),
    /** True when a save can go ahead; otherwise asks for the choice. */
    confirm: () => {
      if (!needed || resolution) return true;
      setState({ review, missing: true });
      return false;
    },
    label: (fallback: string) =>
      resolution ? (resolution.kind === "replace" ? "Replace lesson" : "Save new lesson") : fallback,
  };
}

/** Asks which saved lesson a suggestion replaces, when the Gateway can't tell. */
export function LessonReplacementChoice({
  candidate,
  choice,
  disabled,
}: {
  candidate: TraceMemoryCandidateRecord;
  choice: ReturnType<typeof useLessonChoice>;
  disabled?: boolean;
}) {
  const id = useId();
  const { resolution, choose } = choice;
  const saved = useQuery({
    queryKey: replaceableLessonsKey(candidate.workspaceId),
    queryFn: () => fetchTrustedMemoryLearnings(candidate.workspaceId, LESSON_LIMIT),
    staleTime: 0,
  });
  const lessons = saved.data ? replaceableLessons(candidate, saved.data.items) : undefined;
  const isChosen = (lesson: { learningId: string; sourceHash: string }) =>
    resolution?.kind === "replace" &&
    resolution.learningId === lesson.learningId &&
    resolution.expectedSourceHash === lesson.sourceHash;
  const current = saved.isSuccess && !saved.isFetching ? lessons : undefined;
  const chosenIsGone = Boolean(current && resolution?.kind === "replace" && !current.some(isChosen));
  const onlyNew = current?.length === 0 && resolution?.kind !== "new";
  useEffect(() => {
    if (onlyNew) choose({ kind: "new" });
    else if (chosenIsGone) choose(undefined);
  }, [onlyNew, chosenIsGone, choose]);
  if (lessons?.length === 0 && !saved.isError)
    return <p>No saved lesson can be replaced by this one, so it will be saved as a new lesson.</p>;
  const option = (key: string, label: string, checked: boolean, value: TraceMemoryCandidateResolution) => (
    <label
      key={key}
      className="flex min-w-0 cursor-pointer items-start gap-2 border-t border-line-subtle py-2 text-fg max-sm:min-h-11"
    >
      <input
        type="radio"
        name={id}
        className="mt-0.5 shrink-0"
        checked={checked}
        aria-describedby={choice.error ? `${id}-error` : undefined}
        onChange={() => choose(value)}
      />
      <span className="min-w-0 whitespace-pre-wrap break-words">{label}</span>
    </label>
  );
  return (
    <fieldset disabled={disabled} className="min-w-0 text-sm">
      <legend className="pb-1 font-medium text-fg">Which saved lesson does this replace?</legend>
      {saved.isPending ? <p className="py-2 text-fg-muted">Reading saved lessons…</p> : null}
      {saved.isError ? (
        <div className="space-y-2 py-2">
          <p role="alert" className="text-status-failed">
            Couldn’t read saved lessons. {describeApiError(saved.error).summary}
          </p>
          <Button size="sm" onClick={() => void saved.refetch()}>
            Try again
          </Button>
        </div>
      ) : null}
      {/* The last option stays in view however many lessons are saved. */}
      <div className="max-h-60 overflow-y-auto">
        {lessons?.map((lesson) =>
          option(lesson.learningId, lesson.insight, isChosen(lesson), {
            kind: "replace",
            learningId: lesson.learningId,
            expectedSourceHash: lesson.sourceHash,
          }),
        )}
      </div>
      {option("new", "None. Save it as a new lesson.", resolution?.kind === "new", { kind: "new" })}
      {choice.error ? (
        <p id={`${id}-error`} role="alert" className="text-status-failed">
          {choice.error}
        </p>
      ) : null}
    </fieldset>
  );
}
