import { useId } from "react";
import { readApprovalRememberFacts, type ApprovalRequest, type ChatToolRepeatGrantScope } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";

const CHOICES: ReadonlyArray<{ scope: ChatToolRepeatGrantScope; label: string }> = [
  { scope: "session", label: "Always in this chat" },
  { scope: "workspace", label: "Always in this workspace" },
];

export const isRememberableShellTool = (toolName: string) => toolName === "shell.exec";

/** Each choice approves this command and remembers it, in one click. */
export function RememberCommandChoices({
  disabled,
  busy,
  onChoose,
}: {
  disabled?: boolean;
  /** Keeps the buttons focusable while a choice is being sent. */
  busy?: boolean;
  onChoose: (scope: ChatToolRepeatGrantScope, trigger: HTMLButtonElement) => void;
}) {
  const labelId = useId();
  const untilId = useId();
  return (
    <div role="group" aria-labelledby={labelId} className="space-y-2 border-t border-line-subtle pt-3">
      <p id={labelId} className="text-sm text-fg-secondary">
        Approve and remember this exact command in this folder
      </p>
      <div className="flex flex-wrap gap-2">
        {CHOICES.map(({ scope, label }) => (
          <Button
            key={scope}
            type="button"
            size="sm"
            data-allowance-choice={scope}
            aria-describedby={untilId}
            disabled={disabled}
            aria-disabled={busy || undefined}
            onClick={(event) => onChoose(scope, event.currentTarget)}
          >
            {label}
          </Button>
        ))}
      </div>
      <p id={untilId} className="text-xs text-fg-muted">
        This chat: until you end it. This workspace: for 30 days.
      </p>
    </div>
  );
}

/** Says why a delete, a push or a nested shell has no remember choice. */
export function AlwaysAsksNote({ approval }: { approval: Pick<ApprovalRequest, "preview"> }) {
  const facts = readApprovalRememberFacts(approval.preview?.rememberFacts);
  if (!facts?.floors.includes("risky_arguments")) return null;
  return <p className="text-xs text-fg-muted">GoatCitadel asks every time for this kind of command.</p>;
}
