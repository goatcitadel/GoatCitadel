import type { ToolGrantRecord } from "@goatcitadel/contracts";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { rememberedGrantSubject } from "../inbox/remembered-subject";
import { isFromChatApproval, TOOL_GRANT_DECISION_LABELS } from "./tool-grant-labels";
import { useToolGrantScopeLabel } from "./use-tool-grant-scope";

/** What revoking this grant ends, before it is confirmed. */
export function ToolGrantRevokeReview({ grant }: { grant: ToolGrantRecord }) {
  const scopeLabel = useToolGrantScopeLabel();
  return (
    <div className="space-y-2 break-words text-sm text-fg">
      {isFromChatApproval(grant) ? <p>{rememberedGrantSubject(grant)}</p> : null}
      {grant.rememberedCommand?.cwd ? <p>In {grant.rememberedCommand.cwd}</p> : null}
      <p>
        {grant.toolPattern} · {TOOL_GRANT_DECISION_LABELS[grant.decision] ?? "Unknown decision"}
      </p>
      <p>{scopeLabel(grant)}</p>
      <p>Revocation cannot be undone.</p>
      <TechnicalDetails label="Grant identity">
        <dl className="cockpit-definition-grid grid gap-x-3 gap-y-2">
          <dt>Grant ID</dt>
          <dd className="break-all font-mono text-xs">{grant.grantId}</dd>
          <dt>Scope reference</dt>
          <dd className="break-all font-mono text-xs">{grant.scopeRef}</dd>
        </dl>
      </TechnicalDetails>
    </div>
  );
}
