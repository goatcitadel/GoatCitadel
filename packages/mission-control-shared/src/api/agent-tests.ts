import type {
  AgentTestCase,
  AgentTestCaseInput,
  AgentTestCasePage,
  AgentTestEstimate,
  AgentTestEstimateInput,
  AgentTestOpinionInput,
  AgentTestReviewInput,
  AgentTestRun,
  AgentTestRunInput,
  AgentTestRunSummary,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

const BASE = "/api/v1/agent-tests";
const one = (runId: string) => `${BASE}/${encodeURIComponent(runId)}`;
const inWorkspace = (workspaceId: string, more: Record<string, string> = {}) =>
  `?${new URLSearchParams({ workspaceId, ...more })}`;
const post = <T>(url: string, input?: object) =>
  request<T>(url, { method: "POST", ...(input ? { body: JSON.stringify(input) } : {}) });

interface ReadOptions {
  signal?: AbortSignal;
}

export async function fetchAgentTests(
  workspaceId: string,
  { signal }: ReadOptions = {},
): Promise<{ items: AgentTestRunSummary[] }> {
  return request(`${BASE}${inWorkspace(workspaceId)}`, { signal });
}

export async function fetchAgentTest(runId: string, { signal }: ReadOptions = {}): Promise<AgentTestRun> {
  return request(one(runId), { signal });
}

export async function startAgentTest(input: AgentTestRunInput): Promise<AgentTestRun> {
  return post(BASE, input);
}

export async function stopAgentTest(runId: string): Promise<AgentTestRun> {
  return post(`${one(runId)}/stop`);
}

export async function deleteAgentTest(runId: string): Promise<{ deleted: true }> {
  return request(one(runId), { method: "DELETE" });
}

/** Empty scores show who wrote which answer without scoring. */
export async function reviewAgentTest(runId: string, input: AgentTestReviewInput): Promise<AgentTestRun> {
  return post(`${one(runId)}/reviews`, input);
}

export async function askAgentTestOpinion(runId: string, input: AgentTestOpinionInput): Promise<AgentTestRun> {
  return post(`${one(runId)}/opinion`, input);
}

export async function estimateAgentTest(input: AgentTestEstimateInput): Promise<AgentTestEstimate> {
  return post(`${BASE}/estimate`, input);
}

export async function fetchAgentTestCases(
  workspaceId: string,
  { after, signal }: ReadOptions & { after?: string } = {},
): Promise<AgentTestCasePage> {
  return request(`${BASE}/cases${inWorkspace(workspaceId, after ? { after } : {})}`, { signal });
}

export async function saveAgentTestCase(input: AgentTestCaseInput): Promise<AgentTestCase> {
  return post(`${BASE}/cases`, input);
}

export async function deleteAgentTestCase(caseId: string): Promise<{ deleted: true }> {
  return request(`${BASE}/cases/${encodeURIComponent(caseId)}`, { method: "DELETE" });
}
