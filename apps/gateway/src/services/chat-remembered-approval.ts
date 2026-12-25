import { isDeepStrictEqual } from "node:util";
import {
  CHAT_TOOL_GRANT_DURATION_MS,
  canOfferChatToolGrant,
  canOfferChatToolRepeatGrant,
  chatToolGrantDurationsFor,
  isGoogleWorkspaceReadTool,
  readApprovalRememberFacts,
  ValidationError,
  type ApprovalRequest,
  type ChatToolGrantDuration,
  type ToolGrantCreateInput,
  type ToolGrantRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import { isRememberedGrant } from "@goatcitadel/policy-engine";
import type { ApprovalLifecycleHost } from "./approval-lifecycle-service.js";
import { publishToolGrantCreated } from "./chat-approval-write-grant.js";
import { readGoogleReadGrantScope } from "./chat-google-read-allowance.js";

const log = logger.child("chat-remembered-approval");

/** A workspace covers every Chat in it, so its remembered approvals run out. Chat ones last until ended. */
export const WORKSPACE_REMEMBERED_GRANT_MS = 30 * 24 * 60 * 60_000;

export interface RememberedApprovalPlan {
  input: ToolGrantCreateInput & { scopeRef: string };
  ttlMs?: number;
}

/**
 * The only way an approval becomes a remembered grant. Throws before anything is resolved when the
 * approval cannot be remembered, so it stays pending and can still be approved once.
 */
export async function planRememberedApproval(
  host: Pick<ApprovalLifecycleHost, "storage" | "shellCommandsInChatOn">,
  request: {
    approval: ApprovalRequest;
    sessionId: string;
    scope: "session" | "workspace";
    duration?: ChatToolGrantDuration;
    toolRun?: { turnId: string; toolName: string };
    createdBy: string;
  },
): Promise<RememberedApprovalPlan> {
  const { sessionId, scope, duration, toolRun, createdBy } = request;
  const { storage, shellCommandsInChatOn } = host;
  const approval = await withRegisteredFacts(storage, request.approval);
  const toolName = approval.kind;
  const workspaceId = (await storage.chatSessionMeta.get(sessionId))?.workspaceId;
  const offered =
    workspaceId &&
    (duration
      ? scope === "session" &&
        chatToolGrantDurationsFor(toolName).includes(duration) &&
        canOfferChatToolGrant(approval, sessionId, workspaceId)
      : canOfferChatToolRepeatGrant(approval, sessionId, workspaceId));
  if (!offered || !toolRun || toolRun.toolName !== toolName || toolRun.turnId !== approval.linkage?.turnId) {
    throw new ValidationError({ message: "This approval can't be remembered. Approve it once instead." });
  }
  if (toolName.startsWith("shell.") && !(await shellCommandsInChatOn())) {
    throw new ValidationError({
      message: "Shell commands in Chat are turned off, so this command can't be remembered. Approve it once instead.",
    });
  }
  const facts = readApprovalRememberFacts(approval.preview.rememberFacts);
  const constraints = isGoogleWorkspaceReadTool(toolName)
    ? {
        googleRead: await readGoogleReadGrantScope(
          host,
          approval,
          approval.approvalId,
          sessionId,
          workspaceId,
          toolRun.turnId,
        ),
        mutationAllowed: false,
      }
    : facts?.hosts
      ? { allowedHosts: facts.hosts }
      : undefined;
  const ttlMs = duration
    ? CHAT_TOOL_GRANT_DURATION_MS[duration]
    : scope === "workspace"
      ? WORKSPACE_REMEMBERED_GRANT_MS
      : undefined;
  return {
    input: {
      toolPattern: toolName,
      decision: "allow",
      scope,
      scopeRef: scope === "workspace" ? workspaceId : sessionId,
      createdBy,
      sourceApprovalId: approval.approvalId,
      ...(constraints ? { constraints } : {}),
      ...(facts?.argsSha256 ? { argsSha256: facts.argsSha256 } : {}),
      ...(ttlMs === undefined ? { grantType: "persistent" as const } : {}),
    },
    ...(ttlMs === undefined ? {} : { ttlMs }),
  };
}

/**
 * Creates the grant once the approval is resolved. It replaces earlier remembered approvals for the same
 * thing, so remembering again restarts the 30 days and ending the grant leaves no older copy behind.
 */
export async function mintRememberedApproval(
  host: Pick<ApprovalLifecycleHost, "storage" | "policyEngine">,
  { input, ttlMs }: RememberedApprovalPlan,
  publish: (event: Record<string, unknown>) => Promise<unknown>,
): Promise<{ grant?: ToolGrantRecord; grantError?: string }> {
  const { policyEngine, storage } = host;
  let minted: { grant: ToolGrantRecord; replaced: ToolGrantRecord[] };
  try {
    minted = await storage.runImmediateTransaction(async () => {
      const active = await policyEngine.lockActiveGrantsForReplacement(input.scope, input.scopeRef);
      const replaced = active.filter((grant) => remembersSameThing(grant, input));
      const grant = await policyEngine.createGrant(input, ...(ttlMs === undefined ? [] : [ttlMs]));
      for (const { grantId } of replaced) await policyEngine.revokeGrant(grantId, input.createdBy);
      return { grant, replaced };
    });
  } catch (error) {
    // The logger redacts secrets in both the message and the stack.
    log.error("an approval was resolved but could not be remembered", {
      approvalId: input.sourceApprovalId,
      toolName: input.toolPattern,
      scope: input.scope,
      err: error,
    });
    return { grantError: "This request was approved, but the approval could not be remembered." };
  }
  await publishToolGrantCreated(publish, minted.grant);
  for (const { grantId } of minted.replaced) {
    try {
      await publish({ type: "tool_grant_revoked", grantId, revokedBy: input.createdBy });
    } catch (realtimeError) {
      void realtimeError;
      // The grants are canonical; realtime is an advisory projection.
    }
  }
  return { grant: minted.grant };
}

function remembersSameThing(grant: ToolGrantRecord, input: ToolGrantCreateInput): boolean {
  return (
    isRememberedGrant(grant) &&
    grant.decision === "allow" &&
    grant.toolPattern === input.toolPattern &&
    grant.argsSha256 === input.argsSha256 &&
    isDeepStrictEqual(grant.constraints?.allowedHosts, input.constraints?.allowedHosts)
  );
}

/** Hooks can change an approval's preview, so the facts come from the engine's own registration event. */
async function withRegisteredFacts(
  storage: ApprovalLifecycleHost["storage"],
  approval: ApprovalRequest,
): Promise<ApprovalRequest> {
  const events = await storage.approvalEvents.listByApprovalId(approval.approvalId);
  const registration = events.find((event) => event.eventType === "pending_action_registered");
  const { rememberFacts: _displayed, ...preview } = approval.preview;
  const recorded = registration?.payload?.rememberFacts;
  return { ...approval, preview: recorded === undefined ? preview : { ...preview, rememberFacts: recorded } };
}
