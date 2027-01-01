import { Callout } from "../../../ui/Callout";

/** Says why the last thing pressed didn't work, if it didn't. Goes with `useTestAction`. */
export function ActionError({ error }: { error: string | undefined }) {
  return error ? <Callout tone="error">{error}</Callout> : null;
}
