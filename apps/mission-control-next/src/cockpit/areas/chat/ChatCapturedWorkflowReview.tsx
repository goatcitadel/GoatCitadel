import { Button } from "../../ui/Button";

/** What a captured workflow will send, before the operator sends it. */
export function ChatCapturedWorkflowReview({
  request,
  result,
  disabled,
  onClear,
}: {
  request: string;
  result: string;
  disabled: boolean;
  onClear: () => void;
}) {
  return (
    <section aria-label="Review captured workflow" className="my-3 space-y-2 rounded-md border border-line p-3 text-sm">
      <p>
        Review the captured task before sending. Sending generates instructions; saving and activation have separate
        reviews.
      </p>
      <details>
        <summary>Captured task and result</summary>
        <p className="whitespace-pre-wrap">{request}</p>
        <p className="whitespace-pre-wrap">{result}</p>
      </details>
      <Button type="button" variant="secondary" disabled={disabled} onClick={onClear}>
        Clear captured workflow
      </Button>
    </section>
  );
}
