import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useKeptState, usePassingProblem } from "./use-kept-state";

interface Kept {
  busy?: string;
  problem?: { at: string; words: string };
}

const NOTHING_KEPT: Kept = {};

/** The step under way at each place. */
const underWay = new WeakMap<QueryClient, Map<string, Promise<boolean>>>();

/**
 * Runs one step at a time. `at` names what was pressed, so that it can show that it is busy, and why it failed. Both
 * stay with the `place` of the buttons when the panel is closed or shown larger meanwhile: nothing there may be pressed
 * again, or rewritten, until the step is over. Whoever asks for one all the same, as when saving on the way out, gets
 * the outcome of the one that is under way.
 */
export function useAttempt(place: string) {
  const [{ busy, problem }, keep] = useKeptState(`skill-test-attempt:${place}`, NOTHING_KEPT);
  usePassingProblem(problem, keep);
  const client = useQueryClient();
  const run = async (at: string, step: () => Promise<unknown>): Promise<boolean> => {
    keep(() => ({ busy: at, problem: undefined }));
    try {
      await step();
      return true;
    } catch (error) {
      keep(() => ({ problem: { at, words: describeApiError(error).summary } }));
      return false;
    } finally {
      keep(() => ({ busy: undefined }));
    }
  };
  const attempt = (at: string, step: () => Promise<unknown>): Promise<boolean> => {
    const steps = underWay.get(client) ?? new Map<string, Promise<boolean>>();
    underWay.set(client, steps);
    const now = steps.get(place) ?? run(at, step).finally(() => steps.delete(place));
    steps.set(place, now);
    return now;
  };
  return { busy, problem, attempt, clear: () => keep(() => ({ problem: undefined })) };
}
