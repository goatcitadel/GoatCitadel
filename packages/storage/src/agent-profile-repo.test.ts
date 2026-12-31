import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_AGENT_PROFILES, RUN_VARIABLE_SCHEMA_VERSION } from "@goatcitadel/contracts";
import { AgentProfileRepository } from "./agent-profile-repo.js";
import { createDatabase } from "./sqlite.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

function createRepo(): AgentProfileRepository {
  const dbPath = tempDbs.path("goatcitadel-agent-profiles");
  const db = tempDbs.open({ dbPath });
  return new AgentProfileRepository(db);
}

describe("AgentProfileRepository", () => {
  it("upgrades existing built-ins without overwriting edits and resets only the specialist override", () => {
    const repo = createRepo();
    const seed = BUILTIN_AGENT_PROFILES.find((profile) => profile.roleId === "qa")!;
    repo.seedBuiltins([seed]);
    const initial = repo.get(seed.agentId);
    assert.deepEqual(initial.specialist, seed.specialist);
    assert.equal(initial.specialistSource, "builtin");
    const specialist = { ...seed.specialist, verification: "Verify the offline upgrade first." };
    const edited = repo.update(seed.agentId, { specialist, expectedUpdatedAt: initial.updatedAt }, initial.updatedAt);
    assert.notEqual(edited.updatedAt, initial.updatedAt);
    assert.throws(
      () => repo.update(seed.agentId, { specialist: null, expectedUpdatedAt: initial.updatedAt }),
      /changed/,
    );
    repo.seedBuiltins([seed]);
    const legacyEdit = repo.update(seed.agentId, { title: "Release QA" });
    assert.deepEqual(legacyEdit.specialist, specialist);
    assert.equal(legacyEdit.specialistSource, "custom");
    const reset = repo.update(seed.agentId, { specialist: null });
    assert.deepEqual(reset.specialist, seed.specialist);
    assert.equal(reset.specialistSource, "builtin");
    assert.deepEqual(reset.presetDefaults, initial.presetDefaults);
    assert.equal(reset.title, "Release QA");
  });

  it("gives every archive and restore a later edit time, even when the clock stands still", () => {
    const repo = createRepo();
    const seed = BUILTIN_AGENT_PROFILES[0]!;
    repo.seedBuiltins([seed]);
    const now = "2026-12-30T12:00:00.000Z";
    const edited = repo.update(seed.agentId, { title: "Lead" }, now);
    const archived = repo.archive(seed.agentId, {}, now);
    const restored = repo.restore(seed.agentId, now);
    assert.ok(archived.updatedAt > edited.updatedAt);
    assert.ok(restored.updatedAt > archived.updatedAt);
    assert.throws(
      () => repo.update(seed.agentId, { title: "Old", expectedUpdatedAt: edited.updatedAt }, now),
      /changed/,
    );
  });

  it("keeps custom specialist instructions separate from presets and validates before writing", () => {
    const repo = createRepo();
    const specialist = BUILTIN_AGENT_PROFILES[0]!.specialist;
    const profile = repo.create({ roleId: "qa", name: "Test", title: "Test", summary: "Test" });
    assert.equal(profile.specialist, undefined);
    const edited = repo.update(profile.agentId, { specialist });
    assert.equal(edited.presetDefaults, undefined);
    assert.deepEqual(edited.specialist, specialist);
    assert.throws(() => repo.update(profile.agentId, { specialist: { ...specialist, handoff: " " } }));
    const saved = repo.update(profile.agentId, { presetDefaults: { promptFraming: "Check the result." } });
    assert.deepEqual(saved.specialist, specialist);
    assert.equal(repo.update(profile.agentId, { specialist: null }).specialist, undefined);
    assert.equal(repo.get(profile.agentId).presetDefaults?.promptFraming, "Check the result.");
    const other = repo.create({ roleId: "Tester!", name: "Test", title: "Test", summary: "Check", specialist });
    assert.equal(other.roleId, "tester");
    assert.deepEqual(repo.getByRoleId("tester")?.specialist, specialist);
    assert.equal(other.specialistSource, "custom");
  });

  it("seeds built-ins idempotently and allows mutable field edits", () => {
    const repo = createRepo();

    repo.seedBuiltins(BUILTIN_AGENT_PROFILES);
    repo.seedBuiltins(BUILTIN_AGENT_PROFILES);

    const active = repo.list("active", 100);
    assert.equal(active.length >= BUILTIN_AGENT_PROFILES.length, true);

    const architect = active.find((item) => item.roleId === "architect");
    const coder = active.find((item) => item.roleId === "coder");
    assert.ok(architect);
    assert.ok(coder);
    assert.equal(architect.isBuiltin, true);
    assert.equal(coder.presetDefaults?.presetLabel, "Code Helper");

    const updated = repo.update(architect.agentId, {
      title: "Chief Systems Architect",
      summary: "Updated summary",
    });
    assert.equal(updated.title, "Chief Systems Architect");
    assert.equal(updated.summary, "Updated summary");
    assert.equal(updated.roleId, "architect");
  });

  it("blocks hard delete for built-ins", () => {
    const repo = createRepo();
    repo.seedBuiltins(BUILTIN_AGENT_PROFILES);
    const architect = repo.list("active", 100).find((item) => item.roleId === "architect");
    assert.ok(architect);
    assert.throws(() => repo.hardDelete(architect.agentId), /Built-in agents cannot be hard deleted/);
  });

  it("supports custom create update archive restore and hard delete", () => {
    const repo = createRepo();
    repo.seedBuiltins(BUILTIN_AGENT_PROFILES);

    const created = repo.create({
      roleId: "writer",
      name: "Writer Goat",
      title: "Docs Writer",
      summary: "Writes docs",
      specialties: ["Docs"],
      defaultTools: ["fs.read"],
      aliases: ["writer"],
    });
    assert.equal(created.isBuiltin, false);
    assert.equal(created.lifecycleStatus, "active");

    const updated = repo.update(created.agentId, {
      specialties: ["Docs", "Examples"],
      aliases: ["writer", "documentation"],
    });
    assert.deepEqual(updated.specialties, ["Docs", "Examples"]);
    assert.deepEqual(updated.aliases, ["writer", "documentation"]);

    const archived = repo.archive(created.agentId, {
      archivedBy: "tester",
      archiveReason: "no longer needed",
    });
    assert.equal(archived.lifecycleStatus, "archived");
    assert.equal(archived.archivedBy, "tester");

    const restored = repo.restore(created.agentId);
    assert.equal(restored.lifecycleStatus, "active");
    assert.equal(restored.archivedAt, undefined);

    const deleted = repo.hardDelete(created.agentId);
    assert.equal(deleted, true);
    assert.equal(repo.find(created.agentId), undefined);
  });

  it("rejects duplicate role ids", () => {
    const repo = createRepo();
    repo.seedBuiltins(BUILTIN_AGENT_PROFILES);
    assert.throws(() => {
      repo.create({
        roleId: "architect",
        name: "Duplicate",
        title: "Duplicate",
        summary: "Duplicate",
      });
    }, /already exists/);
  });

  it("covers validation, idempotent lifecycle edges, and defensive JSON mapping", () => {
    const repo = createRepo();
    const db = (repo as unknown as { db: ReturnType<typeof createDatabase> }).db;

    assert.throws(() => repo.get("missing-agent"), /Agent profile missing-agent not found/);
    assert.equal(repo.find("missing-agent"), undefined);
    assert.equal(repo.getByRoleId("missing-role"), undefined);
    assert.equal(repo.hardDelete("missing-agent"), false);
    assert.throws(
      () =>
        repo.create({
          roleId: "   ",
          name: "Role",
          title: "Role",
          summary: "Role",
        }),
      /roleId is required/,
    );
    assert.throws(
      () =>
        repo.create({
          roleId: "qa",
          name: "   ",
          title: "QA",
          summary: "QA",
        }),
      /name is required/,
    );

    const created = repo.create({
      roleId: `${"A".repeat(90)}!!!`,
      name: "QA Goat",
      title: "Quality Analyst",
      summary: "Checks release quality",
      specialties: [" QA ", "QA", "", "Regression"],
      defaultTools: ["browser.open", "browser.open", " "],
      aliases: ["qa", "qa", " tester "],
      presetDefaults: {
        presetLabel: "   ",
        presetSummary: "",
        preferredProviderId: " ",
        preferredModel: "",
        knowledgeAttachmentIds: [" ", ""],
        promptFraming: " ",
      },
    });

    assert.equal(created.roleId.length, 80);
    assert.deepEqual(created.specialties, ["QA", "Regression"]);
    assert.deepEqual(created.defaultTools, ["browser.open"]);
    assert.deepEqual(created.aliases, ["qa", "tester"]);
    assert.equal(created.presetDefaults, undefined);

    const realDefaults = repo.update(created.agentId, {
      presetDefaults: {
        presetLabel: "  QA preset ",
        presetSummary: "  Verify the change ",
        preferredProviderId: " openai ",
        preferredModel: " gpt-5 ",
        knowledgeAttachmentIds: [" doc-1 ", "", "doc-2"],
        promptFraming: "  Be strict ",
        runVariableSchema: {
          version: RUN_VARIABLE_SCHEMA_VERSION,
          fields: [{ id: "scope", label: "Scope", type: "text", required: true }],
        },
        runVariableDefaults: { scope: "runtime" },
      },
    });
    assert.deepEqual(realDefaults.presetDefaults, {
      presetLabel: "QA preset",
      presetSummary: "Verify the change",
      routeHint: undefined,
      preferredProviderId: "openai",
      preferredModel: "gpt-5",
      toolsPosture: undefined,
      knowledgeAttachmentIds: ["doc-1", "doc-2"],
      promptFraming: "Be strict",
      runVariableSchema: {
        version: RUN_VARIABLE_SCHEMA_VERSION,
        fields: [{ id: "scope", label: "Scope", type: "text", required: true, maxLength: 4000 }],
      },
      runVariableDefaults: { scope: "runtime" },
    });

    db.prepare(
      `
      UPDATE agent_profiles
      SET specialties_json = ?,
          default_tools_json = ?,
          aliases_json = ?,
          preset_defaults_json = ?
      WHERE agent_id = ?
    `,
    ).run(
      '"not-array"',
      JSON.stringify([1, " shell.exec ", "shell.exec", " "]),
      "{bad",
      '"not-object"',
      created.agentId,
    );

    const defensive = repo.get(created.agentId);
    assert.deepEqual(defensive.specialties, []);
    assert.deepEqual(defensive.defaultTools, ["shell.exec"]);
    assert.deepEqual(defensive.aliases, []);
    assert.equal(defensive.presetDefaults, undefined);

    const archived = repo.archive(created.agentId, { archivedBy: " ", archiveReason: "" });
    assert.equal(archived.archivedBy, undefined);
    assert.equal(repo.archive(created.agentId, {}).archivedAt, archived.archivedAt);
    const restored = repo.restore(created.agentId);
    assert.equal(restored.lifecycleStatus, "active");
    assert.equal(repo.restore(created.agentId).updatedAt, restored.updatedAt);
    assert.ok(repo.list("all", 0).some((agent) => agent.agentId === created.agentId));
  });
});
