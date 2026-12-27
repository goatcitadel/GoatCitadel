import { useState } from "react";
import type {
  CapabilitySkillItem,
  SkillTest,
  SkillTestDraft,
  SkillTestsResponse,
  SkillTestsSaveRequest,
} from "@goatcitadel/contracts";
import {
  runSkillTests,
  saveSkillTests,
  stopSkillTests,
} from "@goatcitadel/mission-control-shared/api/capability-skill-tests";
import { Button } from "../../../../ui/Button";
import { useFeatureSwitchOn } from "../../../settings/feature-switches";
import { testsStanding, waitingTests } from "./skill-test-words";
import { SkillTestForm } from "./SkillTestForm";
import { SkillTestModelField, type ChosenModel } from "./SkillTestModelField";
import { SkillTestProblem } from "./SkillTestProblem";
import { SkillTestRow } from "./SkillTestRow";
import { runBlock, SkillTestRunBar } from "./SkillTestRunBar";
import { SkillTestSuggestions } from "./SkillTestSuggestions";
import { useAttempt } from "./use-attempt";
import { useKeptState } from "./use-kept-state";
import type { useSkillTests } from "./use-skill-tests";
import { useTestSuggestions } from "./use-test-suggestions";

/** What was pressed, where it isn't one test's own button. */
const ALL = "all";
const STOP = "stop";

interface Kept {
  adding: boolean;
  /** Tests whose form is open, as they were when it was opened. */
  editing: readonly SkillTest[];
  chosen?: ChosenModel;
}

const NOTHING_KEPT: Kept = { adding: false, editing: [] };

export function OpenSkillTests({
  item,
  workspaceId,
  identity,
  tests,
  change,
}: {
  item: CapabilitySkillItem;
  workspaceId: string;
  identity: string;
  tests: SkillTestsResponse;
  change: ReturnType<typeof useSkillTests>["change"];
}) {
  const target = { workspaceId, skillId: item.skillId };
  const place = JSON.stringify([identity, item.skillId]);
  const [kept, keep] = useKeptState(`skill-tests:${place}`, NOTHING_KEPT);
  const [said, setSaid] = useState("");
  const { busy, problem, attempt, clear } = useAttempt(place);
  const suggestions = useTestSuggestions({ target, place, chosen: kept.chosen, onNews: setSaid });
  const block = runBlock(item, useFeatureSwitchOn("chatSkillInstructionsV1Enabled"));
  const waiting = waitingTests(tests);
  const going = tests.run?.status === "running";
  useRunEnd(going, () => {
    const { passed, rest } = testsStanding(tests);
    setSaid([passed, ...rest].filter(Boolean).join(" "));
    // What was refused while it ran, such as a second run, wouldn't be now.
    clear();
  });

  const save = (next: (saved: SkillTest[]) => SkillTestsSaveRequest["tests"]) =>
    change((shown) => saveSkillTests({ ...target, expectedVersion: shown.version, tests: next(shown.tests) }));
  const add = (test: SkillTestDraft) => save((saved) => [...saved, test]);
  const close = (testId: string) =>
    keep((now) => ({ editing: now.editing.filter((other) => other.testId !== testId) }));
  const run = (testId?: string) => {
    setSaid("");
    void attempt(testId ?? ALL, () =>
      change(() => runSkillTests({ ...target, ...kept.chosen, ...(testId ? { testId } : {}) })),
    );
  };
  const stop = () =>
    void attempt(STOP, () =>
      change((shown) => (shown.run ? stopSkillTests({ ...target, runId: shown.run.runId }) : Promise.resolve(shown))),
    );

  const draftKey = (part: string) => `skill-test:${workspaceId}:${item.skillId}:${part}`;
  const isSaved = ({ testId }: SkillTest) => tests.tests.some((other) => other.testId === testId);
  const wordsAt = (at: string) => (problem?.at === at ? problem.words : undefined);
  const row = (test: SkillTest) => {
    const { testId } = test;
    return (
      <SkillTestRow
        key={testId}
        place={`${place}:${testId}`}
        skillName={item.name}
        test={test}
        result={tests.results.find((result) => result.testId === testId)}
        waiting={waiting.includes(testId) || busy === testId}
        run={block ? undefined : { start: () => run(testId), blocked: going || Boolean(busy) }}
        problem={wordsAt(testId)}
        editing={
          kept.editing.some((other) => other.testId === testId)
            ? { gone: !isSaved(test), draftKey: draftKey(testId) }
            : undefined
        }
        onEdit={() => keep((now) => ({ editing: [...now.editing, test] }))}
        onSave={(changed) =>
          save((saved) =>
            saved.some((other) => other.testId === testId)
              ? saved.map((other) => (other.testId === testId ? { ...changed, testId } : other))
              : [...saved, changed],
          )
        }
        onRemove={async () => {
          await save((saved) => saved.filter((other) => other.testId !== testId));
          close(testId);
        }}
        onClose={() => close(testId)}
      />
    );
  };
  const rows = [...tests.tests, ...kept.editing.filter((test) => !isSaved(test))].map(row);
  return (
    <>
      <p role="status" className="sr-only">
        {said}
      </p>
      {rows.length ? <ul className="divide-y divide-line-subtle border-y border-line-subtle">{rows}</ul> : null}
      <div className="space-y-4">
        <div className="flex flex-wrap items-start gap-2">
          <div className={kept.adding ? "basis-full" : undefined}>
            {kept.adding ? (
              <SkillTestForm
                draftKey={draftKey("new")}
                saveLabel="Add"
                onSave={add}
                onClose={() => keep(() => ({ adding: false }))}
              />
            ) : (
              <Button size="sm" onClick={() => keep(() => ({ adding: true }))}>
                Add a test
              </Button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              loading={suggestions.asking}
              loadingLabel="Reading the skill…"
              onClick={() => void suggestions.ask()}
            >
              Suggest tests
            </Button>
            {suggestions.asking ? (
              <Button size="sm" variant="ghost" onClick={suggestions.cancel}>
                Cancel
              </Button>
            ) : null}
          </div>
        </div>
        <SkillTestProblem words={suggestions.problem} />
        {suggestions.suggested ? (
          <SkillTestSuggestions
            suggested={suggestions.suggested}
            place={place}
            draftKey={(request) => draftKey(`suggestion:${request}`)}
            onAdd={add}
            onChange={suggestions.change}
          />
        ) : null}
      </div>
      <div className="space-y-2 border-t border-line-subtle pt-4">
        {tests.tests.length || going ? (
          <SkillTestRunBar
            tests={tests}
            going={going}
            waiting={waiting}
            block={block}
            starting={busy === ALL}
            stopping={busy === STOP}
            blocked={Boolean(busy) && busy !== ALL}
            problem={wordsAt(ALL) ?? wordsAt(STOP)}
            onRun={() => run()}
            onStop={stop}
          />
        ) : null}
        <SkillTestModelField chosen={kept.chosen} onChange={(chosen) => keep(() => ({ chosen }))} />
      </div>
    </>
  );
}

/** Calls back while the page is drawn without the run for the first time, so nothing outdated is drawn beside it. */
function useRunEnd(going: boolean, onEnd: () => void) {
  const [wasGoing, setWasGoing] = useState(going);
  if (wasGoing === going) return;
  setWasGoing(going);
  if (wasGoing) onEnd();
}
