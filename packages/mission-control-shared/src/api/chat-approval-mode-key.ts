import { getGatewayAccessRevision, getGatewayCallerScopeRevision } from "./access-scope.js";
import { getGatewayApiBaseUrl } from "./client-core.js";

/** Apart from the managed-file calls because Chat needs only this key at startup. */
export function chatApprovalModeQueryKey(workspaceId: string, sessionId: string, projectId: string) {
  return [
    "chat-approval-mode",
    JSON.stringify([
      getGatewayApiBaseUrl(),
      getGatewayAccessRevision(),
      getGatewayCallerScopeRevision(),
      workspaceId,
      sessionId,
      projectId,
    ]),
  ] as const;
}
