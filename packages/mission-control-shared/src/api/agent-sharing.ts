import type { AgentDraftInput, AgentDraftSuggestion, AgentFile, AgentFileReview } from "@goatcitadel/contracts";
import { request } from "./client-core.js";

const BASE = "/api/v1/agents";

/** The saved agent as a file. The Gateway refuses it when a setting holds a credential. */
export async function exportAgent(agentId: string): Promise<AgentFile> {
  return request(`${BASE}/${encodeURIComponent(agentId)}/export`);
}

/** Checks a file's text and says what it would become. Nothing is saved. */
export async function reviewAgentFile(content: string): Promise<AgentFileReview> {
  return request(`${BASE}/import/review`, { method: "POST", body: JSON.stringify({ content }) });
}

/** One model call. Nothing is saved. */
export async function draftAgent(
  input: AgentDraftInput,
  { signal }: { signal?: AbortSignal } = {},
): Promise<AgentDraftSuggestion> {
  return request(`${BASE}/draft`, { method: "POST", body: JSON.stringify(input), signal });
}
