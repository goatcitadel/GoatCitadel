import { InboxReadStatusService, versionInboxUpdates } from "./inbox-read-status-service.js";
import type { OperatorInboxUpdateReference } from "@goatcitadel/contracts";
import type {
  ChangePlanStatus,
  OperatorInboxGroup,
  OperatorInboxItem,
  OperatorInboxResponse,
  OperatorInboxSourceCoverage,
} from "@goatcitadel/contracts";
import {
  capabilitySkillReactivationSummary,
  CITADEL_WARD_APPROVAL_KIND_PREFIX,
  DEVICE_ACCESS_APPROVAL_KIND,
  improvementReminderAt,
  isInstallWideApproval,
} from "@goatcitadel/contracts";
import { codeRunSummary, shellCommandSummary } from "./inbox-preview-text.js";
import { redactUrlForError } from "@goatcitadel/policy-engine";
import { redactLocalHomePaths } from "./user-facing-failure-text.js";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { BackupRetentionService } from "./backup-retention-service.js";
import type { DaemonRouteService } from "./daemon-route-service.js";
import type { DatabaseCutoverService } from "./database-cutover-service.js";
import type { DurableOperatorService } from "./durable-operator-service.js";
import type { ImprovementService } from "./improvement-service.js";
import type { MemoryLifecycleService } from "./memory-lifecycle-service.js";
import {
  bounded,
  buildInboxProjection,
  label,
  projectInboxBackupTrust,
  projectInboxRuntimeHealth,
  runString,
  runWorkspaceId,
  watcherString,
} from "./inbox-projection-model.js";

const SOURCE_LIMIT = 200;
const RECENT_UPDATE_DAYS = 14;
const RECENT_UPDATE_LIMIT = 50;

/** "memory.write" → "memory write", "demo.first_run" → "demo first run": readable words for a kind or tool name. */
function approvalKindWords(value: string): string {
  const words = value.split(/[._-]+/).filter(Boolean);
  return words.length ? words.join(" ") : value;
}

/** The knowledge tools whose previews (policy-engine knowledgeApprovalPreview) name one target and a title. */
const KNOWLEDGE_ACTIONS: Record<string, string> = {
  "memory.write": "Writes memory",
  "memory.upsert": "Writes memory",
  "docs.ingest": "Ingests a document",
  "embeddings.index": "Indexes documents",
  "embeddings.query": "Searches documents",
};

/**
 * "Writes memory · Operator preference: visible proof": a knowledge preview's action and its title, or its namespace
 * target when the title only repeats the tool name. Other previews' titles describe the request, so they get nothing.
 */
function knowledgeTargetSummary(record: Record<string, unknown>): string | undefined {
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const toolName = text(record.toolName);
  const action = toolName ? KNOWLEDGE_ACTIONS[toolName] : undefined;
  if (!action) return undefined;
  const title = text(record.title);
  const subject = title && title !== toolName ? title : text(record.target);
  return subject ? `${action} · ${subject}` : undefined;
}

/** A change plan's approval reads as the plan: its title and summary, linked by plan id (#496). */
function changePlanApproval(
  kind: string,
  payload: Record<string, unknown>,
  preview: Record<string, unknown>,
): { title: string; summary: string; planId?: string } | undefined {
  if (kind !== "change_plan_effect") return undefined;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const title = text(preview.title);
  const summary = text(preview.summary);
  if (!title || !summary) return undefined;
  const planId = text(payload.planId);
  return { title: bounded(title), summary: bounded(summary), ...(planId ? { planId } : {}) };
}

/** Another try at shortening a conversation reads as the question the Gateway wrote for it. */
function shorteningApproval(
  kind: string,
  preview: Record<string, unknown>,
): { title: string; summary: string } | undefined {
  if (kind !== "chat_compaction_breaker_recovery") return undefined;
  const { title, summary } = preview;
  if (typeof title !== "string" || typeof summary !== "string") return undefined;
  return { title: bounded(title), summary: bounded(summary) };
}

/** What the operator does to a skill for each runtime state a switch change can name. */
const SKILL_STATE_VERBS: ReadonlyMap<string, string> = new Map([
  ["enabled", "Turn on"],
  ["sleep", "Pause"],
  ["disabled", "Turn off"],
]);

/**
 * The words for one switch change ("Turn on skill planner") or a bulk one ("Pause 3 skills"), when its preview has
 * them: a known state, and the skill's id or a positive whole count of skills.
 */
function skillChangeTitle(preview: Record<string, unknown>, verb: string | undefined): string | undefined {
  if (!verb) return undefined;
  if (preview.action === "skill_state_set") {
    const skillId = typeof preview.skillId === "string" ? preview.skillId.trim() : "";
    return skillId ? `${verb} skill ${skillId}` : undefined;
  }
  const count = preview.skillCount;
  if (preview.action !== "skill_state_bulk_set" || typeof count !== "number" || !Number.isInteger(count) || count < 1) {
    return undefined;
  }
  return `${verb} ${count} ${count === 1 ? "skill" : "skills"}`;
}

/**
 * A skill change reads as the change: "Turn on skill planner", "Pause skill planner" or "Turn off skill planner"
 * from its preview, or "Turn on 3 skills" for a bulk change, else the preview's own title. A skill switch applies to
 * the whole install, so it says so. Approving a changed skill's files says which skill they are, by its name or id.
 */
function skillLifecycleApproval(
  kind: string,
  preview: Record<string, unknown>,
): { title?: string; summary: string } | undefined {
  if (kind !== "skill.lifecycle") return undefined;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const verb = typeof preview.state === "string" ? SKILL_STATE_VERBS.get(preview.state) : undefined;
  const title = skillChangeTitle(preview, verb) ?? text(preview.title);
  const changedSkill =
    preview.action === "skill_integrity_reactivate" ? (text(preview.skillName) ?? text(preview.skillId)) : undefined;
  return {
    ...(title ? { title: bounded(title) } : {}),
    summary: changedSkill ? bounded(capabilitySkillReactivationSummary(changedSkill)) : "Applies to every workspace.",
  };
}

/** A device type in words. A device that gave none, or an unknown one, is named without it. */
const DEVICE_TYPE_WORDS: ReadonlyMap<string, string> = new Map([
  ["mobile", "phone"],
  ["tablet", "tablet"],
  ["desktop", "desktop"],
  ["browser", "browser"],
]);

/** A device access request reads as who is asking: the name the device gave, in quotes, with its type and platform. */
function deviceAccessApproval(
  kind: string,
  preview: Record<string, unknown>,
): { title: string; summary: string } | undefined {
  if (kind !== DEVICE_ACCESS_APPROVAL_KIND) return undefined;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? bounded(value, 80) : undefined);
  const label = text(preview.deviceLabel);
  const type = typeof preview.deviceType === "string" ? DEVICE_TYPE_WORDS.get(preview.deviceType) : undefined;
  const details = [type, text(preview.platform)].filter((part) => part !== undefined).join(", ");
  const device = `${label ? `“${label}”` : "A device"}${details ? ` (${details})` : ""}`;
  return {
    title: "Allow new device access",
    summary: `${device} is asking to connect. Applies to every workspace.`,
  };
}

/** A Citadel Ward's request reads as its own title, which names the action and never holds the request's values. */
function citadelWardApproval(
  kind: string,
  preview: Record<string, unknown>,
): { title?: string; summary: string } | undefined {
  if (!kind.startsWith(CITADEL_WARD_APPROVAL_KIND_PREFIX)) return undefined;
  const title = typeof preview.title === "string" ? preview.title.trim() : "";
  return {
    ...(title ? { title: bounded(title) } : {}),
    summary: "A Citadel Ward asks you to approve this request first.",
  };
}

const SHELL_TOOLS = new Set(["shell.exec", "shell.exec_background"]);

function approvalSummaryTarget(target: string): string {
  const value = target.trim();
  if (/^\/\/[^/\\?#]*@/u.test(value)) {
    const safe = redactUrlForError(`https:${value}`);
    return safe.startsWith("https://") ? safe.slice("https:".length) : "<unparseable>";
  }
  return /^(?:https?:|[a-z][a-z\d+.-]*:\/\/)/iu.test(value) ? redactUrlForError(value) : target;
}

/** An approval row's summary, and whether it names a command or code (which an unprompted toast must not repeat). */
function approvalTargetSummary(preview: unknown, kind: string): { summary: string; namesCommand?: true } {
  const record = preview && typeof preview === "object" ? (preview as Record<string, unknown>) : {};
  const value = record.targets;
  const targets = Array.isArray(value) ? value.filter((target): target is string => typeof target === "string") : [];
  if (targets.length) {
    const summaries = targets.slice(0, 3).map(approvalSummaryTarget);
    return {
      summary: bounded(`Targets: ${summaries.join(", ")}${targets.length > 3 ? "; more in review" : ""}`),
    };
  }
  const knowledge = knowledgeTargetSummary(record);
  if (knowledge) return { summary: bounded(knowledge) };
  // A tool approval's preview (policy-engine buildApprovalPreview) names its path or target. A command shows only for the two shell tools, as its program name only; a code run as its line count. Neither shows its text.
  if (typeof record.toolName === "string") {
    if (typeof record.path === "string" && record.path.trim())
      return { summary: bounded(`Path: ${record.path.trim()}`) };
    // A URL target can carry credentials in its userinfo, path or query, so only its scheme and host are shown.
    if (typeof record.target === "string" && record.target.trim())
      return { summary: bounded(`Target: ${redactUrlForError(record.target)}`) };
  }
  // A shell approval's kind is its tool name; a preview that carries no tool name still names its command.
  const shellTool = SHELL_TOOLS.has(kind) || (typeof record.toolName === "string" && SHELL_TOOLS.has(record.toolName));
  if (shellTool && typeof record.command === "string") {
    const command = shellCommandSummary(record.command);
    if (command) return { summary: command, namesCommand: true };
  }
  if (kind === "code_mode.run" && typeof record.codePreview === "string") {
    const code = codeRunSummary(record.codePreview);
    if (code) return { summary: code, namesCommand: true };
  }
  return {
    summary: "Review the requested action and its policy reason. Target details are available in the approval record.",
  };
}

export interface InboxProjectionDependencies {
  storage: {
    systemSettings?: Pick<AsyncStorage["systemSettings"], "get" | "compareAndSet">;
    approvals: Pick<AsyncStorage["approvals"], "listPage">;
    changePlans: Pick<AsyncStorage["changePlans"], "list">;
    documentPatchProposals: Pick<AsyncStorage["documentPatchProposals"], "list">;
    capabilityProposals: Pick<AsyncStorage["capabilityProposals"], "list">;
    chatTurnTraces: Pick<AsyncStorage["chatTurnTraces"], "listActive">;
    chatSessionMeta: Pick<AsyncStorage["chatSessionMeta"], "listBySessionIds">;
    taskDeliverables: Pick<AsyncStorage["taskDeliverables"], "listRecentByWorkspace">;
    durableChildWatchers: Pick<AsyncStorage["durableChildWatchers"], "listRecentCompletedDelegations">;
    durableRuns: Pick<AsyncStorage["durableRuns"], "getRunsByIds">;
    chatDelegationRuns: Pick<AsyncStorage["chatDelegationRuns"], "listByIds">;
    chatDelegationSteps: Pick<AsyncStorage["chatDelegationSteps"], "listByIds">;
  };
  memory: Pick<MemoryLifecycleService, "listTraceMemoryCandidates">;
  memoryProposalsEnabled: () => Promise<boolean>;
  improvement: Pick<ImprovementService, "listCuratorReviewItems">;
  durable: Pick<DurableOperatorService, "listRunHistory" | "listDeadLetters" | "getRunsByIds">;
  runtimeHealth: {
    getDatabaseHealthSnapshot: DatabaseCutoverService["getHealthSnapshot"];
    getDaemonStatus: DaemonRouteService["getDaemonStatus"];
    inspectLatestBackupTrust: BackupRetentionService["inspectLatestBackupTrust"];
  };
}

const DELIVERABLE_LEADS: Record<string, string> = {
  file: "A file was added to",
  url: "A web link was added to",
  artifact: "A result was added to",
};

function deliverableUpdateSummary(type: string, taskTitle: string): string {
  const lead = DELIVERABLE_LEADS[type] ?? "Something new was added to";
  return `${lead} ‘${taskTitle}’. Open the task in Work to see it.`;
}

/** The Gateway side of Inbox's retry rule (mission-control-next `canRetryDurableRun`): admitted Chat turns are never
 * retried from Inbox, and a run out of attempts can't be. */
function isRetryableFailedRun(run: {
  workflowKey: string;
  payload: unknown;
  attemptCount?: number;
  maxAttempts?: number;
}) {
  const version = (run.payload as { version?: unknown } | null | undefined)?.version;
  const admittedChat = run.workflowKey === "chat.turn.execute" && version === "chat.turn.execute.v2";
  const { attemptCount, maxAttempts } = run;
  const exhausted =
    typeof attemptCount === "number" &&
    typeof maxAttempts === "number" &&
    Number.isSafeInteger(attemptCount) &&
    Number.isSafeInteger(maxAttempts) &&
    attemptCount >= maxAttempts;
  // Unknown attempt counts keep the run under "Recover": only a run known to be unrecoverable moves to Updates.
  return !admittedChat && !exhausted;
}

export class InboxProjectionService {
  public constructor(private readonly deps: InboxProjectionDependencies) {}

  public async getReadProjection(
    workspaceId: string,
    actor?: string,
    onSourceError?: (source: string, error: unknown) => void,
  ) {
    const projection = await this.getProjection(workspaceId, onSourceError);
    const readStatus = this.readStatusOwner();
    if (!readStatus) return { ...projection, readStatus: { scope: "unavailable" as const } };
    return readStatus.project(projection, actor);
  }
  public async acknowledgeUpdates(
    workspaceId: string,
    actor: string | undefined,
    updates: OperatorInboxUpdateReference[],
  ) {
    const projection = await this.getProjection(workspaceId);
    const readStatus = this.readStatusOwner();
    if (!readStatus) throw new Error("Inbox read storage unavailable.");
    return readStatus.acknowledge(projection, actor, updates);
  }
  /** Per-operator read state lives in system settings; without them the Inbox reports read status as unavailable. */
  private readStatusOwner(): InboxReadStatusService | undefined {
    const settings = this.deps.storage.systemSettings;
    return settings ? new InboxReadStatusService(settings) : undefined;
  }
  public async getProjection(
    workspaceId: string,
    onSourceError?: (source: string, error: unknown) => void,
  ): Promise<OperatorInboxResponse> {
    const items: OperatorInboxItem[] = [];
    const coverage: OperatorInboxSourceCoverage[] = [];
    const collect = async (
      source: string,
      groups: readonly OperatorInboxGroup[],
      read: () => Promise<{
        items: OperatorInboxItem[];
        partial?: boolean;
        state?: OperatorInboxSourceCoverage["state"];
        detail?: string;
        backupTrust?: OperatorInboxSourceCoverage["backupTrust"];
      }>,
    ) => {
      try {
        const result = await read();
        items.push(...result.items);
        coverage.push({
          source,
          state: result.state ?? (result.partial ? "partial" : "current"),
          ...(result.detail ? { detail: result.detail } : {}),
          ...(result.backupTrust ? { backupTrust: result.backupTrust } : {}),
        });
      } catch (error) {
        onSourceError?.(source, error);
        coverage.push({
          source,
          state: "unavailable",
          detail: `${groups.map(label).join(" and ")} could not be read from this owner.`,
        });
      }
    };

    await collect("approvals", ["needs_decision"], async () => {
      // Approvals that belong to no workspace (a skill switch change, a device access request) are listed in every
      // workspace's Inbox.
      const page = await this.deps.storage.approvals.listPage({
        status: "pending",
        limit: SOURCE_LIMIT,
        workspaceId,
        includeInstallWide: true,
      });
      return {
        partial: Boolean(page.nextCursor),
        items: page.items.map((approval): OperatorInboxItem => {
          const plan = changePlanApproval(approval.kind, approval.payload, approval.preview);
          const worded =
            skillLifecycleApproval(approval.kind, approval.preview) ??
            deviceAccessApproval(approval.kind, approval.preview) ??
            shorteningApproval(approval.kind, approval.preview) ??
            citadelWardApproval(approval.kind, approval.preview);
          const target = approvalTargetSummary(approval.preview, approval.kind);
          return {
            id: `approval:${approval.approvalId}`,
            kind: "approval",
            group: "needs_decision",
            title:
              plan?.title ??
              worded?.title ??
              `Review ${approvalKindWords(approval.linkage?.toolName ?? approval.kind)}`,
            summary: plan?.summary ?? worded?.summary ?? target.summary,
            ...(!plan?.summary && !worded?.summary && target.namesCommand
              ? { summaryNamesCommand: true as const }
              : {}),
            createdAt: approval.createdAt,
            expiresAt: approval.expiresAt,
            riskLevel: approval.riskLevel,
            source: {
              workspaceId,
              approvalId: approval.approvalId,
              ...(isInstallWideApproval(approval) ? { installWide: true as const } : {}),
              ...(!plan && approval.linkage?.toolName ? { toolName: approval.linkage.toolName } : {}),
              ...(plan?.planId ? { planId: plan.planId } : {}),
              ...(approval.linkage?.sessionId ? { sessionId: approval.linkage.sessionId } : {}),
              ...(approval.linkage?.turnId ? { turnId: approval.linkage.turnId } : {}),
              ...(approval.linkage?.durableRunId ? { runId: approval.linkage.durableRunId } : {}),
            },
            href: `/ops/approvals?approvalId=${encodeURIComponent(approval.approvalId)}`,
          };
        }),
      };
    });

    await collect("change_plans", ["needs_decision", "needs_attention"], async () => {
      const states: readonly ChangePlanStatus[] = [
        "awaiting_input",
        "awaiting_confirmation",
        "awaiting_approval",
        "manual_required",
        "failed",
        "rollback_failed",
      ];
      const batches = await Promise.all(
        states.map((status) => this.deps.storage.changePlans.list({ workspaceId, status, limit: SOURCE_LIMIT })),
      );
      const records = batches.flat();
      const visible = records.filter((plan) => plan.origin.workspaceId === workspaceId && states.includes(plan.status));
      // A plan waiting on an approval that is already listed is that one decision, not a second item (#496).
      const listedApprovals = new Set(
        items.flatMap((item) => (item.kind === "approval" ? [item.source.approvalId] : [])),
      );
      const waitsOnListedApproval = (plan: (typeof visible)[number]) =>
        plan.status === "awaiting_approval" &&
        plan.requiredAction?.kind === "approval" &&
        listedApprovals.has(plan.requiredAction.approvalId);
      // A manual-step or failed plan past its expiry can no longer be acted on,
      // so it leaves the Inbox and stays in change-plan history. A failed
      // rollback stays listed: the setting it touched may be half-changed.
      const checkedAt = Date.now();
      const expiredWithNothingToDo = (plan: (typeof visible)[number]) =>
        (plan.status === "manual_required" || plan.status === "failed") &&
        Boolean(plan.expiresAt) &&
        Date.parse(plan.expiresAt!) <= checkedAt;
      return {
        partial: batches.some((batch) => batch.length === SOURCE_LIMIT) || visible.length !== records.length,
        detail:
          visible.length !== records.length
            ? "Change plans without matching workspace and waiting status were omitted."
            : undefined,
        items: visible
          .filter((plan) => !waitsOnListedApproval(plan) && !expiredWithNothingToDo(plan))
          .map(
            (plan): OperatorInboxItem => ({
              id: `change_plan:${plan.planId}`,
              kind: "change_plan",
              group: ["manual_required", "failed", "rollback_failed"].includes(plan.status)
                ? "needs_attention"
                : "needs_decision",
              title: bounded(plan.title || "Review change plan"),
              summary: bounded(plan.summary || `Change plan ${label(plan.status)}.`),
              createdAt: plan.createdAt,
              updatedAt: plan.updatedAt,
              expiresAt: plan.expiresAt,
              riskLevel: plan.risk,
              source: {
                workspaceId,
                planId: plan.planId,
                planRevision: plan.revision,
                planStatus: plan.status,
                ...(plan.origin.sessionId ? { sessionId: plan.origin.sessionId } : {}),
                ...(plan.origin.turnId ? { turnId: plan.origin.turnId } : {}),
              },
              href: plan.origin.sessionId
                ? `/chat?sessionId=${encodeURIComponent(plan.origin.sessionId)}`
                : "/system/runtime",
            }),
          ),
      };
    });

    await collect("memory_proposals", ["proposals"], async () => {
      if (!(await this.deps.memoryProposalsEnabled()))
        return { items: [], state: "not_enabled" as const, detail: "Memory proposals are turned off in Settings." };
      const records = await this.deps.memory.listTraceMemoryCandidates({
        workspaceId,
        status: "proposed",
        limit: SOURCE_LIMIT,
      });
      const visible = records.filter(
        (candidate) => candidate.workspaceId === workspaceId && candidate.status === "proposed",
      );
      return {
        partial: records.length === SOURCE_LIMIT || visible.length !== records.length,
        detail:
          visible.length !== records.length
            ? "Memory proposals without matching workspace and status were omitted."
            : undefined,
        items: visible.map(
          (candidate): OperatorInboxItem => ({
            id: `memory_proposal:${candidate.candidateId}`,
            kind: "memory_proposal",
            group: "proposals",
            title: "Review memory proposal",
            summary: bounded(candidate.proposedInsight),
            createdAt: candidate.createdAt,
            updatedAt: candidate.updatedAt,
            source: { workspaceId, proposalId: candidate.candidateId },
            href: "/library/memory",
          }),
        ),
      };
    });

    await collect("document_proposals", ["proposals"], async () => {
      const records = await this.deps.storage.documentPatchProposals.list({
        workspaceId,
        state: "pending",
        limit: SOURCE_LIMIT,
      });
      const visible = records.filter(
        (proposal) => proposal.workspaceId === workspaceId && proposal.state === "pending",
      );
      return {
        partial: records.length === SOURCE_LIMIT || visible.length !== records.length,
        detail:
          visible.length !== records.length
            ? "Document proposals without matching workspace and pending state were omitted."
            : undefined,
        items: visible.map(
          (proposal): OperatorInboxItem => ({
            id: `document_proposal:${proposal.proposalId}`,
            kind: "document_proposal",
            group: "proposals",
            title: `Review ${proposal.targetKind === "personal_note" ? "note" : "artifact"} edit`,
            summary: "A proposed document patch is waiting for review. Open its diff before applying it.",
            createdAt: proposal.createdAt,
            updatedAt: proposal.updatedAt,
            source: {
              workspaceId,
              proposalId: proposal.proposalId,
              ...(proposal.sessionId ? { sessionId: proposal.sessionId } : {}),
              ...(proposal.turnId ? { turnId: proposal.turnId } : {}),
            },
            href: proposal.sessionId
              ? `/chat?sessionId=${encodeURIComponent(proposal.sessionId)}`
              : proposal.targetKind === "personal_note"
                ? "/library/notes"
                : "/library/artifacts",
          }),
        ),
      };
    });

    await collect("capability_proposals", ["proposals"], async () => {
      const records = await this.deps.storage.capabilityProposals.list(SOURCE_LIMIT);
      let unscoped = false;
      const visible = records
        .filter((proposal) => {
          const scope = proposal.payload.workspaceId;
          if (typeof scope !== "string" || !scope.trim()) {
            unscoped = true;
            return false;
          }
          return scope.trim() === workspaceId;
        })
        .filter((proposal) => ["proposed", "validating", "pending_approval"].includes(proposal.status));
      return {
        partial: records.length === SOURCE_LIMIT || unscoped,
        detail: unscoped ? "Some proposals have no workspace binding and were omitted." : undefined,
        items: visible.map(
          (proposal): OperatorInboxItem => ({
            id: `capability_proposal:${proposal.proposalId}`,
            kind: "capability_proposal",
            group: "proposals",
            title: bounded(proposal.title || "Review capability proposal"),
            summary: bounded(proposal.summary),
            createdAt: proposal.createdAt,
            updatedAt: proposal.updatedAt,
            source: { workspaceId, proposalId: proposal.proposalId },
            href: "/library?type=proposal",
          }),
        ),
      };
    });

    await collect("improvement_proposals", ["proposals"], async () => {
      const response = await this.deps.improvement.listCuratorReviewItems({ workspaceId, limit: SOURCE_LIMIT });
      const active = response.items.filter(
        (item) =>
          ["proposed", "evaluating", "ready_for_approval", "approval_pending"].includes(item.candidate.status) &&
          !improvementReminderAt(item.candidate),
      );
      return {
        partial: response.items.length === SOURCE_LIMIT,
        items: active.map(
          (item): OperatorInboxItem => ({
            id: `improvement_proposal:${item.candidate.candidateId}`,
            kind: "improvement_proposal",
            group: "proposals",
            title: "Review improvement proposal",
            summary: bounded(item.candidate.summary),
            createdAt: item.candidate.createdAt,
            updatedAt: item.candidate.updatedAt,
            source: { workspaceId, proposalId: item.candidate.candidateId },
            href: "/system/improvement",
          }),
        ),
      };
    });

    await collect("durable_runs", ["needs_attention", "updates"], async () => {
      const page = await this.deps.durable.listRunHistory({ workspaceId, limit: SOURCE_LIMIT });
      let omittedScope = false;
      // An update leaves after the same 14 days its read receipt is kept, so a read failure never comes back unread.
      const updateCutoff = new Date(Date.now() - RECENT_UPDATE_DAYS * 24 * 60 * 60 * 1000).toISOString();
      const visible = page.items.filter((run) => {
        const scope = runWorkspaceId(run);
        if (scope !== workspaceId) {
          omittedScope = true;
          return false;
        }
        return run.status === "failed" && (isRetryableFailedRun(run) || run.updatedAt >= updateCutoff);
      });
      const detail = [
        page.nextCursor
          ? "Only the most recent workspace runs were checked. Older failures may be omitted."
          : undefined,
        omittedScope ? "Runs without matching workspace scope were omitted." : undefined,
      ]
        .filter(Boolean)
        .join(" ");
      return {
        partial: Boolean(page.nextCursor) || omittedScope,
        detail: detail || undefined,
        items: visible.map(
          (run): OperatorInboxItem => ({
            id: `failed_run:${run.runId}`,
            kind: "failed_run",
            // A run Inbox can't retry (an admitted Chat turn, or one out of attempts) has nothing to decide, so it is
            // an update the operator can mark read instead of a "Recover" item that never goes away.
            ...(isRetryableFailedRun(run)
              ? { group: "needs_attention" as const, title: "Recover failed run" }
              : { group: "updates" as const, title: "Run failed" }),
            summary: bounded(
              redactLocalHomePaths(
                run.recoverySummary || run.lastError || "The run failed. Review the run before retrying.",
              ),
            ),
            createdAt: run.createdAt,
            updatedAt: run.updatedAt,
            source: { workspaceId, runId: run.runId },
            href: `/ops/runtime?runId=${encodeURIComponent(run.runId)}`,
          }),
        ),
      };
    });

    await collect("dead_letters", ["needs_attention"], async () => {
      const records = await this.deps.durable.listDeadLetters(SOURCE_LIMIT, { unresolvedOnly: true });
      const unresolved = records.filter((letter) => !letter.resolvedAt);
      const runIds = [...new Set(unresolved.map((letter) => letter.runId))];
      // One unreadable lookup (the durable kernel switched off, a damaged run row) must not hide every stopped run.
      let runs: Awaited<ReturnType<InboxProjectionDependencies["durable"]["getRunsByIds"]>> | undefined;
      let lookupFailed = false;
      try {
        runs = runIds.length > 0 ? await this.deps.durable.getRunsByIds(runIds) : undefined;
      } catch {
        lookupFailed = true;
      }
      if (lookupFailed) {
        return {
          items: [],
          partial: true,
          detail: "Stopped runs could not be matched to a workspace right now. Their records are kept.",
        };
      }
      let unscoped = false;
      const visible: OperatorInboxItem[] = [];
      for (const letter of unresolved) {
        const run = runs?.get(letter.runId);
        const runWorkspace = run ? runWorkspaceId(run) : null;
        if (!runWorkspace) {
          unscoped = true;
          continue;
        }
        if (runWorkspace !== workspaceId) continue;
        visible.push({
          id: `dead_letter:${letter.deadLetterId}`,
          kind: "dead_letter",
          group: "needs_attention",
          title: "Recover stopped run",
          summary: bounded(letter.reason),
          createdAt: letter.createdAt,
          source: { workspaceId, runId: letter.runId, deadLetterId: letter.deadLetterId },
          href: `/ops/runtime?runId=${encodeURIComponent(letter.runId)}`,
        });
      }
      return {
        items: visible,
        partial: records.length === SOURCE_LIMIT || unscoped,
        detail: unscoped
          ? "A stopped run has no workspace recorded, so no Inbox can list it. Its record is kept."
          : undefined,
      };
    });

    await collect("user_input", ["needs_decision"], async () => {
      const traces = await this.deps.storage.chatTurnTraces.listActive(SOURCE_LIMIT);
      const pending = traces.flatMap((trace) =>
        trace.pendingUserInput ? [{ trace, prompt: trace.pendingUserInput }] : [],
      );
      const sessionIds = [...new Set(pending.map(({ trace }) => trace.sessionId))];
      // An unscoped owner lookup distinguishes missing sessions from other workspaces.
      const sessions = await this.deps.storage.chatSessionMeta.listBySessionIds(sessionIds);
      let unscoped = false;
      const visible: OperatorInboxItem[] = [];
      for (const { trace, prompt } of pending) {
        const session = sessions.get(trace.sessionId);
        if (!session) {
          unscoped = true;
          continue;
        }
        if (session.workspaceId !== workspaceId) continue;
        visible.push({
          id: `user_input:${prompt.promptId}`,
          kind: "user_input",
          group: "needs_decision",
          title: bounded(prompt.title || "Answer a question"),
          summary: bounded(prompt.question),
          createdAt: trace.startedAt,
          expiresAt: prompt.expiresAt,
          source: { workspaceId, sessionId: trace.sessionId, turnId: trace.turnId, promptId: prompt.promptId },
          href: `/chat?sessionId=${encodeURIComponent(trace.sessionId)}`,
        });
      }
      return {
        items: visible,
        partial: traces.length === SOURCE_LIMIT || unscoped,
        detail: unscoped ? "Questions without a readable session scope were omitted." : undefined,
      };
    });

    await collect("background_updates", ["updates"], async () => {
      const cutoff = new Date(Date.now() - RECENT_UPDATE_DAYS * 24 * 60 * 60 * 1000).toISOString();
      const records = await this.deps.storage.taskDeliverables.listRecentByWorkspace(
        workspaceId,
        cutoff,
        RECENT_UPDATE_LIMIT + 1,
      );
      const visible = records.filter((record) => record.workspaceId === workspaceId && record.createdAt >= cutoff);
      const incomplete = records.length > RECENT_UPDATE_LIMIT || visible.length !== records.length;
      return {
        items: visible.slice(0, RECENT_UPDATE_LIMIT).map(
          (deliverable): OperatorInboxItem => ({
            id: `task_deliverable:${deliverable.deliverableId}`,
            kind: "task_deliverable",
            group: "updates",
            title: bounded(deliverable.title || "Task deliverable"),
            summary: deliverableUpdateSummary(deliverable.deliverableType, bounded(deliverable.taskTitle || "a task")),
            createdAt: deliverable.createdAt,
            source: { workspaceId, taskId: deliverable.taskId, deliverableId: deliverable.deliverableId },
            // Cockpit owns the task board natively (`/work/kanban`); Classic is reachable through its own shell switch.
            href: `/work/kanban?taskId=${encodeURIComponent(deliverable.taskId)}`,
          }),
        ),
        state: incomplete ? ("partial" as const) : ("limited" as const),
        detail: incomplete
          ? "Recent task deliverables are bounded or some records lacked matching scope."
          : "Only recent task deliverables are shown.",
      };
    });

    await collect("completed_background_runs", ["updates"], async () => {
      const cutoff = new Date(Date.now() - RECENT_UPDATE_DAYS * 24 * 60 * 60 * 1000).toISOString();
      const candidates = await this.deps.storage.durableChildWatchers.listRecentCompletedDelegations(
        workspaceId,
        cutoff,
        RECENT_UPDATE_LIMIT + 1,
      );
      const runs = await this.deps.storage.durableRuns.getRunsByIds(
        candidates.flatMap(({ watcher }) => [watcher.parentRunId, watcher.childRunId]),
      );
      const sessionIds = [
        ...new Set(
          candidates
            .flatMap(({ watcher }) => [runs.get(watcher.parentRunId), runs.get(watcher.childRunId)])
            .flatMap((run) => (run ? [runString(run, "sessionId")].filter((id): id is string => Boolean(id)) : [])),
        ),
      ];
      const sessions = await this.deps.storage.chatSessionMeta.listBySessionIds(sessionIds, workspaceId);
      const scopedCandidates = [];
      let unverified = false;
      for (const { watcher, finishedAt } of candidates) {
        const parent = runs.get(watcher.parentRunId);
        const child = runs.get(watcher.childRunId);
        if (!parent || !child) {
          unverified = true;
          continue;
        }
        const parentSessionId = runString(parent, "sessionId");
        const childSessionId = runString(child, "sessionId");
        const childTurnId = runString(child, "turnId");
        const delegationRunId = watcherString(watcher.metadata, "delegationRunId");
        const stepId = watcherString(watcher.metadata, "stepId");
        if (
          watcher.source !== "chat_delegation" ||
          parent.workflowKey !== "chat.turn.execute" ||
          child.workflowKey !== "chat.turn.execute" ||
          child.status !== "completed" ||
          child.finishedAt !== finishedAt ||
          finishedAt < cutoff ||
          !parentSessionId ||
          !childSessionId ||
          !childTurnId ||
          !delegationRunId ||
          !stepId ||
          watcherString(watcher.metadata, "childSessionId") !== childSessionId ||
          watcherString(watcher.metadata, "childTurnId") !== childTurnId ||
          !runWorkspaceId(parent) ||
          !runWorkspaceId(child)
        ) {
          unverified = true;
          continue;
        }
        if (runWorkspaceId(parent) !== workspaceId || runWorkspaceId(child) !== workspaceId) continue;
        const parentSession = sessions.get(parentSessionId);
        const childSession = sessions.get(childSessionId);
        if (!parentSession || !childSession) {
          unverified = true;
          continue;
        }
        if (parentSession.workspaceId !== workspaceId || childSession.workspaceId !== workspaceId) continue;
        scopedCandidates.push({
          watcher,
          finishedAt,
          parent,
          child,
          parentSessionId,
          childSessionId,
          childTurnId,
          delegationRunId,
          stepId,
        });
      }
      const delegationIds = [...new Set(scopedCandidates.map(({ delegationRunId }) => delegationRunId))];
      const stepIds = [...new Set(scopedCandidates.map(({ stepId }) => stepId))];
      const [delegations, steps] = await Promise.all([
        this.deps.storage.chatDelegationRuns.listByIds(delegationIds),
        this.deps.storage.chatDelegationSteps.listByIds(stepIds),
      ]);
      const visible: OperatorInboxItem[] = [];
      for (const {
        watcher,
        finishedAt,
        parent,
        child,
        parentSessionId,
        childSessionId,
        childTurnId,
        delegationRunId,
        stepId,
      } of scopedCandidates) {
        const delegationRun = delegations.get(delegationRunId);
        const step = steps.get(stepId);
        if (
          !delegationRun ||
          !step ||
          delegationRun.sessionId !== parentSessionId ||
          delegationRun.parentRunId !== parent.runId ||
          step.runId !== delegationRunId ||
          step.durableRunId !== child.runId ||
          step.childSessionId !== childSessionId ||
          step.childTurnId !== childTurnId
        ) {
          unverified = true;
          continue;
        }
        visible.push({
          id: `completed_background_run:${watcher.watcherId}`,
          kind: "completed_background_run",
          group: "updates",
          title: "Background run completed",
          summary:
            "A watched Chat child run reached completed status. Open the run to inspect its output and delegation outcome.",
          createdAt: finishedAt,
          source: { workspaceId, runId: child.runId },
          href: `/ops/runtime?runId=${encodeURIComponent(child.runId)}`,
        });
      }
      return {
        items: visible.slice(0, RECENT_UPDATE_LIMIT),
        state: candidates.length > RECENT_UPDATE_LIMIT || unverified ? ("partial" as const) : ("limited" as const),
        detail:
          candidates.length > RECENT_UPDATE_LIMIT || unverified
            ? "Recent completed Chat delegations are bounded or some records could not be scoped. Other background sources are not projected."
            : "Only recent completed Chat delegations are shown; other background sources are not projected.",
      };
    });

    await collect("runtime_health", ["needs_attention"], async () => {
      const [database, daemon] = await Promise.all([
        this.deps.runtimeHealth.getDatabaseHealthSnapshot(),
        this.deps.runtimeHealth.getDaemonStatus(),
      ]);
      return projectInboxRuntimeHealth(workspaceId, database, daemon, new Date().toISOString());
    });

    await collect("backup_trust", ["needs_attention"], async () => {
      // BackupRetentionService owns the cache, so each read is cheap until the backup changes.
      const inspection = await this.deps.runtimeHealth.inspectLatestBackupTrust();
      return projectInboxBackupTrust(workspaceId, inspection, inspection?.cached === true, Date.now());
    });

    return versionInboxUpdates(buildInboxProjection(workspaceId, items, coverage, new Date().toISOString()));
  }
}
