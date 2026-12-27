import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { Callout } from "../../../ui/Callout";
import { HandoverButton } from "./focus-handover";

/** Why something about a review didn't work, said as soon as it happens. */
export function ReviewProblem({
  error,
  retrying,
  onRetry,
}: {
  /** Nothing while a read that failed is tried again and hasn't answered yet. */
  error: unknown;
  retrying?: boolean;
  onRetry?: () => void;
}) {
  return (
    <div className="grid justify-items-start gap-2">
      {error ? <Callout tone="error">{describeApiError(error).summary}</Callout> : null}
      {onRetry ? (
        <HandoverButton size="sm" loading={retrying} onClick={onRetry}>
          Try again
        </HandoverButton>
      ) : null}
    </div>
  );
}
