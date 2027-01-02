import { describe, expect, it } from "vitest";
import {
  agentMemoryAccess,
  agentNoteAccess,
  agentRunLimits,
  agentSkillAllowed,
  carryAgentToolCeiling,
  combineAgentToolCeilings,
  readAgentToolCeiling,
  type AgentToolCeiling,
} from "./agent-tool-ceiling.js";

const parent: AgentToolCeiling = { version: 1, layers: [{ source: "agent:lead@2", allow: ["fs.read", "http.*"] }] };
const worker: AgentToolCeiling = {
  version: 1,
  layers: [{ source: "agent:qa@5", deny: ["http.post"], alwaysAsk: ["http.get"] }],
};

describe("readAgentToolCeiling", () => {
  it("reads a saved ceiling back unchanged", () => {
    expect(readAgentToolCeiling(JSON.parse(JSON.stringify(worker)))).toEqual(worker);
  });

  it("keeps an empty allow list, which means no tools", () => {
    const none = { version: 1, layers: [{ source: "test:answer_only", allow: [] }] };
    expect(readAgentToolCeiling(none)).toEqual(none);
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["a newer version", { version: 2, layers: parent.layers }],
    ["no layers", { version: 1, layers: [] }],
    ["an unknown key", { version: 1, layers: [{ source: "agent:a@1", permit: ["*"] }] }],
    ["a list that is not a list", { version: 1, layers: [{ source: "agent:a@1", deny: "fs.write" }] }],
    ["a blank pattern", { version: 1, layers: [{ source: "agent:a@1", deny: [" "] }] }],
    ["a pattern too long to match", { version: 1, layers: [{ source: "agent:a@1", deny: ["x".repeat(513)] }] }],
  ])("cannot read %s", (_name, value) => {
    expect(readAgentToolCeiling(value)).toBeUndefined();
  });
});

describe("combineAgentToolCeilings", () => {
  it("keeps every layer, so a tool must pass them all", () => {
    expect(combineAgentToolCeilings(parent, undefined, worker)).toEqual({
      version: 1,
      layers: [...parent.layers, ...worker.layers],
    });
  });

  it("drops an exact repeat", () => {
    expect(combineAgentToolCeilings(parent, JSON.parse(JSON.stringify(parent)))).toEqual(parent);
  });

  it("has nothing to combine when no ceiling is set", () => {
    expect(combineAgentToolCeilings(undefined, undefined)).toBeUndefined();
  });

  it.each([null, "damaged", { version: 9 }])("stays unreadable when one part is %j", (damaged) => {
    const combined = combineAgentToolCeilings(parent, damaged);
    expect(combined).not.toBeUndefined();
    expect(readAgentToolCeiling(combined)).toBeUndefined();
  });

  it("does not change its inputs", () => {
    const before = JSON.stringify([parent, worker]);
    combineAgentToolCeilings(parent, worker);
    expect(JSON.stringify([parent, worker])).toBe(before);
  });
});

describe("carryAgentToolCeiling", () => {
  it("adds nothing when no source has a ceiling", () => {
    const rebuilt = { operatorId: "op" };
    expect(Object.keys(carryAgentToolCeiling(rebuilt, {}, undefined))).toEqual(["operatorId"]);
  });

  it("joins the rebuilt context's ceiling with the one it replaces", () => {
    expect(carryAgentToolCeiling({ agentCeiling: parent }, { agentCeiling: worker }).agentCeiling).toEqual(
      combineAgentToolCeilings(parent, worker),
    );
  });

  it("keeps a damaged ceiling damaged", () => {
    const carried = carryAgentToolCeiling({}, { agentCeiling: null });
    expect(carried).toEqual({ agentCeiling: null });
  });
});

describe("skill and memory limits", () => {
  const layers = (...list: object[]) => ({
    version: 1,
    layers: list.map((layer, index) => ({ source: `agent:a${index}@1`, ...layer })),
  });

  it("loads only a skill that every layer lists", () => {
    const both = layers({ skills: ["bundled:a", "bundled:b"] }, { skills: ["bundled:b"] }, {});
    expect(["bundled:a", "bundled:b", "local:b"].filter((id) => agentSkillAllowed(both, id))).toEqual(["bundled:b"]);
    expect(agentSkillAllowed(layers({ skills: [] }), "bundled:a")).toBe(false);
  });

  it("uses the narrowest memory setting", () => {
    expect(agentMemoryAccess(layers({}))).toEqual({ read: true, write: true });
    expect(agentMemoryAccess(layers({}, { memory: "read_only" }))).toEqual({ read: true, write: false });
    expect(agentMemoryAccess(layers({ memory: "off" }, { memory: "read_only" }))).toEqual({
      read: false,
      write: false,
    });
  });

  it("gives own notes only to the agent every layer names", () => {
    const own = (memoryOwner?: string) => ({ memory: "own", memoryOwner });
    const both = { read: true, write: true };
    const none = { read: false, write: false };
    expect(agentMemoryAccess(layers(own("ada")))).toEqual(none);
    expect(agentNoteAccess(layers(own("ada")), "ada")).toEqual(both);
    expect(agentNoteAccess(layers(own("ada"), {}), "ada")).toEqual(both);
    expect(agentNoteAccess(layers(own("ada"), { memory: "read_only" }), "ada")).toEqual({ read: true, write: false });
    for (const [ceiling, agentId] of [
      [layers(own("ada")), "ben"],
      [layers(own("ada")), undefined],
      [layers(own()), undefined],
      [layers(own("ada"), own("ben")), "ben"],
      [layers(own("ada"), { memory: "off" }), "ada"],
      [layers({}), "ada"],
      [undefined, "ada"],
      [{ version: 2 }, "ada"],
    ] as const)
      expect(agentNoteAccess(ceiling, agentId)).toEqual(none);
  });

  it("allows everything without limits and nothing when they can't be read", () => {
    expect(agentSkillAllowed(undefined, "bundled:a")).toBe(true);
    expect(agentMemoryAccess(undefined)).toEqual({ read: true, write: true });
    for (const damaged of [null, { version: 2 }, layers({ memory: "sometimes" })]) {
      expect(agentSkillAllowed(damaged, "bundled:a")).toBe(false);
      expect(agentMemoryAccess(damaged)).toEqual({ read: false, write: false });
    }
  });
});

describe("agentRunLimits", () => {
  it("takes the lowest of each limit across the layers", () => {
    const ceiling: AgentToolCeiling = {
      version: 1,
      layers: [
        { source: "agent:lead@2", run: { costUsd: 2, minutes: 5 } },
        { source: "agent:qa@5", run: { costUsd: 0.5, toolCalls: 9 } },
        { source: "agent:ops@1", memory: "off" },
      ],
    };
    expect(agentRunLimits(readAgentToolCeiling(ceiling))).toEqual({ costUsd: 0.5, minutes: 5, toolCalls: 9 });
  });

  it("limits nothing without layers", () => {
    expect(agentRunLimits(undefined)).toEqual({});
    expect(agentRunLimits(parent)).toEqual({});
  });
});
