import { useQuery } from "@tanstack/react-query";
import { fetchSettings } from "@goatcitadel/mission-control-shared/api/client";
import type { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";

/** Says why the list could not be read, and what to do about it. */
export function ScriptsUnavailable({
  error,
  scope,
  onRetry,
}: {
  error: ReturnType<typeof describeApiError>;
  scope: readonly unknown[];
  onRetry: () => void;
}) {
  const refused = error.category === "permission";
  // The refusal does not say why. With sign-in off nobody can be the operator, so say what to change.
  const settings = useQuery({
    queryKey: ["settings", "gateway-auth"],
    queryFn: fetchSettings,
    enabled: refused,
    retry: false,
  });
  if (!refused)
    return (
      <EmptyState
        tone="error"
        title="Scripts unavailable"
        description={error.summary}
        action={<Button onClick={onRetry}>Try again</Button>}
      />
    );
  if (settings.isPending) return <p className="text-sm text-fg-secondary">Loading Scripts…</p>;
  // Without the settings there is no telling which reason applies, so name neither.
  if (!settings.data)
    return (
      <EmptyState
        tone="error"
        title="Scripts can't be shown"
        description="GoatCitadel refused the request, and its sign-in settings couldn't be read to say why."
        action={<Button onClick={() => void settings.refetch()}>Try again</Button>}
      />
    );
  const signInOff = settings.data.auth?.mode === "none";
  return (
    <EmptyState
      tone="error"
      title={signInOff ? "Scripts needs sign-in" : "Scripts needs operator access"}
      description={
        signInOff
          ? "Sign-in is off, so GoatCitadel can't tell who is asking. Turn it on to see the scripts in this workspace."
          : "Open GoatCitadel on the computer that runs it, signed in as its operator."
      }
      action={
        <NativeOwnerLink href="/settings/access" scope={scope}>
          Open Settings › Access
        </NativeOwnerLink>
      }
    />
  );
}
