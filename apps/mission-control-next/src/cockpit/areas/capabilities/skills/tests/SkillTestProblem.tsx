import { Callout } from "../../../../ui/Callout";

/** Why something about the tests didn't work, said where it was asked for. */
export function SkillTestProblem({ words }: { words: string | undefined }) {
  return words ? <Callout tone="error">{words}</Callout> : null;
}
