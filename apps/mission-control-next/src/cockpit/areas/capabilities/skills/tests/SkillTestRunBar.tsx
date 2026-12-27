import type { CapabilitySkillItem, SkillTestsResponse } from "@goatcitadel/contracts";
import { Button } from "../../../../ui/Button";
import { PROGRESS_BAR_CLASS } from "../../../../ui/progress-bar";
import { FeatureOffLink } from "../../../settings/FeatureOffLink";
import { testsStanding } from "./skill-test-words";
import { SkillTestProblem } from "./SkillTestProblem";

/** Why nothing can run now. The page only words what the skill's own state already says. */
export type RunBlock = "chat_off" | "removed" | "skill_off" | "stays_off" | "left_out" | "not_usable";

export function runBlock(item: CapabilitySkillItem, skillsInChat: boolean | undefined): RunBlock | undefined {
  if (item.removedWithPlugin) return "removed";
  if (item.state === "off") return item.switchable && !item.pinned ? "skill_off" : "stays_off";
  if (item.leftOutOfWorkspace) return "left_out";
  if (!item.callable) return "not_usable";
  return skillsInChat === false ? "chat_off" : undefined;
}

/** How the tests stand, and the run: starting it, following it, stopping it, or why it can't start. */
export function SkillTestRunBar({
  tests,
  going,
  waiting,
  block,
  starting,
  stopping,
  blocked,
  problem,
  onRun,
  onStop,
}: {
  tests: SkillTestsResponse;
  /** Whether a run is going, also when all its tests were removed. */
  going: boolean;
  /** The tests of the going run that have no answer yet. */
  waiting: readonly string[];
  block: RunBlock | undefined;
  starting: boolean;
  stopping: boolean;
  blocked: boolean;
  problem: string | undefined;
  onRun: () => void;
  onStop: () => void;
}) {
  if (going) {
    const inRun = tests.tests.filter(({ testId }) => tests.run?.testIds.includes(testId)).length;
    const done = inRun - waiting.length;
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="text-sm text-fg-secondary">
              {inRun
                ? `${done} of ${inRun} done. You can leave this page.`
                : "This run's tests were removed, so the run is ending."}
            </p>
            {inRun ? (
              <progress aria-label="Tests done" className={PROGRESS_BAR_CLASS} value={done} max={inRun} />
            ) : null}
          </div>
          <Button size="sm" loading={stopping} loadingLabel="Stopping…" onClick={onStop}>
            Stop
          </Button>
        </div>
        <SkillTestProblem words={problem} />
      </div>
    );
  }
  const { passed, rest } = testsStanding(tests);
  return (
    <div className="space-y-3">
      {passed || rest.length ? (
        <p className="text-sm text-fg-secondary">
          {passed ? <strong className="font-semibold text-fg">{passed}</strong> : null} {rest.join(" ")}
        </p>
      ) : null}
      {block ? (
        <p className="text-sm text-fg-secondary">
          <BlockWords block={block} />
        </p>
      ) : (
        <Button variant="primary" loading={starting} loadingLabel="Starting…" disabled={blocked} onClick={onRun}>
          Run the tests
        </Button>
      )}
      <SkillTestProblem words={problem} />
    </div>
  );
}

function BlockWords({ block }: { block: RunBlock }) {
  switch (block) {
    case "removed":
      return "This skill was removed with its plugin, so its tests can't run.";
    case "skill_off":
      return "This skill is off. Switch it on above, then run its tests.";
    case "stays_off":
      return "This skill is off, so its tests can't run.";
    case "left_out":
      return "This workspace's skill choices leave this skill out, so its tests can't run here.";
    case "not_usable":
      return "The AI can't use this skill yet, so its tests can't run.";
    case "chat_off":
      return (
        <>
          Skills in Chat is turned off, so tests can&apos;t run.{" "}
          <FeatureOffLink flag="chatSkillInstructionsV1Enabled" />.
        </>
      );
  }
}
