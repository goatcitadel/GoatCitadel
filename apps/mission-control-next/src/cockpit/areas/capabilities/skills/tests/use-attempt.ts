import { useState } from "react";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";

/** Runs one step at a time. `at` names what was pressed, so that it can show that it is busy, and why it failed. */
export function useAttempt() {
  const [busy, setBusy] = useState<string>();
  const [problem, setProblem] = useState<{ at: string; words: string }>();
  const attempt = async (at: string, step: () => Promise<unknown>): Promise<boolean> => {
    setBusy(at);
    setProblem(undefined);
    try {
      await step();
      return true;
    } catch (error) {
      setProblem({ at, words: describeApiError(error).summary });
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  return { busy, problem, attempt, clear: () => setProblem(undefined) };
}
