import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import {
  chatToolGrantDurationsFor,
  isGoogleWorkspaceReadTool,
  type ApprovalRequest,
  type ChatToolGrantDuration,
  type ChatToolRepeatGrantScope,
} from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { rememberedSubject } from "./remembered-subject";

export type ChatAllowanceChoice = ChatToolGrantDuration | ChatToolRepeatGrantScope;

const ALLOWANCE_LABELS: Record<ChatAllowanceChoice, string> = {
  "15m": "15 minutes",
  "1h": "1 hour",
  "8h": "8 hours",
  "24h": "24 hours",
  "7d": "7 days",
  session: "Don't ask me again for this thread",
  workspace: "Don't ask me again for this workspace (30 days)",
};

export function useChatAllowanceControls(
  offerTemporaryGrant: boolean,
  offerRepeatGrant: boolean,
  pending: boolean,
  approve: (choice: ChatAllowanceChoice) => void,
  approval: Pick<ApprovalRequest, "kind" | "preview">,
) {
  const toolName = approval.kind;
  const subject = rememberedSubject(approval);
  const [choice, setChoice] = useState<ChatAllowanceChoice>();
  const grantPanelId = useId();
  const googleRead = isGoogleWorkspaceReadTool(toolName);
  const selected = !offerRepeatGrant && (choice === "session" || choice === "workspace") ? "15m" : choice;
  if (!offerTemporaryGrant) return null;
  return (
    <div>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="-ml-2"
        disabled={pending}
        aria-expanded={Boolean(selected)}
        aria-controls={grantPanelId}
        onClick={() => setChoice(selected ? undefined : "15m")}
      >
        <ChevronDown size={14} aria-hidden className={selected ? "" : "-rotate-90"} />
        More approval options
      </Button>
      <div id={grantPanelId} hidden={!selected}>
        {selected ? (
          <section aria-label="Tool allowance" className="mt-2 space-y-2 border-t border-line-subtle pt-2">
            <p className="text-xs text-fg-muted">
              {googleRead
                ? `Approve this request and allow future reads from the same Google sign-in in this thread for ${ALLOWANCE_LABELS[selected]}.`
                : selected === "workspace"
                  ? `Approve this request and allow ${subject} across this workspace for 30 days, or until you end the allowance.`
                  : selected === "session"
                    ? `Approve this request and allow ${subject} in this thread until you end the allowance.`
                    : `Approve this request and allow ${subject} in this thread for ${ALLOWANCE_LABELS[selected]}.`}{" "}
              Policy and required safety checks still apply.
            </p>
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-0 max-w-full text-xs text-fg-secondary">
                Allowance
                <select
                  className="block w-full max-w-full rounded-md border border-line bg-raised p-1 text-fg"
                  value={selected}
                  disabled={pending}
                  onChange={(event) => setChoice(event.target.value as ChatAllowanceChoice)}
                >
                  <optgroup label="For a set time in this thread">
                    {chatToolGrantDurationsFor(toolName).map((option) => (
                      <option key={option} value={option}>
                        {ALLOWANCE_LABELS[option]}
                      </option>
                    ))}
                  </optgroup>
                  {offerRepeatGrant ? (
                    <optgroup label="Without asking again">
                      <option value="session">{ALLOWANCE_LABELS.session}</option>
                      <option value="workspace">{ALLOWANCE_LABELS.workspace}</option>
                    </optgroup>
                  ) : null}
                </select>
              </label>
              <Button type="button" size="sm" disabled={pending} onClick={() => approve(selected)}>
                Approve and allow
              </Button>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
