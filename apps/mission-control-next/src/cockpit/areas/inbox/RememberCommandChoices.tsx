import { useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { readApprovalRememberFacts, type ApprovalRequest, type ChatToolRepeatGrantScope } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";

export const REPEAT_CHOICES: ReadonlyArray<{ scope: ChatToolRepeatGrantScope; label: string }> = [
  { scope: "session", label: "Allow until this chat ends" },
  { scope: "workspace", label: "Allow for 30 days in this workspace" },
];

/** These choices approve immediately. Keep them separate from the default one-time action until invited. */
export function ApprovalOptions({
  disabled,
  busy,
  children,
}: {
  disabled?: boolean;
  busy?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        className="max-sm:basis-full"
        disabled={disabled}
        aria-disabled={busy || undefined}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => !busy && setOpen(!open)}
      >
        More approval options
        <ChevronDown size={14} aria-hidden className={open ? "rotate-180" : ""} />
      </Button>
      <div id={panelId} hidden={!open} className="min-w-0 basis-full">
        {open ? (
          <section aria-label="Remember this approval" className="space-y-2 border-t border-line-subtle pt-3">
            {children}
          </section>
        ) : null}
      </div>
    </>
  );
}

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
  return (
    <ApprovalOptions disabled={disabled} busy={busy}>
      <div role="group" aria-labelledby={labelId} className="space-y-2">
        <p id={labelId} className="text-sm text-fg-secondary">
          Approve and remember this exact command in this folder
        </p>
        <div className="flex flex-wrap gap-2">
          {REPEAT_CHOICES.map(({ scope, label }) => (
            <Button
              key={scope}
              type="button"
              size="sm"
              data-allowance-choice={scope}
              aria-describedby={labelId}
              disabled={disabled}
              aria-disabled={busy || undefined}
              onClick={(event) => onChoose(scope, event.currentTarget)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
    </ApprovalOptions>
  );
}

/** Says why a delete, a push or a nested shell has no remember choice. */
export function AlwaysAsksNote({ approval }: { approval: Pick<ApprovalRequest, "preview"> }) {
  const facts = readApprovalRememberFacts(approval.preview?.rememberFacts);
  if (!facts?.floors.includes("risky_arguments")) return null;
  return <p className="basis-full text-xs text-fg-muted">GoatCitadel asks every time for this kind of command.</p>;
}
