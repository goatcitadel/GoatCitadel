import { queryKeys, type TopicKey } from "../../data/query-keys";

const one = (agentId: string): TopicKey => [...queryKeys.agentsAll(), "one", agentId];

/** The Agents area's reads. They are kept here, and not in `data/query-keys.ts`, so that no other page loads them. */
export const agentKeys = {
  list: (): TopicKey => [...queryKeys.agentsAll(), "list"],
  one,
  effective: (agentId: string): TopicKey => [...one(agentId), "effective"],
  notes: (agentId: string, workspaceId: string): TopicKey => [...one(agentId), "notes", workspaceId],
  revisions: (agentId: string): TopicKey => [...one(agentId), "revisions"],
  /** A saved version never changes. */
  revision: (agentId: string, revision: number): TopicKey => [...one(agentId), "revision", revision],
};
