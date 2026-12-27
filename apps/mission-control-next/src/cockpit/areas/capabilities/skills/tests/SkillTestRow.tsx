import type { SkillTest, SkillTestDraft, SkillTestResult as Result } from "@goatcitadel/contracts";
import { Button } from "../../../../ui/Button";
import { joinItems, shortened } from "./skill-test-words";
import { SkillTestForm } from "./SkillTestForm";
import { SkillTestProblem } from "./SkillTestProblem";
import { SkillTestResult } from "./SkillTestResult";
import { useAttempt } from "./use-attempt";
import { useFixInChat } from "./use-fix-in-chat";

export interface SkillTestRowProps {
  /** Whose test this is, and which. */
  place: string;
  skillName: string;
  test: SkillTest;
  result?: Result;
  /** Its answer hasn't come in yet. */
  waiting: boolean;
  /** Left out while the skill can't run. */
  run?: { start: () => void; blocked: boolean };
  /** Why running this test alone was refused. */
  problem?: string;
  /** The test as it was when its form was opened, which stays open when the test is removed in another window. */
  editing?: { gone: boolean; draftKey: string };
  onEdit: () => void;
  onSave: (test: SkillTestDraft) => Promise<unknown>;
  onRemove: () => Promise<unknown>;
  onClose: () => void;
}

/** One test: what is asked, what a good answer must mention, and how the latest answer did. */
export function SkillTestRow(props: SkillTestRowProps) {
  const { place, skillName, test, result, waiting, run, problem, editing, onEdit, onSave, onRemove, onClose } = props;
  if (editing) {
    return (
      <li className="py-4">
        <SkillTestForm
          draftKey={editing.draftKey}
          saved={test}
          gone={editing.gone}
          saveLabel="Save"
          onSave={onSave}
          onClose={onClose}
          onRemove={editing.gone ? undefined : onRemove}
        />
      </li>
    );
  }
  const name = <span className="sr-only">: {shortened(test.request)}</span>;
  return (
    <li className="space-y-3 py-4">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <SkillTestText test={test} />
        <div className="flex shrink-0 gap-2">
          <Button size="sm" variant="ghost" className="min-w-11" onClick={onEdit}>
            Edit{name}
          </Button>
          {run || waiting ? (
            // Wide enough for the spinner, so that nothing moves when a run starts.
            <Button
              size="sm"
              className="min-w-18"
              loading={waiting}
              disabled={!waiting && run?.blocked}
              onClick={run?.start}
            >
              Run{name}
            </Button>
          ) : null}
        </div>
      </div>
      {result ? <SkillTestResult result={result} /> : null}
      {result?.outcome === "missing" && !result.changedSince?.length ? (
        <FixInChat place={place} skillName={skillName} request={test.request} missing={result.missing ?? []} />
      ) : null}
      <SkillTestProblem words={problem} />
    </li>
  );
}

export function SkillTestText({ test }: { test: SkillTestDraft }) {
  return (
    <div className="min-w-0 flex-1 basis-48 space-y-0.5 text-sm wrap-anywhere">
      <p className="line-clamp-4 whitespace-pre-wrap font-medium text-fg">{test.request}</p>
      <p className="text-fg-secondary">Must mention: {joinItems(test.mustMention)}</p>
    </div>
  );
}

function FixInChat({
  place,
  skillName,
  request,
  missing,
}: {
  place: string;
  skillName: string;
  request: string;
  missing: string[];
}) {
  const open = useFixInChat(place, skillName);
  const { busy, problem, attempt } = useAttempt(place);
  return (
    <>
      <Button size="sm" loading={Boolean(busy)} onClick={() => void attempt("fix", () => open(request, missing))}>
        Fix it in Chat<span className="sr-only">: {shortened(request)}</span>
      </Button>
      <SkillTestProblem words={problem?.words} />
    </>
  );
}
