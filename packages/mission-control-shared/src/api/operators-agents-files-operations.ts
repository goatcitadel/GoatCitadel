import type { FileTemplate } from "./operators-agents-files.js";
import type {
  AgentProfileArchiveInput,
  AgentProfileCreateInput,
  AgentProfileDuplicateInput,
  AgentProfileRecord,
  AgentProfileUpdateInput,
  AgentNotePage,
  AgentRevisionPage,
  AgentRevisionRecord,
  AgentRuntimePreview,
} from "@goatcitadel/contracts";

import type { OperatorsResponse } from "./types.js";

import { request } from "./client-core.js";
import { uploadHashHeaders } from "./upload-hash.js";

export async function fetchOperators(): Promise<OperatorsResponse> {
  return request<OperatorsResponse>("/api/v1/operators");
}

export async function fetchAgent(agentId: string): Promise<AgentProfileRecord> {
  return request<AgentProfileRecord>(`/api/v1/agents/${encodeURIComponent(agentId)}`);
}

export async function createAgentProfile(input: AgentProfileCreateInput): Promise<AgentProfileRecord> {
  return request<AgentProfileRecord>("/api/v1/agents", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateAgentProfile(agentId: string, input: AgentProfileUpdateInput): Promise<AgentProfileRecord> {
  return request<AgentProfileRecord>(`/api/v1/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function duplicateAgentProfile(
  agentId: string,
  input: AgentProfileDuplicateInput,
): Promise<AgentProfileRecord> {
  return request<AgentProfileRecord>(`/api/v1/agents/${encodeURIComponent(agentId)}/duplicate`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** What a new message would get from the saved agent now, and the settings that don't apply, with why. */
export async function fetchAgentRuntimePreview(
  agentId: string,
  options: { signal?: AbortSignal } = {},
): Promise<AgentRuntimePreview> {
  return request<AgentRuntimePreview>(`/api/v1/agents/${encodeURIComponent(agentId)}/effective`, options);
}

/** What one agent saved for itself in a workspace, newest first, a page at a time. */
export async function fetchAgentNotes(
  agentId: string,
  workspaceId: string,
  { before, signal }: { before?: string; signal?: AbortSignal } = {},
): Promise<AgentNotePage> {
  const query = new URLSearchParams({ workspaceId, ...(before ? { before } : {}) });
  return request<AgentNotePage>(`/api/v1/agents/${encodeURIComponent(agentId)}/notes?${query}`, { signal });
}

export async function deleteAgentNote(agentId: string, workspaceId: string, noteId: string): Promise<void> {
  const query = new URLSearchParams({ workspaceId });
  await request(`/api/v1/agents/${encodeURIComponent(agentId)}/notes/${encodeURIComponent(noteId)}?${query}`, {
    method: "DELETE",
  });
}

export async function fetchAgentRevisions(
  agentId: string,
  options: { before?: number; limit?: number; signal?: AbortSignal } = {},
): Promise<AgentRevisionPage> {
  const query = new URLSearchParams({ limit: String(options.limit ?? 50) });
  if (options.before !== undefined) query.set("before", String(options.before));
  return request<AgentRevisionPage>(`/api/v1/agents/${encodeURIComponent(agentId)}/revisions?${query}`, {
    signal: options.signal,
  });
}

export async function fetchAgentRevision(
  agentId: string,
  revision: number,
  options: { signal?: AbortSignal } = {},
): Promise<AgentRevisionRecord> {
  return request<AgentRevisionRecord>(`/api/v1/agents/${encodeURIComponent(agentId)}/revisions/${revision}`, options);
}

/** Puts an earlier version back as a new one. Refused when the agent changed since `expectedUpdatedAt`. */
export async function restoreAgentRevision(
  agentId: string,
  revision: number,
  expectedUpdatedAt: string,
): Promise<AgentProfileRecord> {
  return request<AgentProfileRecord>(`/api/v1/agents/${encodeURIComponent(agentId)}/revisions/${revision}/restore`, {
    method: "POST",
    body: JSON.stringify({ expectedUpdatedAt }),
  });
}

export async function archiveAgentProfile(
  agentId: string,
  input?: AgentProfileArchiveInput,
): Promise<AgentProfileRecord> {
  return request<AgentProfileRecord>(`/api/v1/agents/${encodeURIComponent(agentId)}/archive`, {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  });
}

export async function restoreAgentProfile(agentId: string): Promise<AgentProfileRecord> {
  return request<AgentProfileRecord>(`/api/v1/agents/${encodeURIComponent(agentId)}/restore`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function hardDeleteAgentProfile(
  agentId: string,
): Promise<{ deleted: boolean; agentId: string; mode: "hard" }> {
  return request<{ deleted: boolean; agentId: string; mode: "hard" }>(
    `/api/v1/agents/${encodeURIComponent(agentId)}?mode=hard`,
    {
      method: "DELETE",
      body: JSON.stringify({}),
    },
  );
}

export async function fetchPathSuggestions(root = ".", limit = 150): Promise<{ items: string[] }> {
  return request<{ items: string[] }>(
    `/api/v1/files/path-suggestions?root=${encodeURIComponent(root)}&limit=${Math.max(1, Math.min(limit, 500))}`,
  );
}

export async function fetchFileTemplates(): Promise<{ items: FileTemplate[] }> {
  return request<{ items: FileTemplate[] }>("/api/v1/files/templates");
}

export async function createFileFromTemplate(
  templateId: string,
  targetPath?: string,
  scope?: { citadelId?: string; workspaceId?: string },
): Promise<{ relativePath: string; fullPath: string; bytes: number }> {
  return request<{ relativePath: string; fullPath: string; bytes: number }>(
    `/api/v1/files/templates/${encodeURIComponent(templateId)}/create`,
    {
      method: "POST",
      body: JSON.stringify({ targetPath, ...scope }),
    },
  );
}

/**
 * Uploads UTF-8 text as a raw byte stream, so neither the browser nor the Gateway builds a JSON copy of a large file.
 * The Gateway verifies `X-Content-SHA256` when it is sent (see {@link uploadHashHeaders}).
 */
export async function uploadFile(
  relativePath: string,
  content: string | Blob,
  options: { expectAbsent?: boolean } = {},
): Promise<{ relativePath: string; fullPath: string; bytes: number }> {
  const body = typeof content === "string" ? new Blob([content], { type: "text/plain;charset=utf-8" }) : content;
  const query = new URLSearchParams({ relativePath });
  if (options.expectAbsent) query.set("expectAbsent", "true");
  return request<{ relativePath: string; fullPath: string; bytes: number }>(
    `/api/v1/files/upload?${query.toString()}`,
    {
      method: "POST",
      body,
      ...(await uploadHashHeaders(body)),
    },
  );
}
