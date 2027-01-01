import { useRef, useState } from "react";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useProjectAccess } from "../../../../features/native-routes/projects/use-project-access";

/** One request at a time. Nothing it returns is used after the page or the sign-in has changed. */
export function useTestAction(scope: string) {
  const access = useProjectAccess(JSON.stringify(["agent-testing", scope]));
  const pending = useRef(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  async function run<T>(name: string, request: () => Promise<T>, done: (result: T) => void | Promise<void>) {
    if (pending.current || !access.current()) return;
    pending.current = true;
    setBusy(name);
    setError(undefined);
    try {
      const result = await request();
      if (access.current()) await done(result);
    } catch (cause) {
      if (access.current()) setError(describeApiError(cause).summary);
    } finally {
      pending.current = false;
      if (access.current()) setBusy(undefined);
    }
  }
  return { busy, error, run };
}
