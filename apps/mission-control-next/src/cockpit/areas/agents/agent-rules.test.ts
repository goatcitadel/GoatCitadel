import { describe, expect, it } from "vitest";
import type { CapabilityToolGroupItem } from "@goatcitadel/contracts";
import { draftFromAgent, settingsFromDraft } from "./agent-draft";
import { compareSettings, describeSettings, type FactNames } from "./agent-settings-diff";
import {
  agentLook,
  agentStatus,
  DEFAULT_LIST_VIEW,
  describeSkills,
  describeUse,
  modelProblem,
  selectAgents,
} from "./agent-view";
import { agentRecord } from "./agents.test-support";
import { effectiveGroup, effectiveServices, effectiveSkills, foldWithheld, matchesTool } from "./tool-patterns";

describe("agent list rules", () => {
  it("shows real runs, and never calls earlier work unused", () => {
    expect(describeUse(agentRecord({ runCount: 3 }))).toBe("3 runs");
    expect(describeUse(agentRecord({ runCount: 0, sessionCount: 2 }))).toBe("Used in earlier work");
    expect(describeUse(agentRecord({ runCount: 0 }))).toBe("Not used yet");
  });

  it("calls a model unavailable only on what the Gateway reported", () => {
    const model = { providerId: "p", model: "m" };
    type Providers = NonNullable<Parameters<typeof modelProblem>[1]>;
    const provider = (status: string) => [{ providerId: "p", authReadiness: { status } }] as unknown as Providers;
    expect(modelProblem(model, undefined)).toBeUndefined();
    expect(modelProblem(undefined, [])).toBeUndefined();
    expect(modelProblem(model, [])).toContain("isn't set up");
    expect(modelProblem(model, provider("missing"))).toContain("sign-in");
    expect(modelProblem(model, provider("ready"))).toBeUndefined();
    expect(agentStatus(agentRecord(), { label: "Model unavailable" }).label).toBe("Model unavailable");
    expect(agentStatus(agentRecord({ activeSessions: 1 }), { label: "Model unavailable" }).label).toBe("Running");
  });

  it("searches names and tasks, filters and sorts", () => {
    const agents = [
      agentRecord({ agentId: "b", name: "Beta", lastRunAt: "2026-12-29T00:00:00.000Z" }),
      agentRecord({ agentId: "a", name: "Alpha", isBuiltin: true, summary: "Finds bugs" }),
      agentRecord({ agentId: "c", name: "Gone", lifecycleStatus: "archived" }),
    ];
    const ids = (change: Partial<typeof DEFAULT_LIST_VIEW>) =>
      selectAgents(agents, { ...DEFAULT_LIST_VIEW, ...change }).map((agent) => agent.agentId);
    expect(ids({})).toEqual(["b", "a"]);
    expect(selectAgents([agents[1]!, agentRecord({ agentId: "z", name: "Zed" })], DEFAULT_LIST_VIEW)[0]?.agentId).toBe(
      "z",
    );
    expect(ids({ sort: "name" })).toEqual(["a", "b"]);
    expect(ids({ search: "BUGS" })).toEqual(["a"]);
    expect(ids({ filter: "custom" })).toEqual(["b"]);
    expect(ids({ archived: true })).toEqual(["c"]);
  });

  it("gives built-in roles their own look and keeps a chosen part", () => {
    expect(agentLook(agentRecord({ roleId: "qa", isBuiltin: true }))).toEqual({ icon: "flask", tint: "violet" });
    expect(agentLook(agentRecord({ roleId: "qa" }))).toEqual({ icon: "bot", tint: "slate" });
    expect(agentLook(agentRecord({ appearance: { tint: "plum" } }))).toEqual({ icon: "bot", tint: "plum" });
  });

  it("describes skills by what the agent may use", () => {
    const skills = (value: object) => describeSkills(agentRecord({ access: { skills: value as never } }));
    expect(describeSkills(agentRecord())).toBe("All your skills");
    expect(skills({ mode: "only", ids: ["a"], always: [] })).toBe("1 skill");
    expect(skills({ mode: "only", ids: [], always: [] })).toBe("No skills");
  });
});

describe("what is in effect", () => {
  const tool = (toolName: string, change: object = {}) => ({ toolName, asks: "runs_freely", ...change });
  const group = (change: object = {}) =>
    ({
      groupId: "git",
      label: "Git",
      state: "on",
      tools: [tool("git.status"), tool("git.push", { asks: "asks_first" })],
      ...change,
    }) as unknown as CapabilityToolGroupItem;
  const limits = (change: object) => ({ source: "agent", ...change }) as never;

  it("matches patterns the way the tool policy does", () => {
    expect(matchesTool("git.*", "git.push")).toBe(true);
    expect(matchesTool("git.*", "gitxpush")).toBe(false);
    expect(matchesTool("git", "git.push")).toBe(false);
  });

  it("narrows a group and never widens one that is off", () => {
    expect(effectiveGroup(group({ state: "off" }), limits({ allow: ["git.*"] }))).toMatchObject({ state: "no" });
    expect(effectiveGroup(group(), limits({ allow: ["fs.*"] }))).toMatchObject({
      state: "no",
      note: "Not for this agent",
    });
    expect(effectiveGroup(group(), limits({ deny: ["git.push"] }))).toMatchObject({
      state: "yes",
      note: "1 of 2 tools",
    });
    expect(effectiveGroup(group(), undefined)).toMatchObject({ state: "asks", note: "Asks you first for some" });
    expect(effectiveGroup(group(), limits({ alwaysAsk: ["git.*"] }))).toMatchObject({ note: "Asks you first" });
  });

  it("folds what the agent never gets into one line, and keeps a single one as it is", () => {
    const gone = (id: string) => ({ id, label: id, state: "no" as const, note: "Not for this agent" });
    const kept = { id: "git", label: "Git", state: "yes" as const };
    expect(foldWithheld([gone("a"), kept])).toHaveLength(2);
    expect(foldWithheld([gone("a"), kept, gone("b")])).toEqual([
      kept,
      { id: "withheld", label: "Not for this agent", state: "no", note: "a, b" },
    ]);
  });

  it("says when only part of the connected services is blocked or asks", () => {
    const row = (limits: object) => effectiveServices({ source: "agent", ...limits } as never);
    expect(row({ deny: ["mcp.github.*"] })).toMatchObject({ state: "yes", note: "Some are blocked" });
    expect(row({ alwaysAsk: ["*.delete"] })).toMatchObject({ state: "asks", note: "Asks you first for some" });
    expect(row({ allow: ["*github*"] })).toMatchObject({ state: "yes", note: "Only the tools you listed" });
    expect(row({ allow: ["git.*"] }).state).toBe("no");
  });

  it("counts only the chosen skills that load in this workspace", () => {
    const installed = [
      { skillId: "a", name: "Alpha", callable: true },
      { skillId: "b", name: "Beta", callable: false },
      { skillId: "c", name: "Gamma", callable: true, leftOutOfWorkspace: true },
    ];
    expect(effectiveSkills(["a", "b", "c", "gone"], ["a"], installed)).toMatchObject({
      label: "1 skill",
      state: "yes",
      note: "1 skill always loaded · Won't load here: Beta, Gamma, gone",
    });
    expect(effectiveSkills(["b"], [], installed)).toMatchObject({ label: "No skills", state: "no" });
    expect(effectiveSkills(undefined, undefined, installed)).toEqual({
      id: "skills",
      label: "Your skills",
      state: "yes",
    });
  });

  it("covers connected services", () => {
    expect(effectiveServices(limits({ allow: ["git.*"] })).state).toBe("no");
    expect(effectiveServices(limits({ allow: ["*"] })).state).toBe("yes");
    expect(effectiveServices(limits({ alwaysAsk: ["mcp.*"] })).state).toBe("asks");
    expect(effectiveServices(limits({ deny: ["mcp.*"] })).state).toBe("no");
    expect(effectiveServices(undefined).state).toBe("yes");
  });
});

describe("comparing versions", () => {
  const names: FactNames = {
    skill: (id) => `Skill ${id}`,
    model: (provider, model) => `${model} on ${provider}`,
    thinking: (level) => level,
  };
  const facts = (change: Parameters<typeof agentRecord>[0]) =>
    describeSettings(settingsFromDraft(draftFromAgent(agentRecord(change))), names);

  it("lists entries one by one and text as before and after, in the editor's order", () => {
    const before = facts({ access: { skills: { mode: "only", ids: ["a", "b"], always: [] } } });
    const after = facts({
      name: "Renamed",
      access: { skills: { mode: "only", ids: ["b", "c"], always: [] } },
      limits: { costUsd: 2 },
    });
    expect(compareSettings(before, after)).toEqual([
      { id: "name", label: "Identity · Name", before: "Release reviewer", after: "Renamed" },
      { id: "skills", label: "Skills and tools · Skills it may use", removed: ["Skill a"], added: ["Skill c"] },
      { id: "costUsd", label: "Limits · Cost for each run", before: undefined, after: "$2.00" },
    ]);
    expect(compareSettings(before, before)).toEqual([]);
  });

  it("says so when an agent is limited to nothing", () => {
    const access = { tools: { mode: "only" as const, groups: [], names: [], deny: [], alwaysAsk: [] } };
    expect(facts({ access }).find((fact) => fact.id === "allowed")?.value).toEqual(["Only the basics"]);
  });
});
