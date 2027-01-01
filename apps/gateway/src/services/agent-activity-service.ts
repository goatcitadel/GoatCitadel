import {
  AGENT_RUN_ENDED_STATUSES,
  NotFoundError,
  ValidationError,
  type AgentActivityPage,
  type AgentActivityQuery,
  type AgentProfileRecord,
  type AgentRun,
  type AgentRunDetail,
  type AgentRunRatingInput,
  type AgentRunToolCall,
  type ApprovalStatus,
  type ChatToolRunRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage, StoredAgentRun } from "@goatcitadel/storage";
import { toToolCall } from "./agent-test-outcome.js";

export interface AgentActivityServiceDependencies {
  storage: Pick<AsyncStorage, "agentActivity" | "agentProfiles" | "agentTests" | "approvals" | "chatToolRuns">;
  normalizeWorkspaceId(workspaceId?: string): string;
}

/** What agents worked on, read from saved records, and what a person thought of it. */
export class AgentActivityService {
  public constructor(private readonly deps: AgentActivityServiceDependencies) {}

  public async list({ after, workspaceId, ...only }: AgentActivityQuery): Promise<AgentActivityPage> {
    if (only.from && only.to && only.from >= only.to)
      throw new ValidationError({ field: "to", message: "The end must be later than the start." });
    // Saved times are in UTC, and are compared as text.
    const utc = (value: string | undefined) => value && new Date(value).toISOString();
    const workspace = this.deps.normalizeWorkspaceId(workspaceId);
    const filter = { ...only, from: utc(only.from), to: utc(only.to), workspaceId: workspace };
    const { agentActivity } = this.deps.storage;
    const [{ items, next }, first] = await Promise.all([
      agentActivity.list(filter, 50, after),
      after === undefined
        ? Promise.all([agentActivity.readTotals(filter), agentActivity.readOptions(workspace)])
        : undefined,
    ]);
    const agents = await this.findAgents([
      ...items.map(({ agentId }) => agentId),
      ...(first?.[1].agents.map(({ agentId }) => agentId) ?? []),
    ]);
    return {
      items: items.map((run) => toPublic(run, agents.get(run.agentId))),
      ...(next ? { next } : {}),
      ...(first
        ? {
            totals: first[0],
            options: {
              models: first[1].models,
              agents: first[1].agents
                .map(({ agentId, roleId }) => ({
                  agentId,
                  name: agents.get(agentId)?.name ?? `${roleId} (deleted)`,
                }))
                .sort((a, b) => a.name.localeCompare(b.name)),
            },
          }
        : {}),
    };
  }

  public async get(workspaceId: string | undefined, executionId: string): Promise<AgentRunDetail> {
    const { request, error, ...run } = await this.deps.storage.agentActivity.get(
      this.deps.normalizeWorkspaceId(workspaceId),
      executionId,
    );
    const [agents, skills, tools] = await Promise.all([
      this.findAgents([run.agentId]),
      run.workTurnId ? this.deps.storage.agentTests.findSkills(run.workTurnId) : [],
      this.readTools(run),
    ]);
    return {
      ...toPublic(run, agents.get(run.agentId)),
      ...(request ? { request } : {}),
      // A run that waits for approval has that saved as its failure until it goes on.
      ...(error && AGENT_RUN_ENDED_STATUSES.includes(run.status) ? { error } : {}),
      skills,
      tools,
    };
  }

  public async rate(
    workspaceId: string | undefined,
    executionId: string,
    { rating, note }: AgentRunRatingInput,
    actorId: string | undefined,
    committed: () => void,
  ): Promise<AgentRunDetail> {
    await this.deps.storage.agentActivity.rate(this.deps.normalizeWorkspaceId(workspaceId), executionId, rating, {
      ...(note ? { note } : {}),
      ...(actorId ? { actorId } : {}),
    });
    committed();
    return await this.get(workspaceId, executionId);
  }

  private async findAgents(agentIds: string[]): Promise<Map<string, AgentProfileRecord>> {
    const found = await Promise.all(
      [...new Set(agentIds)].map((agentId) => this.deps.storage.agentProfiles.find(agentId)),
    );
    return new Map(found.flatMap((agent) => (agent ? [[agent.agentId, agent] as const] : [])));
  }

  private async readTools(run: StoredAgentRun): Promise<AgentRunToolCall[]> {
    const { chatToolRuns } = this.deps.storage;
    const isWorker = run.origin === "delegated";
    const calls = isWorker
      ? run.workSessionId
        ? await chatToolRuns.listBySession(run.workSessionId, Math.max(1, run.toolCalls))
        : []
      : run.workTurnId
        ? await chatToolRuns.listByTurn(run.workTurnId)
        : [];
    const inOrder = [...calls].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const decisions = new Map<string, ApprovalStatus>();
    for (const approvalId of new Set(inOrder.flatMap((call) => (call.approvalId ? [call.approvalId] : [])))) {
      const status = await this.findDecision(approvalId);
      if (status) decisions.set(approvalId, status);
    }
    const ended = AGENT_RUN_ENDED_STATUSES.includes(run.status);
    return inOrder.map((call) => describe(call, call.approvalId ? decisions.get(call.approvalId) : undefined, ended));
  }

  private async findDecision(approvalId: string): Promise<ApprovalStatus | undefined> {
    try {
      return (await this.deps.storage.approvals.get(approvalId)).status;
    } catch (error) {
      if (error instanceof NotFoundError) return undefined;
      throw error;
    }
  }
}

function describe(call: ChatToolRunRecord, approval: ApprovalStatus | undefined, ended: boolean): AgentRunToolCall {
  const decided = approval ? { approval } : {};
  if (!ended && call.status === "approval_required")
    return {
      toolName: call.toolName,
      status: "waiting",
      ...decided,
      ...(call.approvalId && approval === "pending" ? { approvalId: call.approvalId } : {}),
    };
  if (!ended && call.status === "started") return { toolName: call.toolName, status: "running" };
  return { ...toToolCall(call), ...decided };
}

function toPublic(
  { workSessionId: _workSessionId, workTurnId: _workTurnId, sessionId, ...run }: StoredAgentRun,
  agent: AgentProfileRecord | undefined,
): AgentRun {
  return {
    ...run,
    // A test's chat is hidden. It opens as a test instead.
    ...(run.origin === "test" ? {} : { sessionId }),
    ...(agent
      ? {
          agentName: agent.name,
          isBuiltin: agent.isBuiltin,
          ...(agent.appearance ? { appearance: agent.appearance } : {}),
        }
      : {}),
  };
}
