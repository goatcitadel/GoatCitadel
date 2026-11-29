import type { ChatApprovalWriteGrantChoice } from "./chat-approval-write-grant.js";
import type {
  ApprovalBulkResolveInput,
  ApprovalBulkResolveResult,
  ApprovalCreateInput,
  ApprovalListResponse,
  ApprovalRequest,
  ApprovalResolveInput,
  ChatToolGrantDuration,
  ChatToolRepeatGrantScope,
  ToolGrantCreateInput,
  ToolGrantRecord,
  ToolGrantScope,
} from "@goatcitadel/contracts";
import type { ApprovalCreateAuthority } from "@goatcitadel/policy-engine";
import type {
  ApprovalReplayResult,
  ApprovalResolutionContext,
  ApprovalResolveResult,
  RemoteApprovalActionTokenIssueResult,
} from "./approval-types.js";
import type { ApprovalCreateCommitHook, ApprovalLifecycleHost } from "./approval-lifecycle-service.js";
import type { ApprovalRemoteTokenDeliveryOverride } from "./approval-connector-delivery.js";
import type { ApprovalRemoteActionContext } from "./approval-remote-action-service.js";
import * as approvalLifecycleService from "./approval-lifecycle-service.js";
import * as approvalRemoteActionService from "./approval-remote-action-service.js";
import { projectApprovalNativeRuntimeReview } from "./approval-native-runtime-review-projection.js";

export interface ApprovalRuntime {
  listToolGrants(scope?: ToolGrantScope, scopeRef?: string, limit?: number): Promise<ToolGrantRecord[]>;
  createToolGrant(input: ToolGrantCreateInput): Promise<ToolGrantRecord>;
  revokeToolGrant(grantId: string, revokedBy: string): Promise<boolean>;
  createApproval(
    input: ApprovalCreateInput,
    onCreated?: ApprovalCreateCommitHook,
    authority?: ApprovalCreateAuthority,
  ): Promise<ApprovalRequest>;
  createApprovalRemoteActionToken(
    approvalId: string,
    input: {
      connectorId: string;
      issuedBy?: string;
      expiresInMs?: number;
      delivery?: ApprovalRemoteTokenDeliveryOverride;
    },
  ): Promise<RemoteApprovalActionTokenIssueResult>;
  resolveApprovalWithRemoteToken(input: {
    token: string;
    connectorId: string;
    decision: ApprovalResolveInput["decision"];
    editedPayload?: Record<string, unknown>;
    resolutionNote?: string;
    resolvedBy?: string;
  }): Promise<ApprovalResolveResult>;
  resolveApprovalWithRemoteTokenId(input: {
    tokenId: string;
    connectorId: string;
    decision: ApprovalResolveInput["decision"];
    editedPayload?: Record<string, unknown>;
    resolutionNote?: string;
    resolvedBy?: string;
    channelActorId?: string;
  }): Promise<ApprovalResolveResult>;
  listApprovals(status?: ApprovalRequest["status"], limit?: number, workspaceId?: string): Promise<ApprovalRequest[]>;
  getApproval(approvalId: string, workspaceId?: string): Promise<ApprovalRequest>;
  listApprovalsPage(input: {
    status?: ApprovalRequest["status"];
    limit?: number;
    cursor?: string;
    workspaceId?: string;
    runId?: string;
    sessionId?: string;
  }): Promise<ApprovalListResponse>;
  resolveApprovalsBulk(input: ApprovalBulkResolveInput): Promise<ApprovalBulkResolveResult>;
  expirePendingApprovals(limit?: number): Promise<number>;
  getApprovalReplay(approvalId: string, replayedBy?: string): Promise<ApprovalReplayResult>;
  resolveApproval(
    approvalId: string,
    input: ApprovalResolveInput,
    context?: ApprovalResolutionContext,
  ): Promise<ApprovalResolveResult>;
  resolveChatToolApproval(
    sessionId: string,
    approvalId: string,
    decision: "approve" | "reject",
    options?: {
      allowScope?: "once" | "session" | "workspace";
      resolvedBy?: string;
      writeGrant?: ChatApprovalWriteGrantChoice;
      temporaryGrantDuration?: ChatToolGrantDuration;
      repeatGrantScope?: ChatToolRepeatGrantScope;
    },
  ): Promise<{
    allowScope: "once" | "session" | "workspace";
    grant?: ToolGrantRecord;
    grantError?: string;
    resumed: boolean;
    resumedTurnId?: string;
    resumedRunId?: string;
  }>;
}

export class ApprovalRuntimeService implements ApprovalRuntime {
  public constructor(private readonly host: ApprovalLifecycleHost & ApprovalRemoteActionContext) {}

  public rejectPendingChatTurnApprovals(sessionId: string, turnId: string, actorId: string): Promise<void> {
    return approvalLifecycleService.rejectPendingChatTurnApprovals(this.host, sessionId, turnId, actorId);
  }

  public withdrawApproval(approvalId: string, actorId: string): Promise<void> {
    return approvalLifecycleService.withdrawApproval(this.host, approvalId, actorId);
  }

  public async listToolGrants(scope?: ToolGrantScope, scopeRef?: string, limit = 200): Promise<ToolGrantRecord[]> {
    return approvalLifecycleService.listToolGrants(this.host, scope, scopeRef, limit);
  }

  public async createToolGrant(input: ToolGrantCreateInput): Promise<ToolGrantRecord> {
    return approvalLifecycleService.createToolGrant(this.host, input);
  }

  public async revokeToolGrant(grantId: string, revokedBy: string): Promise<boolean> {
    return approvalLifecycleService.revokeToolGrant(this.host, grantId, revokedBy);
  }

  public async createApproval(
    input: ApprovalCreateInput,
    onCreated?: ApprovalCreateCommitHook,
    authority?: ApprovalCreateAuthority,
  ): Promise<ApprovalRequest> {
    return authority
      ? approvalLifecycleService.createApproval(this.host, input, onCreated, authority)
      : approvalLifecycleService.createApproval(this.host, input, onCreated);
  }

  public async createApprovalRemoteActionToken(
    approvalId: string,
    input: {
      connectorId: string;
      issuedBy?: string;
      expiresInMs?: number;
      delivery?: ApprovalRemoteTokenDeliveryOverride;
    },
  ): Promise<RemoteApprovalActionTokenIssueResult> {
    return approvalRemoteActionService.createApprovalRemoteActionToken(this.host, approvalId, input);
  }

  public async resolveApprovalWithRemoteToken(input: {
    token: string;
    connectorId: string;
    decision: ApprovalResolveInput["decision"];
    editedPayload?: Record<string, unknown>;
    resolutionNote?: string;
    resolvedBy?: string;
  }): Promise<ApprovalResolveResult> {
    return approvalRemoteActionService.resolveApprovalWithRemoteToken(this.host, input);
  }

  public async resolveApprovalWithRemoteTokenId(input: {
    tokenId: string;
    connectorId: string;
    decision: ApprovalResolveInput["decision"];
    editedPayload?: Record<string, unknown>;
    resolutionNote?: string;
    resolvedBy?: string;
    channelActorId?: string;
  }): Promise<ApprovalResolveResult> {
    return approvalRemoteActionService.resolveApprovalWithRemoteTokenId(this.host, input);
  }

  public async listApprovals(
    status?: ApprovalRequest["status"],
    limit = 100,
    workspaceId?: string,
  ): Promise<ApprovalRequest[]> {
    return approvalLifecycleService.listApprovals(this.host, status, limit, workspaceId);
  }

  public async getApproval(approvalId: string, workspaceId?: string): Promise<ApprovalRequest> {
    return approvalLifecycleService.getApproval(this.host, approvalId, workspaceId);
  }

  public async listApprovalsPage(input: {
    status?: ApprovalRequest["status"];
    limit?: number;
    cursor?: string;
    workspaceId?: string;
    runId?: string;
    sessionId?: string;
  }): Promise<ApprovalListResponse> {
    return approvalLifecycleService.listApprovalsPage(this.host, input);
  }

  public async resolveApprovalsBulk(input: ApprovalBulkResolveInput): Promise<ApprovalBulkResolveResult> {
    return approvalLifecycleService.resolveApprovalsBulk(this.host, input);
  }

  public async expirePendingApprovals(limit = 100): Promise<number> {
    return approvalLifecycleService.expirePendingApprovals(this.host, limit);
  }

  public async getApprovalReplay(approvalId: string, replayedBy = "operator"): Promise<ApprovalReplayResult> {
    const replay = await approvalLifecycleService.getApprovalReplay(this.host, approvalId, replayedBy);
    return projectApprovalNativeRuntimeReview(this.host, replay);
  }

  public async resolveApproval(
    approvalId: string,
    input: ApprovalResolveInput,
    context?: ApprovalResolutionContext,
  ): Promise<ApprovalResolveResult> {
    return approvalLifecycleService.resolveApproval(this.host, approvalId, input, context);
  }

  public async resolveChatToolApproval(
    sessionId: string,
    approvalId: string,
    decision: "approve" | "reject",
    options?: {
      allowScope?: "once" | "session" | "workspace";
      resolvedBy?: string;
      writeGrant?: ChatApprovalWriteGrantChoice;
      temporaryGrantDuration?: ChatToolGrantDuration;
      repeatGrantScope?: ChatToolRepeatGrantScope;
    },
  ): Promise<{
    allowScope: "once" | "session" | "workspace";
    grant?: ToolGrantRecord;
    grantError?: string;
    resumed: boolean;
    resumedTurnId?: string;
    resumedRunId?: string;
  }> {
    return approvalLifecycleService.resolveChatToolApproval(this.host, sessionId, approvalId, decision, options);
  }
}
