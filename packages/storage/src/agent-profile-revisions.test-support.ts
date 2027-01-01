import type { AgentAccessInput } from "@goatcitadel/contracts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { agentConfigFromProfile, BUILTIN_AGENT_PROFILES, type AgentProfileRecord } from "@goatcitadel/contracts";
import { AgentProfileRepository } from "./agent-profile-repo.js";
import type { DatabaseClient } from "./db.js";

const qa = BUILTIN_AGENT_PROFILES.find((profile) => profile.roleId === "qa")!;
const AT = "2026-12-30T12:00:00.000Z";

/** The same checks run on SQLite, a new PostgreSQL database and an upgraded one. */
export function agentProfileRevisionTests(open: () => DatabaseClient): void {
  const newAgent = (repo: AgentProfileRepository): AgentProfileRecord =>
    repo.create({ roleId: `role-${randomUUID()}`, name: "Checker", title: "Checks", summary: "Checks work." }, AT);
  const sources = (repo: AgentProfileRepository, agentId: string) =>
    repo.listRevisions(agentId).items.map(({ revision, source }) => `${revision} ${source}`);

  it("keeps every saved change as an exact version, with who made it and what changed", () => {
    const repo = new AgentProfileRepository(open());
    const agent = newAgent(repo);
    const edited = repo.update(agent.agentId, { title: "Checks releases", aliases: ["checker"] }, AT, {
      source: "edited",
      actorId: "owner",
    });
    assert.equal(edited.revision, 2);
    assert.equal(repo.get(agent.agentId).revision, 2);
    const [latest, first] = repo.listRevisions(agent.agentId).items;
    assert.deepEqual(latest?.changedFields, ["title", "aliases"]);
    assert.equal(latest?.actorId, "owner");
    assert.equal(latest?.createdAt, edited.updatedAt);
    assert.deepEqual([first?.source, first?.changedFields, first?.actorId], ["created", [], undefined]);
    assert.equal(repo.getRevision(agent.agentId, 1).config.title, "Checks");
    assert.equal(repo.getRevision(agent.agentId, 2).config.title, "Checks releases");
    assert.throws(() => repo.getRevision(agent.agentId, 3), /not found/i);
    assert.throws(() => repo.listRevisions(randomUUID()), /not found/i);
  });

  it("adds no version for a save without changes, a stale save, or archiving", () => {
    const repo = new AgentProfileRepository(open());
    const agent = newAgent(repo);
    const same = repo.update(agent.agentId, { title: agent.title }, AT);
    assert.equal(same.revision, 1);
    assert.notEqual(same.updatedAt, agent.updatedAt);
    assert.throws(
      () => repo.update(agent.agentId, { title: "Stale", expectedUpdatedAt: agent.updatedAt }, AT),
      /changed/,
    );
    repo.archive(agent.agentId, {}, AT);
    assert.equal(repo.restore(agent.agentId, AT).title, "Checks");
    assert.deepEqual(sources(repo, agent.agentId), ["1 created"]);
  });

  it("restores an earlier version as a new one and refuses a stale restore", () => {
    const repo = new AgentProfileRepository(open());
    const agent = newAgent(repo);
    const { agentId } = agent;
    const edited = repo.update(
      agentId,
      { specialist: qa.specialist, aliases: ["checker"], presetDefaults: { promptFraming: "Check it." } },
      AT,
    );
    assert.throws(() => repo.restoreRevision(agentId, 1, agent.updatedAt, undefined, AT), /changed/);
    const restored = repo.restoreRevision(agentId, 1, edited.updatedAt, "owner", AT);
    assert.deepEqual(
      [restored.revision, restored.specialist, restored.aliases, restored.presetDefaults],
      [3, undefined, [], undefined],
    );
    const [latest] = repo.listRevisions(agentId).items;
    assert.deepEqual(
      [latest?.source, latest?.origin, latest?.actorId],
      ["restored", { agentId, revision: 1 }, "owner"],
    );
    const again = repo.restoreRevision(agentId, 2, restored.updatedAt, undefined, AT);
    assert.deepEqual(again.specialist, qa.specialist);
    assert.equal(again.presetDefaults?.promptFraming, "Check it.");
    assert.deepEqual(repo.getRevision(agentId, 4).config, repo.getRevision(agentId, 2).config);
  });

  it("saves, restores and copies what an agent may use, and keeps it when an edit leaves it out", () => {
    const repo = new AgentProfileRepository(open());
    const { agentId } = newAgent(repo);
    const limits: AgentAccessInput = { tools: { mode: "only", groups: ["files"] }, memory: "read_only" };
    const limited = repo.update(agentId, { access: limits }, AT);
    assert.deepEqual(limited.access, {
      tools: { mode: "only", groups: ["files"], names: [], deny: [], alwaysAsk: [] },
      memory: "read_only",
    });
    assert.deepEqual(repo.listRevisions(agentId).items[0]?.changedFields, ["access"]);
    assert.deepEqual(repo.update(agentId, { title: "Reader" }, AT).access, limited.access);
    assert.deepEqual(repo.duplicate(agentId, { roleId: `copy-${randomUUID()}` }).access, limited.access);
    const unlimited = repo.restoreRevision(agentId, 1, repo.get(agentId).updatedAt, undefined, AT);
    assert.equal("access" in unlimited, false);
    assert.deepEqual(repo.restoreRevision(agentId, 2, unlimited.updatedAt, undefined, AT).access, limited.access);
    assert.equal("access" in repo.update(agentId, { access: null }, AT), false);
    assert.throws(() => repo.update(agentId, { access: { memory: "on" as never } }, AT));
  });

  it("saves, restores and copies the model, run limits and icon, and keeps them when an edit leaves them out", () => {
    const repo = new AgentProfileRepository(open());
    const { agentId } = newAgent(repo);
    const sections = {
      model: { providerId: "anthropic", model: "claude-opus-5-6", thinkingLevel: "deep" as const },
      limits: { costUsd: 0.5, toolCalls: 12 },
      appearance: { icon: "shield" as const, tint: "teal" as const },
    };
    const pick = ({ model, limits, appearance }: AgentProfileRecord) => ({ model, limits, appearance });
    const isSet = (agent: AgentProfileRecord) => "model" in agent || "limits" in agent || "appearance" in agent;
    assert.deepEqual(pick(repo.update(agentId, sections, AT)), sections);
    assert.deepEqual(repo.listRevisions(agentId).items[0]?.changedFields, ["model", "limits", "appearance"]);
    assert.deepEqual(pick(repo.update(agentId, { title: "Reader" }, AT)), sections);
    assert.deepEqual(pick(repo.duplicate(agentId, { roleId: `copy-${randomUUID()}` })), sections);
    const cleared = repo.restoreRevision(agentId, 1, repo.get(agentId).updatedAt, undefined, AT);
    assert.equal(isSet(cleared), false);
    assert.deepEqual(pick(repo.restoreRevision(agentId, 2, cleared.updatedAt, undefined, AT)), sections);
    const removed = repo.update(agentId, { model: null, limits: null, appearance: null }, AT);
    assert.equal(isSet(removed), false);
    assert.throws(() => repo.update(agentId, { limits: { minutes: 0 } }, AT));
  });

  it("never reads damaged limits as no limits", () => {
    const db = open();
    const repo = new AgentProfileRepository(db);
    const { agentId } = newAgent(repo);
    for (const damaged of ["{", "null", '{"memory":"sometimes"}']) {
      db.prepare("UPDATE agent_profiles SET access_json = ? WHERE agent_id = ?").run(damaged, agentId);
      assert.equal("access" in repo.get(agentId), true);
      assert.throws(() => agentConfigFromProfile(repo.get(agentId)));
    }
    const other = newAgent(repo);
    for (const column of ["model_json", "limits_json", "appearance_json"]) {
      db.prepare(`UPDATE agent_profiles SET ${column} = ? WHERE agent_id = ?`).run('{"minutes":"many"}', other.agentId);
      assert.throws(() => agentConfigFromProfile(repo.get(other.agentId)));
      db.prepare(`UPDATE agent_profiles SET ${column} = NULL WHERE agent_id = ?`).run(other.agentId);
    }
    // An unrelated edit must not drop them either, but they can be replaced.
    assert.throws(() => repo.update(agentId, { title: "New" }, AT));
    assert.equal(repo.update(agentId, { access: { memory: "off" } }, AT).access?.memory, "off");
  });

  it("pages from newest to oldest without losing what changed at the edge of a page", () => {
    const repo = new AgentProfileRepository(open());
    const { agentId } = newAgent(repo);
    for (const title of ["Two", "Three", "Four"]) repo.update(agentId, { title }, AT);
    const page = repo.listRevisions(agentId, 2);
    assert.deepEqual(
      page.items.map(({ revision, changedFields }) => [revision, changedFields]),
      [
        [4, ["title"]],
        [3, ["title"]],
      ],
    );
    assert.equal(page.nextBefore, 3);
    const rest = repo.listRevisions(agentId, 2, page.nextBefore);
    assert.deepEqual(
      rest.items.map(({ revision }) => revision),
      [2, 1],
    );
    assert.equal(rest.nextBefore, undefined);
  });

  it("copies an agent into a separate custom one, without its aliases or history", () => {
    const repo = new AgentProfileRepository(open());
    repo.seedBuiltins([qa], AT);
    const roleId = `copy-${randomUUID()}`;
    const copy = repo.duplicate(qa.agentId, { roleId, name: "Release QA" }, "owner", AT);
    assert.deepEqual(
      [copy.roleId, copy.name, copy.isBuiltin, copy.aliases, copy.specialistSource, copy.revision],
      [roleId, "Release QA", false, [], "custom", 1],
    );
    assert.deepEqual(copy.specialist, qa.specialist);
    const [only, ...others] = repo.listRevisions(copy.agentId).items;
    assert.deepEqual(others, []);
    assert.equal(only?.source, "duplicated");
    assert.equal(only?.origin?.agentId, qa.agentId);
    repo.update(copy.agentId, { title: "Changed copy" }, AT);
    assert.equal(repo.get(qa.agentId).title, qa.title);
    assert.throws(() => repo.duplicate(qa.agentId, { roleId }), /already exists/);
  });

  it("starts the history of an older profile once, and records an edit made by an older release", () => {
    const db = open();
    const repo = new AgentProfileRepository(db);
    const { agentId } = newAgent(repo);
    db.prepare("DELETE FROM agent_profile_revisions WHERE agent_id = ?").run(agentId);
    repo.seedBuiltins([], AT);
    repo.seedBuiltins([], AT);
    assert.deepEqual(sources(repo, agentId), ["1 recorded"]);
    db.prepare("UPDATE agent_profiles SET title = 'Older release' WHERE agent_id = ?").run(agentId);
    repo.update(agentId, { summary: "Newer release." }, AT);
    assert.deepEqual(sources(repo, agentId), ["3 edited", "2 recorded", "1 recorded"]);
    assert.equal(repo.getRevision(agentId, 2).config.title, "Older release");
    db.prepare("UPDATE agent_profiles SET title = 'Older again' WHERE agent_id = ?").run(agentId);
    const copy = repo.duplicate(agentId, { roleId: `role-${randomUUID()}` });
    const { origin, config } = repo.getRevision(copy.agentId, 1);
    assert.deepEqual([origin, config.title], [{ agentId, revision: 4 }, "Older again"]);
    assert.equal(repo.getRevision(agentId, 4).config.title, "Older again");
  });

  it("keeps following the shipped instructions of a built-in role that was never edited", () => {
    const repo = new AgentProfileRepository(open());
    repo.seedBuiltins([qa], AT);
    const own = { ...qa.specialist, handoff: "Return a verdict." };
    const before = repo.get(qa.agentId);
    assert.equal(repo.getRevision(qa.agentId, before.revision).config.specialist, null);
    const edited = repo.update(qa.agentId, { specialist: own }, AT);
    assert.deepEqual(repo.getRevision(qa.agentId, edited.revision).config.specialist, own);
    const restored = repo.restoreRevision(qa.agentId, before.revision, edited.updatedAt, undefined, AT);
    assert.equal(restored.specialistSource, "builtin");
    assert.deepEqual(restored.specialist, qa.specialist);
  });

  it("refuses an altered version, and still lets the agent be edited", () => {
    const db = open();
    const repo = new AgentProfileRepository(db);
    const { agentId, updatedAt } = newAgent(repo);
    db.prepare("UPDATE agent_profile_revisions SET config_json = '{}' WHERE agent_id = ?").run(agentId);
    assert.throws(() => repo.restoreRevision(agentId, 1, updatedAt), /altered/);
    assert.equal(repo.update(agentId, { title: "Edited" }, AT).revision, 3);
    assert.equal(repo.getRevision(agentId, 3).config.title, "Edited");
    assert.deepEqual(
      repo
        .listRevisions(agentId)
        .items.map(({ revision, unreadable, changedFields }) => [revision, unreadable, changedFields]),
      [
        [3, undefined, ["title"]],
        [2, undefined, []],
        [1, true, []],
      ],
    );
  });

  it("numbers a new version above every saved one, even when the profile fell behind", () => {
    const db = open();
    const repo = new AgentProfileRepository(db);
    const { agentId } = newAgent(repo);
    for (const title of ["Two", "Three"]) repo.update(agentId, { title }, AT);
    db.prepare("UPDATE agent_profiles SET revision = 1 WHERE agent_id = ?").run(agentId);
    repo.seedBuiltins([], AT);
    assert.deepEqual(sources(repo, agentId), ["4 recorded", "3 edited", "2 edited", "1 created"]);
    assert.equal(repo.update(agentId, { title: "Five" }, AT).revision, 5);
  });

  it("starts even when a profile holds something it cannot read or save", () => {
    const db = open();
    const repo = new AgentProfileRepository(db);
    const broken = newAgent(repo).agentId;
    const odd = newAgent(repo).agentId;
    const older = newAgent(repo).agentId;
    db.prepare("UPDATE agent_profiles SET preset_defaults_json = ? WHERE agent_id = ?").run('{"routeHint":"old"}', odd);
    db.prepare("UPDATE agent_profiles SET preset_defaults_json = ? WHERE agent_id = ?").run(
      '{"specialist":{}}',
      broken,
    );
    db.prepare("DELETE FROM agent_profile_revisions WHERE agent_id = ?").run(older);
    repo.seedBuiltins([], AT);
    assert.deepEqual(sources(repo, older), ["1 recorded"]);
    assert.throws(() => repo.get(broken));
    // The odd value can't be kept, but it can be replaced.
    assert.throws(() => repo.update(odd, { title: "New" }, AT));
    assert.equal(repo.update(odd, { presetDefaults: { routeHint: "chat" } }, AT).presetDefaults?.routeHint, "chat");
    assert.deepEqual(sources(repo, odd), ["2 edited", "1 created"]);
    for (const id of [broken, odd]) db.prepare("DELETE FROM agent_profiles WHERE agent_id = ?").run(id);
  });

  it("deletes the history with the agent", () => {
    const db = open();
    const repo = new AgentProfileRepository(db);
    const { agentId } = newAgent(repo);
    assert.equal(repo.hardDelete(agentId), true);
    const left = db.prepare("SELECT 1 FROM agent_profile_revisions WHERE agent_id = ?").all(agentId);
    assert.deepEqual(left, []);
  });
}
