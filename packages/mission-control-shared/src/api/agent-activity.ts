import type { AgentActivityPage, AgentRunDetail, AgentRunRatingInput, AgentRunStatus } from "@goatcitadel/contracts";
import { request } from "./client-core.js";

const BASE = "/api/v1/agent-activity";

/** A run's ID is its kind and the record it came from. The Gateway refuses a colon in an address. */
function one(workspaceId: string, executionId: string, part = ""): string {
  const split = executionId.indexOf(":");
  return `${BASE}/${executionId.slice(0, split)}/${encodeURIComponent(executionId.slice(split + 1))}${part}?${new URLSearchParams({ workspaceId })}`;
}

export interface AgentActivityFilters {
  agentId?: string;
  projectId?: string;
  model?: string;
  status?: AgentRunStatus;
  from?: string;
  to?: string;
  tests?: boolean;
}

export async function fetchAgentActivity(
  workspaceId: string,
  { tests, ...filters }: AgentActivityFilters,
  { after, signal }: { after?: string; signal?: AbortSignal } = {},
): Promise<AgentActivityPage> {
  const query = new URLSearchParams({ workspaceId, ...(tests ? { tests: "true" } : {}), ...(after ? { after } : {}) });
  for (const [name, value] of Object.entries(filters)) if (value) query.set(name, value);
  return request(`${BASE}?${query}`, { signal });
}

export async function fetchAgentRun(
  workspaceId: string,
  executionId: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<AgentRunDetail> {
  return request(one(workspaceId, executionId), { signal });
}

export async function rateAgentRun(
  workspaceId: string,
  executionId: string,
  input: AgentRunRatingInput,
): Promise<AgentRunDetail> {
  return request(one(workspaceId, executionId, "/rating"), { method: "PUT", body: JSON.stringify(input) });
}
