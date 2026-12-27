import { useEffect } from "react";
import type { SkillTestTarget } from "@goatcitadel/contracts";
import { suggestSkillTests } from "@goatcitadel/mission-control-shared/api/capability-skill-tests";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import type { ChosenModel } from "./SkillTestModelField";
import type { SuggestedTests } from "./SkillTestSuggestions";
import { useKeptState } from "./use-kept-state";

interface Kept {
  /** Ends the going request, and with it the model's work. */
  asked?: AbortController;
  suggested?: SuggestedTests;
  problem?: string;
}

const NOTHING_KEPT: Kept = {};

/** Tests that a model suggests after reading the skill. They wait here, also while the panel is closed. */
export function useTestSuggestions({
  target,
  place,
  chosen,
  onNews,
}: {
  target: SkillTestTarget;
  /** Whose suggestions these are. */
  place: string;
  chosen: ChosenModel | undefined;
  onNews: (words: string) => void;
}) {
  const [{ asked, suggested, problem }, keep] = useKeptState(`skill-test-suggestions:${place}`, NOTHING_KEPT);
  // A reason is for the person who is here now. When the panel is opened again it may be long fixed.
  useEffect(() => {
    if (!problem) return undefined;
    return () => keep((now) => (now.problem === problem ? { problem: undefined } : {}));
  }, [keep, problem]);
  const ask = async () => {
    const asking = new AbortController();
    keep(() => ({ asked: asking, problem: undefined }));
    onNews("");
    try {
      const answer = await suggestSkillTests({ ...target, ...chosen }, { signal: asking.signal });
      keep(({ suggested: before }) => ({ suggested: withOpenForms(answer, before) }));
      onNews(`${plural(answer.suggestions.length, "test")} suggested.`);
    } catch (error) {
      if (!asking.signal.aborted) keep(() => ({ problem: describeApiError(error).summary }));
    } finally {
      keep(() => ({ asked: undefined }));
    }
  };
  return {
    asking: Boolean(asked),
    problem,
    suggested: suggested?.suggestions.length ? suggested : undefined,
    ask,
    cancel: () => asked?.abort(),
    change: (next: (now: SuggestedTests) => SuggestedTests) =>
      keep(({ suggested: now }) => ({ suggested: now && next(now) })),
  };
}

/** New suggestions take the place of the old ones, except where the person is rewriting one. */
function withOpenForms(answer: Omit<SuggestedTests, "editing">, before: SuggestedTests | undefined): SuggestedTests {
  const editing = before?.editing ?? [];
  const open = before?.suggestions.filter(({ request }) => editing.includes(request)) ?? [];
  const fresh = answer.suggestions.filter(
    ({ request }, at, all) => !editing.includes(request) && all.findIndex((other) => other.request === request) === at,
  );
  return { ...answer, suggestions: [...open, ...fresh], editing };
}
