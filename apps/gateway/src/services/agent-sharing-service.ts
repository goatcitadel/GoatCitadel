import type {
  AgentDraftInput,
  AgentDraftSuggestion,
  AgentFile,
  AgentFileReview,
  AgentProfileRecord,
} from "@goatcitadel/contracts";
import { draftAgent } from "./agent-draft-service.js";
import { exportAgentFile, reviewAgentFile, type AgentFileSources } from "./agent-file-service.js";

export interface AgentSharingDependencies extends Omit<AgentFileSources, "profiles"> {
  profiles: AgentFileSources["profiles"] & { get(agentId: string): Promise<AgentProfileRecord> };
  normalizeWorkspaceId: (workspaceId?: string) => string;
  complete: Parameters<typeof draftAgent>[1]["complete"];
}

/** Agents that leave as a file, and suggestions for new ones. None of this saves an agent. */
export class AgentSharingService {
  public constructor(private readonly deps: AgentSharingDependencies) {}

  public async exportAgent(agentId: string): Promise<AgentFile> {
    return exportAgentFile(await this.deps.profiles.get(agentId));
  }

  public async reviewFile(content: string): Promise<AgentFileReview> {
    return await reviewAgentFile(content, this.deps);
  }

  public async draft(input: AgentDraftInput, signal?: AbortSignal): Promise<AgentDraftSuggestion> {
    const workspaceId = this.deps.normalizeWorkspaceId(input.workspaceId);
    return await draftAgent({ ...input, workspaceId }, this.deps, signal);
  }
}
