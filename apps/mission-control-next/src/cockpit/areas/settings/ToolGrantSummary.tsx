import type { ToolGrantRecord } from "@goatcitadel/contracts";
import { describeToolGrantAvailability } from "../../../features/native-routes/settings/helpers/permission-helpers";
import { TimeText } from "../../ui/TimeText";
import { hasCountedUse, isFromChatApproval, TOOL_GRANT_TYPE_LABELS } from "./tool-grant-labels";
import { useToolGrantScopeLabel } from "./use-tool-grant-scope";

/** How often a grant from Chat was used. Other grants may have been used before counting began. */
export function ToolGrantUse({ grant }: { grant: ToolGrantRecord }) {
  if (!hasCountedUse(grant) || grant.useCount === undefined) return <>Not counted</>;
  if (grant.useCount === 0) return <>Not used yet</>;
  return (
    <>
      {grant.useCount === 1 ? "Used once" : `Used ${grant.useCount} times`}
      {grant.lastUsedAt ? (
        <>
          , <TimeText prefix="last used" value={grant.lastUsedAt} />
        </>
      ) : null}
    </>
  );
}

/** Where a recorded grant applies and whether it still does; for one from Chat, also its end and its use. */
export function ToolGrantSummary({ grant }: { grant: ToolGrantRecord }) {
  const scopeLabel = useToolGrantScopeLabel();
  const availability = describeToolGrantAvailability(grant);
  const className = "break-words text-xs text-fg-secondary";
  if (!isFromChatApproval(grant)) return <p className={className}>{`${scopeLabel(grant)} · ${availability}`}</p>;
  return (
    <p className={className}>
      {grant.scope === "session" ? "One chat" : scopeLabel(grant)} ·{" "}
      {availability !== "available" ? (
        availability
      ) : grant.expiresAt ? (
        <TimeText prefix="Expires" absolute value={grant.expiresAt} />
      ) : (
        TOOL_GRANT_TYPE_LABELS[grant.grantType]
      )}
      {hasCountedUse(grant) ? (
        <>
          {" · "}
          <ToolGrantUse grant={grant} />
        </>
      ) : null}
    </p>
  );
}
