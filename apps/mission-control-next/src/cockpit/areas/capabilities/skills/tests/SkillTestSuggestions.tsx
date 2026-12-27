import type { SkillTestDraft, SkillTestSuggestionsResponse } from "@goatcitadel/contracts";
import { Button } from "../../../../ui/Button";
import { shortened } from "./skill-test-words";
import { SkillTestForm } from "./SkillTestForm";
import { SkillTestProblem } from "./SkillTestProblem";
import { ModelCallLine } from "./SkillTestResult";
import { SkillTestText } from "./SkillTestRow";
import { useAttempt } from "./use-attempt";

export interface SuggestedTests extends SkillTestSuggestionsResponse {
  /** Requests of the suggestions whose form is open. */
  editing: readonly string[];
}

/** Tests that a model suggested. Each is saved only when the person adds it. */
export function SkillTestSuggestions({
  suggested,
  place,
  draftKey,
  onAdd,
  onChange,
}: {
  suggested: SuggestedTests;
  /** Whose suggestions these are. */
  place: string;
  draftKey: (request: string) => string;
  onAdd: (test: SkillTestDraft) => Promise<unknown>;
  onChange: (change: (now: SuggestedTests) => SuggestedTests) => void;
}) {
  const drop = (request: string) =>
    onChange((now) => ({ ...now, suggestions: now.suggestions.filter((other) => other.request !== request) }));
  const edit = (request: string, open: boolean) =>
    onChange((now) => ({
      ...now,
      editing: [...now.editing.filter((other) => other !== request), ...(open ? [request] : [])],
    }));
  return (
    <div className="space-y-1">
      <h4 className="text-sm font-semibold text-fg">Suggested tests</h4>
      <p className="text-sm text-fg-secondary">Nothing is saved until you add one.</p>
      {suggested.modelNote ? <p className="text-sm text-fg-secondary">{suggested.modelNote}</p> : null}
      <p className="text-xs text-fg-muted wrap-anywhere">
        <ModelCallLine {...suggested} />
      </p>
      <ul className="divide-y divide-line-subtle">
        {suggested.suggestions.map((test) => (
          <li key={test.request} className="py-4">
            {suggested.editing.includes(test.request) ? (
              <SkillTestForm
                draftKey={draftKey(test.request)}
                saved={test}
                saveLabel="Add"
                onSave={async (changed) => {
                  await onAdd(changed);
                  drop(test.request);
                }}
                onClose={() => edit(test.request, false)}
              />
            ) : (
              <Suggestion
                place={`${place}:suggestion:${test.request}`}
                test={test}
                onAdd={async () => {
                  await onAdd(test);
                  drop(test.request);
                }}
                onEdit={() => edit(test.request, true)}
                onDismiss={() => drop(test.request)}
              />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Suggestion({
  place,
  test,
  onAdd,
  onEdit,
  onDismiss,
}: {
  place: string;
  test: SkillTestDraft;
  onAdd: () => Promise<unknown>;
  onEdit: () => void;
  onDismiss: () => void;
}) {
  const { busy, problem, attempt } = useAttempt(place);
  const adding = Boolean(busy);
  const name = <span className="sr-only">: {shortened(test.request)}</span>;
  return (
    <div className="space-y-3">
      <SkillTestText test={test} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" loading={adding} onClick={() => void attempt("add", onAdd)}>
          Add{name}
        </Button>
        <Button size="sm" variant="ghost" className="min-w-11" disabled={adding} onClick={onEdit}>
          Edit{name}
        </Button>
        <Button size="sm" variant="ghost" disabled={adding} onClick={onDismiss}>
          Dismiss{name}
        </Button>
      </div>
      <SkillTestProblem words={problem?.words} />
    </div>
  );
}
