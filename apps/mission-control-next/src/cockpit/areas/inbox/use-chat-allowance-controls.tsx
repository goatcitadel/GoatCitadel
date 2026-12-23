import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import {
  chatToolGrantDurationsFor,
  type ApprovalRequest,
  type ChatToolGrantDuration,
  type ChatToolRepeatGrantScope,
} from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { AlwaysAsksNote, isRememberableShellTool, RememberCommandChoices } from "./RememberCommandChoices";
import { rememberedSubject } from "./remembered-subject";

export type ChatAllowanceChoice = ChatToolGrantDuration | ChatToolRepeatGrantScope;

const DURATION_LABELS: Record<ChatToolGrantDuration, string> = {
  "15m": "15 minutes",
  "1h": "1 hour",
  "8h": "8 hours",
  "24h": "24 hours",
  "7d": "7 days",
};

const REPEAT_CHOICES: ReadonlyArray<{ scope: ChatToolRepeatGrantScope; label: string; until: string }> = [
  { scope: "session", label: "Always in this chat", until: "until you end it" },
  { scope: "workspace", label: "Always in this workspace", until: "for 30 days" },
];

/** Every choice approves this request and remembers it in one click, so each says what it covers and for how long. */
export function useChatAllowanceControls(
  offerTemporaryGrant: boolean,
  offerRepeatGrant: boolean,
  pending: boolean,
  approve: (choice: ChatAllowanceChoice) => void,
  approval: Pick<ApprovalRequest, "kind" | "preview">,
) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const timedLabelId = useId();
  if (isRememberableShellTool(approval.kind)) {
    return offerRepeatGrant ? (
      <RememberCommandChoices disabled={pending} onChoose={approve} />
    ) : (
      <AlwaysAsksNote approval={approval} />
    );
  }
  if (!offerTemporaryGrant) return null;
  const subject = rememberedSubject(approval);
  return (
    <div>
      <Button
        size="sm"
        variant="ghost"
        className="-ml-2"
        disabled={pending}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen(!open)}
      >
        <ChevronDown size={14} aria-hidden className={open ? "" : "-rotate-90"} />
        More approval options
      </Button>
      <div id={panelId} hidden={!open}>
        {open ? (
          <section aria-label="Remember this approval" className="mt-2 space-y-2 border-t border-line-subtle pt-2">
            <p className="text-xs text-fg-muted">
              Approve this request and stop asking for the same thing. Policy and required safety checks still apply.
            </p>
            {offerRepeatGrant
              ? REPEAT_CHOICES.map(({ scope, label, until }) => (
                  <Button
                    key={scope}
                    size="sm"
                    data-allowance-choice={scope}
                    className="w-full flex-col items-start gap-0 py-1.5 text-left"
                    disabled={pending}
                    onClick={() => approve(scope)}
                  >
                    <span>{label}</span>
                    <span className="max-w-full text-xs font-normal wrap-anywhere text-fg-muted">
                      {subject}, {until}
                    </span>
                  </Button>
                ))
              : null}
            <div role="group" aria-labelledby={timedLabelId} className="flex flex-wrap items-center gap-2">
              <span id={timedLabelId} className="max-w-full text-xs wrap-anywhere text-fg-muted">
                {offerRepeatGrant ? "Or in this chat for" : `${subject} in this chat for`}
              </span>
              {chatToolGrantDurationsFor(approval.kind).map((duration) => (
                <Button
                  key={duration}
                  size="sm"
                  data-allowance-choice={duration}
                  disabled={pending}
                  onClick={() => approve(duration)}
                >
                  {DURATION_LABELS[duration]}
                </Button>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
