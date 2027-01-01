import { describe, expect, it } from "vitest";
import { BUILTIN_AGENT_PROFILES } from "@goatcitadel/contracts";
import {
  changedSections,
  createFromSettings,
  draftFromAgent,
  draftFromRole,
  EMPTY_DRAFT,
  findDraftProblems,
  rebaseDraft,
  settingsFromAgent,
  settingsFromDraft,
  suggestedRoleId,
  unreadableSections,
  updateFromSettings,
  type AgentDraft,
} from "./agent-draft";
import { agentRecord } from "./agents.test-support";

const qa = BUILTIN_AGENT_PROFILES.find((seed) => seed.roleId === "qa")!;
const specialist = qa.specialist;
const full = agentRecord({
  specialist,
  model: {
    providerId: "anthropic",
    model: "claude-opus-5-6",
    thinkingLevel: "deep",
    fallbacks: [{ providerId: "local", model: "small", allowLocalToCloud: false }],
  },
  access: {
    tools: { mode: "only", groups: ["files", "git"], names: ["mcp.*"], deny: ["git.push"], alwaysAsk: ["mcp.*"] },
    skills: { mode: "only", ids: ["a", "b"], always: ["a"] },
    memory: "read_only",
  },
  limits: { costUsd: 2.5, minutes: 10, toolCalls: 20 },
  appearance: { icon: "shield", tint: "teal" },
});
const edit = (change: Partial<AgentDraft>, agent = full) => {
  const before = settingsFromDraft(draftFromAgent(agent));
  const after = settingsFromDraft({ ...draftFromAgent(agent), ...change });
  return { before, after, update: updateFromSettings(before, after), sections: [...changedSections(before, after)] };
};

describe("agent draft", () => {
  it("opens and closes a fully configured agent without a change", () => {
    const { after, update, sections } = edit({});
    expect(update).toEqual({});
    expect(sections).toEqual([]);
    expect(after).toMatchObject({
      model: full.model,
      access: full.access,
      limits: full.limits,
      appearance: full.appearance,
    });
  });

  it("sends only the section that changed", () => {
    expect(edit({ summary: "New" })).toMatchObject({ update: { summary: "New" }, sections: ["identity"] });
    expect(edit({ costUsd: "$3" }).update).toEqual({ limits: { costUsd: 3, minutes: 10, toolCalls: 20 } });
    expect(edit({ memory: "off" }).sections).toEqual(["memory"]);
    expect(edit({ toolDeny: "" }).sections).toEqual(["tools"]);
  });

  it("clears a section with null, and an emptied list with an empty list", () => {
    expect(edit({ costUsd: "", minutes: "", toolCalls: "" }).update).toEqual({ limits: null });
    expect(edit({ model: {} }).update).toEqual({ model: null });
    expect(edit({ specialties: "" }).update).toEqual({ specialties: [] });
    expect(
      edit({ toolMode: "inherit", toolDeny: "", toolAsk: "", skillMode: "inherit", skillAlways: [], memory: "" })
        .update,
    ).toEqual({ access: null });
  });

  it("drops choices that belong to the narrower mode when everything is allowed again", () => {
    expect(edit({ toolMode: "inherit" }).after.access?.tools).toEqual({
      mode: "inherit",
      groups: [],
      names: [],
      deny: ["git.push"],
      alwaysAsk: ["mcp.*"],
    });
  });

  it("keeps a built-in agent on its shipped instructions instead of saving a copy", () => {
    const draft = draftFromAgent(agentRecord({ specialist }));
    expect(settingsFromDraft(draft, specialist).specialist).toBeNull();
    expect(settingsFromDraft(draft).specialist).toEqual(specialist);
  });

  it("starts from a role with its way of working and none of its access", () => {
    const settings = settingsFromDraft({ ...draftFromRole("qa"), name: "My tester" });
    expect(settings).toMatchObject({ name: "My tester", title: qa.title, specialist });
    expect(settings.access).toBeUndefined();
    expect(settings.model).toBeUndefined();
    expect(settings.defaultTools).toEqual([]);
    expect(createFromSettings("my-tester", settings)).toMatchObject({ roleId: "my-tester", name: "My tester" });
    expect(createFromSettings("x", settingsFromDraft({ ...EMPTY_DRAFT, name: "X" }))).not.toHaveProperty("specialist");
  });

  it("suggests the ID the Gateway would make", () => {
    expect(suggestedRoleId("  Release Reviewer! ")).toBe("release-reviewer");
    expect(suggestedRoleId("日本")).toBe("");
  });

  it("names what has to be fixed, by section and field", () => {
    const problems = (draft: AgentDraft, isNew = true) =>
      findDraftProblems(draft, settingsFromDraft(draft), { isNew }).map(({ section, field }) => `${section}.${field}`);
    expect(problems(EMPTY_DRAFT)).toEqual(["identity.name", "identity.title", "identity.summary"]);
    const draft = draftFromAgent(full);
    expect(problems(draft, false)).toEqual([]);
    expect(problems({ ...draft, costUsd: "0", minutes: "abc", toolCalls: "1.5" }, false)).toEqual([
      "limits.costUsd",
      "limits.minutes",
      "limits.toolCalls",
    ]);
    expect(problems({ ...draft, specialist: { ...specialist, handoff: " " } }, false)).toEqual([
      "instructions.handoff",
    ]);
    expect(problems({ ...draft, name: "日本", roleId: "" })).toEqual(["identity.roleId"]);
  });

  it("moves only the edited fields onto a newer version", () => {
    const baseline = draftFromAgent(full);
    const latest = { ...baseline, title: "Changed elsewhere", summary: "Also elsewhere" };
    expect(rebaseDraft({ ...baseline, summary: "Mine" }, baseline, latest)).toEqual({ ...latest, summary: "Mine" });
  });

  it("keeps someone else's edit of another instruction, tool rule or thinking level", () => {
    const base = draftFromAgent(full);
    const mine: AgentDraft = {
      ...base,
      specialist: { ...base.specialist, approach: "Mine" },
      toolDeny: "git.push\nfs.delete",
      toolGroups: ["git"],
      model: { ...base.model, thinkingLevel: "minimal" },
    };
    const theirs: AgentDraft = {
      ...base,
      specialist: { ...base.specialist, boundaries: "Theirs" },
      toolDeny: "git.push\nshell.exec",
      toolGroups: ["browser", "files", "git"],
      model: { ...base.model, model: "other", fallbacks: undefined },
    };
    const merged = rebaseDraft(mine, base, theirs);
    expect(merged.specialist).toMatchObject({ approach: "Mine", boundaries: "Theirs" });
    expect(merged.toolDeny.split("\n")).toEqual(["git.push", "shell.exec", "fs.delete"]);
    expect(merged.toolGroups).toEqual(["browser", "git"]);
    expect(merged.model).toMatchObject({ model: "other", thinkingLevel: "minimal" });
    expect(merged.model.fallbacks).toBeUndefined();
  });

  it("marks settings it can't read, and clears them only through a reviewed save", () => {
    const damaged = agentRecord({ access: "unreadable" as never, model: { providerId: "x" } as never });
    expect(unreadableSections(damaged)).toEqual(["access", "model"]);
    const before = settingsFromAgent(damaged);
    const after = settingsFromDraft(draftFromAgent(damaged));
    expect([...changedSections(before, after)].sort()).toEqual(["model", "tools"]);
    expect(updateFromSettings(before, after)).toEqual({ access: null, model: null });
    expect(draftFromAgent(damaged).model).toEqual({});
  });
});
