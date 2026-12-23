import type { ChatMcpAccessBlocker } from "@goatcitadel/contracts";
import { CircleAlert } from "lucide-react";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { describeThreadedUiError } from "../../../features/threaded-surface/threaded-error-copy";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { TechnicalDetails } from "../../ui/TechnicalDetails";

const GENERIC = "The request failed. Check this conversation’s status before trying again.";
const INTERRUPTED =
  "The response was interrupted. Check the connection to GoatCitadel and the conversation status before retrying.";

/** A request that never got an answer, or got an error one. Its text holds an API address or JSON. */
const REQUEST_ERROR = /^(network|api|protocol) error\b|failed to fetch/i;
/** A send that failed because no model is chosen: a reload cannot help, setup can. */
const MODEL_SETUP_ERROR = /no model provider|no model is selected/i;
const MCP_CONNECTORS = { href: "/capabilities/connectors/advanced#mcp-servers", label: "Open MCP servers" };
const MCP_POLICY = { href: "/settings/permissions?view=advanced#trust-policy", label: "Inspect tool policy" };
const MCP_PERMISSIONS = { href: "/settings/permissions#permission-profile", label: "Open Chat permissions" };
const MCP_CITADEL = { href: "/settings/citadel#citadel-wards", label: "Open Citadel access rules" };
const MCP_BLOCKER_LINKS: Record<ChatMcpAccessBlocker, { href: string; label: string }> = {
  sign_in: { href: "/settings/access#gateway-auth", label: "Open sign-in settings" },
  tool_policy: MCP_POLICY,
  permission_profile: MCP_PERMISSIONS,
  scoped_grant: MCP_POLICY,
  citadel_policy: MCP_CITADEL,
  workspace_scope: MCP_CONNECTORS,
  server_disabled: MCP_CONNECTORS,
  server_quarantined: MCP_CONNECTORS,
  server_sign_in: MCP_CONNECTORS,
  server_disconnected: MCP_CONNECTORS,
  server_tool_policy: MCP_CONNECTORS,
  tool_unavailable: MCP_CONNECTORS,
  discovery_failed: MCP_CONNECTORS,
  policy_unavailable: MCP_POLICY,
};

/**
 * The one notice for Chat errors, in the transcript and above the build editor. It maps a raw controller error to
 * the same plain-language copy the classic composer uses; the raw text appears only in technical details.
 * `onReload` re-reads the conversation and its pending decisions; it never resends a message.
 */
export function ChatStreamErrorNotice({
  error,
  source,
  onReload,
  className = "mt-2",
}: {
  error: string;
  source: MissionThreadedActiveSessionSurfaceProps["streamErrorSource"];
  onReload?: () => void;
  className?: string;
}) {
  // Talk writes its own sentences for the operator, except when a request fails. A reload cannot fix either.
  const talk = source === "talk";
  const ownWords = talk && !REQUEST_ERROR.test(error);
  const mapped = describeThreadedUiError(error, source ?? "other");
  const needsModel = MODEL_SETUP_ERROR.test(error);
  const blocker = mapped?.mcpAccessBlocker;
  const owner = blocker ? MCP_BLOCKER_LINKS[blocker] : undefined;
  const recognized = Boolean(mapped && (mapped.raw !== undefined || blocker));
  return (
    <div role="alert" className={`${className} space-y-2 border-t border-line-subtle pt-2 text-sm text-fg-secondary`}>
      <p className="flex items-start gap-2">
        <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-status-failed" />
        {ownWords
          ? error
          : recognized && mapped
            ? mapped.summary
            : /stream|disconnect|interrupted/i.test(error)
              ? INTERRUPTED
              : GENERIC}
      </p>
      {needsModel ? (
        <NativeOwnerLink href="/settings/first-run" scope="chat-model-setup" className="text-sm">
          Set up a model
        </NativeOwnerLink>
      ) : null}
      {owner ? (
        <NativeOwnerLink href={owner.href} scope="chat-mcp-access" className="text-sm">
          {owner.label}
        </NativeOwnerLink>
      ) : onReload && !needsModel && !talk ? (
        <Button size="sm" onClick={onReload}>
          Reload conversation
        </Button>
      ) : null}
      {ownWords || (recognized && !talk) ? null : (
        <TechnicalDetails>
          <p className="font-mono text-xs wrap-anywhere">{error}</p>
        </TechnicalDetails>
      )}
    </div>
  );
}
