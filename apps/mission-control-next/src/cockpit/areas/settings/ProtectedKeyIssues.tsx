import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProtectedKeyIssue } from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { fetchProtectedKeyIssues, startOverProtectedKey } from "@goatcitadel/mission-control-shared/api/protected-keys";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Dialog } from "../../ui/Dialog";
import { restoreFocusAfterClose } from "../../ui/focus-return";

const KEY_COPY: Record<ProtectedKeyIssue["key"], { title: string; consequence: string }> = {
  evidence_signing: {
    title: "Run receipt signing key",
    consequence:
      "New run receipts will be signed with a different key from earlier ones. Earlier receipts can still be verified. This cannot be undone here.",
  },
  saved_requests: {
    title: "Saved action request key",
    consequence:
      "Saved copies of integration writes that the present key can't open are deleted, so those writes can't be run again from here. Their history stays. This cannot be undone.",
  },
};

/** Shown only when a key saved data depends on is missing or unusable; otherwise it takes no space. */
export function ProtectedKeyIssues() {
  const client = useQueryClient();
  const queryKey = ["settings", "protected-key-issues", getGatewayApiBaseUrl()];
  const issues = useQuery({ queryKey, queryFn: fetchProtectedKeyIssues });
  const [reviewed, setReviewed] = useState<ProtectedKeyIssue | null>(null);
  const section = useRef<HTMLElement>(null);
  const origin = useRef<{ opener: HTMLElement; around: HTMLElement | null } | null>(null);
  const startOver = useMutation({
    mutationFn: startOverProtectedKey,
    onSuccess: (view) => client.setQueryData(queryKey, view),
    onSettled: () => {
      setReviewed(null);
      // Starting over removes this panel and its button, so focus then goes to a control beside where it was.
      restoreFocusAfterClose(origin.current?.opener ?? null, origin.current?.around ?? null);
    },
  });
  const failure = startOver.error ?? issues.error;
  const items = issues.data?.items ?? [];
  if (!items.length && !failure) return null;

  return (
    <section ref={section} aria-label="Keys that need attention" className="mt-6 space-y-3 border-t border-line pt-4">
      <h3 className="text-md font-semibold text-fg">Keys that need attention</h3>
      {failure ? <Callout tone="error">{describeApiError(failure).summary}</Callout> : null}
      {items.map((issue) => (
        <Callout key={issue.key} tone="warning" announce={false}>
          <p className="font-semibold text-fg">{KEY_COPY[issue.key].title}</p>
          <p className="mt-1">{issue.message}</p>
          {issue.canStartOver ? (
            <Button
              size="sm"
              className="mt-2"
              onClick={({ currentTarget }) => {
                origin.current = { opener: currentTarget, around: section.current?.parentElement ?? null };
                setReviewed(issue);
              }}
            >
              Start over with a new key
            </Button>
          ) : null}
        </Callout>
      ))}
      <Button size="sm" disabled={issues.isFetching} onClick={() => void issues.refetch()}>
        Check keys again
      </Button>
      <Dialog
        open={reviewed !== null}
        title="Start over with a new key?"
        description={reviewed ? KEY_COPY[reviewed.key].consequence : undefined}
        onOpenChange={(open) => {
          if (!open && !startOver.isPending) setReviewed(null);
        }}
      >
        <div className="flex flex-wrap gap-2">
          <Button
            variant="danger"
            loading={startOver.isPending}
            onClick={() => {
              if (reviewed) startOver.mutate(reviewed.key);
            }}
          >
            Start over
          </Button>
          <Button disabled={startOver.isPending} onClick={() => setReviewed(null)}>
            Cancel
          </Button>
        </div>
      </Dialog>
    </section>
  );
}
