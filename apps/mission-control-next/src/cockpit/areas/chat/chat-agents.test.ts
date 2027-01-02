import { describe, expect, it } from "vitest";
import type { ChatThreadTurnRecord, ChatTurnAgent } from "@goatcitadel/contracts";
import { agentRecord } from "../agents/agents.test-support";
import { agentChanges } from "./chat-agent-changes";
import { groupAgents } from "./chat-agents";

describe("groupAgents", () => {
  const agents = ["a", "b", "c"].map((agentId) => agentRecord({ agentId, name: `Agent-${agentId}` }));
  const shape = (...args: Parameters<typeof groupAgents>) =>
    groupAgents(...args).map(({ label, agents: found }) => [label, ...found.map((agent) => agent.agentId)]);

  it("puts a project's agents first, in the project's order, and skips those that can't be used", () => {
    const archived = agentRecord({ agentId: "old", lifecycleStatus: "archived" });
    const project = { name: "Site", preferredAgentIds: ["c", "gone", "old", "a"] };
    expect(shape([...agents, archived], project, "")).toEqual([
      ["Preferred in Site", "c", "a"],
      ["Other agents", "b"],
    ]);
    expect(shape(agents, project, "agent-b")).toEqual([["Agents", "b"]]);
    expect(shape(agents, { name: "Site" }, "")).toEqual([["Agents", "a", "b", "c"]]);
    expect(shape(agents, undefined, "zzz")).toEqual([]);
  });
});

describe("agentChanges", () => {
  const turns = (...agents: Array<ChatTurnAgent | null | undefined>) =>
    agents.map((agent, index) => ({ turnId: String(index), agent }) as ChatThreadTurnRecord);
  const qa = { agentId: "qa", name: "QA" };

  it("says where the agent changes, by the name it has now", () => {
    expect([...agentChanges(turns(null, qa, qa, { agentId: "gone" }, null, null))]).toEqual([
      ["1", "QA answers from here"],
      ["3", "An agent you deleted answers from here"],
      ["4", "No agent from here"],
    ]);
    expect([...agentChanges(turns(qa))]).toEqual([["0", "QA answers from here"]]);
  });

  it("says nothing about a message whose agent isn't known yet, or about earlier messages it can't see", () => {
    expect([...agentChanges(turns(qa, undefined, qa, undefined))]).toEqual([["0", "QA answers from here"]]);
    expect([...agentChanges(turns(undefined, undefined))]).toEqual([]);
    expect([...agentChanges(turns(qa, null), true)]).toEqual([["1", "No agent from here"]]);
  });
});
