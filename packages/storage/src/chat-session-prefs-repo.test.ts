import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChatSessionMetaRepository } from "./chat-session-meta-repo.js";
import { ChatSessionPrefsRepository } from "./chat-session-prefs-repo.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

function createFixture(...sessionIds: string[]) {
  const dbPath = tempDbs.path("goatcitadel-chat-prefs");
  const db = tempDbs.open({ dbPath });
  const meta = new ChatSessionMetaRepository(db);
  for (const sessionId of sessionIds) meta.ensure(sessionId, undefined, "default");
  const storedFallbackJson = (sessionId: string) => {
    const row = db.prepare("SELECT provider_fallback_json FROM chat_session_prefs WHERE session_id = ?").get(sessionId);
    return (row as { provider_fallback_json: string | null } | undefined)?.provider_fallback_json;
  };
  return { db, repo: new ChatSessionPrefsRepository(db), storedFallbackJson };
}

function createRepo(...sessionIds: string[]): ChatSessionPrefsRepository {
  return createFixture(...sessionIds).repo;
}

const first = { providerId: "openai", model: "backup-a", allowLocalToCloud: false };
const second = { providerId: "openai", model: "backup-b", allowLocalToCloud: true };
const third = { providerId: "google", model: "backup-c", allowLocalToCloud: false };
const chain = [first, second, third];

describe("ChatSessionPrefsRepository", () => {
  it("reads an existing single fallback as a one-item list without rewriting the row", () => {
    const { db, repo, storedFallbackJson } = createFixture("legacy");
    const initial = repo.ensure("legacy");
    const json = JSON.stringify(first);
    db.prepare("UPDATE chat_session_prefs SET provider_fallback_json = ? WHERE session_id = ?").run(json, "legacy");

    assert.deepEqual(repo.get("legacy")?.providerFallbacks, [first]);
    assert.deepEqual(repo.get("legacy")?.providerFallback, first);
    assert.equal(repo.get("legacy")?.revision, initial.revision);
    assert.equal(storedFallbackJson("legacy"), json);
  });

  it("stores ordered fallbacks and preserves the whole chain through unrelated edits", () => {
    const { repo, storedFallbackJson } = createFixture("ordered");
    const initial = repo.ensure("ordered");
    const saved = repo.patchWithRevision("ordered", { providerFallbacks: chain }, initial.revision);
    assert.deepEqual(repo.get("ordered")?.providerFallbacks, chain);
    assert.deepEqual(saved.providerFallback, first);
    assert.equal(storedFallbackJson("ordered"), JSON.stringify(chain));
    const edited = repo.patchWithRevision("ordered", { memoryMode: "off" }, saved.revision);
    assert.deepEqual(edited.providerFallbacks, chain);
    const repeated = repo.patchWithRevision("ordered", { providerFallbacks: chain }, edited.revision);
    assert.equal(repeated.revision, edited.revision);
    const reversed = [...chain].reverse();
    const reordered = repo.patchWithRevision("ordered", { providerFallbacks: reversed }, repeated.revision);
    assert.equal(reordered.revision, repeated.revision + 1);
    assert.deepEqual(reordered.providerFallbacks, reversed);
    assert.deepEqual(reordered.providerFallback, third);
  });

  it("rejects invalid chains and stale writes without changing the stored preferences", () => {
    const repo = createRepo("invalid");
    const initial = repo.ensure("invalid");
    const saved = repo.patchWithRevision("invalid", { providerFallbacks: chain }, initial.revision);
    for (const invalid of [
      [...chain, { ...first, model: "backup-d" }],
      [first, { ...first, model: " backup-a ", allowLocalToCloud: true }],
      [{ providerId: "openai", model: "backup-a" }],
      first,
    ]) {
      assert.throws(() => repo.patchWithRevision("invalid", { providerFallbacks: invalid as never }, saved.revision));
    }
    assert.throws(() =>
      repo.patchWithRevision("invalid", { providerFallbacks: [], providerFallback: null }, saved.revision),
    );
    assert.throws(() => repo.patchWithRevision("invalid", { providerFallbacks: [] }, initial.revision));
    assert.equal(repo.get("invalid")?.revision, saved.revision);
    assert.deepEqual(repo.get("invalid")?.providerFallbacks, chain);
  });

  it("supports legacy replacement and clears the column with either API field", () => {
    const { repo, storedFallbackJson } = createFixture("clear");
    const initial = repo.ensure("clear");
    const saved = repo.patchWithRevision("clear", { providerFallbacks: chain }, initial.revision);
    const replaced = repo.patchWithRevision("clear", { providerFallback: second }, saved.revision);
    assert.deepEqual(replaced.providerFallbacks, [second]);
    const cleared = repo.patchWithRevision("clear", { providerFallback: null }, replaced.revision);
    assert.equal(cleared.providerFallback, undefined);
    assert.equal(cleared.providerFallbacks, undefined);
    const restored = repo.patchWithRevision("clear", { providerFallbacks: chain }, cleared.revision);
    const clearedAgain = repo.patchWithRevision("clear", { providerFallbacks: [] }, restored.revision);
    assert.equal(clearedAgain.providerFallback, undefined);
    assert.equal(clearedAgain.providerFallbacks, undefined);
    assert.equal(storedFallbackJson("clear"), null);
  });

  it("keeps fallback off until configured, preserves it on unrelated edits, and disables it explicitly", () => {
    const repo = createRepo("fallback-session");
    const initial = repo.ensure("fallback-session");
    assert.equal(initial.providerFallback, undefined);
    const target = { providerId: "openai", model: "test-model", allowLocalToCloud: false };
    const saved = repo.patchWithRevision("fallback-session", { providerFallback: target }, initial.revision);
    assert.deepEqual(repo.get("fallback-session")?.providerFallback, target);
    const edited = repo.patchWithRevision("fallback-session", { memoryMode: "off" }, saved.revision);
    assert.deepEqual(edited.providerFallback, target);
    assert.throws(() => repo.patchWithRevision("fallback-session", { providerFallback: null }, initial.revision));
    assert.deepEqual(repo.get("fallback-session")?.providerFallback, target);
    const disabled = repo.patchWithRevision("fallback-session", { providerFallback: null }, edited.revision);
    assert.equal(disabled.providerFallback, undefined);
  });

  it("rejects malformed fallback preferences without granting or persisting consent", () => {
    const repo = createRepo("fallback-session");
    const initial = repo.ensure("fallback-session");
    for (const preference of [
      { providerId: "", model: "test", allowLocalToCloud: true },
      { providerId: "cloud", model: "test" },
      { providerId: "cloud", model: "test", allowLocalToCloud: true, runtimeAuthority: true },
    ]) {
      assert.throws(() =>
        repo.patchWithRevision(
          "fallback-session",
          {
            providerFallback: preference as never,
          },
          initial.revision,
        ),
      );
      assert.equal(repo.get("fallback-session")?.revision, initial.revision);
      assert.equal(repo.get("fallback-session")?.providerFallback, undefined);
    }
  });

  it("returns defaults when ensuring a missing row", () => {
    const repo = createRepo("sess-1");
    const prefs = repo.ensure("sess-1");

    assert.equal(prefs.mode, "chat");
    assert.equal(prefs.planningMode, "off");
    assert.equal(prefs.webMode, "auto");
    assert.equal(prefs.memoryMode, "auto");
    assert.equal(prefs.thinkingLevel, "standard");
    assert.equal(prefs.toolAutonomy, "safe_auto");
    assert.equal(prefs.providerId, undefined);
    assert.equal(prefs.model, undefined);
    assert.equal(prefs.imageProviderId, undefined);
    assert.equal(prefs.imageModel, undefined);
    assert.equal(prefs.visionFallbackModel, undefined);
    assert.equal(prefs.orchestrationEnabled, true);
    assert.equal(prefs.orchestrationIntensity, "balanced");
    assert.equal(prefs.orchestrationVisibility, "summarized");
    assert.equal(prefs.orchestrationProviderPreference, "balanced");
    assert.equal(prefs.orchestrationReviewDepth, "off");
    assert.equal(prefs.orchestrationParallelism, "auto");
    assert.equal(prefs.codeAutoApply, "aggressive_auto");
  });

  it("round-trips patched base chat prefs fields", () => {
    const repo = createRepo("sess-1");
    const patched = repo.patch(
      "sess-1",
      {
        mode: "cowork",
        planningMode: "advisory",
        providerId: "glm",
        model: "glm-5",
        imageProviderId: "google",
        imageModel: "gemini-3.1-flash-image-preview",
        webMode: "quick",
        memoryMode: "off",
        thinkingLevel: "minimal",
        toolAutonomy: "manual",
        visionFallbackModel: "glm-vision",
        orchestrationEnabled: false,
        orchestrationIntensity: "deep",
        orchestrationVisibility: "explicit",
        orchestrationProviderPreference: "quality",
        orchestrationReviewDepth: "strict",
        orchestrationParallelism: "parallel",
        codeAutoApply: "manual",
      },
      "2026-03-07T00:00:00.000Z",
    );

    // The unified chat surface pins prefs.mode to "chat"; the live surface mode
    // is resolved by the auto-router (surfaceMode), not persisted per session.
    assert.equal(patched.mode, "chat");
    assert.equal(patched.planningMode, "advisory");
    assert.equal(patched.providerId, "glm");
    assert.equal(patched.model, "glm-5");
    assert.equal(patched.imageProviderId, "google");
    assert.equal(patched.imageModel, "gemini-3.1-flash-image-preview");
    assert.equal(patched.webMode, "quick");
    assert.equal(patched.memoryMode, "off");
    assert.equal(patched.thinkingLevel, "minimal");
    assert.equal(patched.toolAutonomy, "manual");
    assert.equal(patched.visionFallbackModel, "glm-vision");
    assert.equal(patched.orchestrationEnabled, false);
    assert.equal(patched.orchestrationIntensity, "deep");
    assert.equal(patched.orchestrationVisibility, "explicit");
    assert.equal(patched.orchestrationProviderPreference, "quality");
    assert.equal(patched.orchestrationReviewDepth, "strict");
    assert.equal(patched.orchestrationParallelism, "parallel");
    assert.equal(patched.codeAutoApply, "manual");

    const reloaded = repo.get("sess-1");
    assert.equal(reloaded?.planningMode, "advisory");
    assert.equal(reloaded?.toolAutonomy, "manual");
    assert.equal(reloaded?.imageProviderId, "google");
    assert.equal(reloaded?.imageModel, "gemini-3.1-flash-image-preview");
    assert.equal(reloaded?.visionFallbackModel, "glm-vision");
    assert.equal(reloaded?.orchestrationEnabled, false);
    assert.equal(reloaded?.orchestrationIntensity, "deep");
    assert.equal(reloaded?.orchestrationVisibility, "explicit");
    assert.equal(reloaded?.orchestrationProviderPreference, "quality");
    assert.equal(reloaded?.orchestrationReviewDepth, "strict");
    assert.equal(reloaded?.orchestrationParallelism, "parallel");
    assert.equal(reloaded?.codeAutoApply, "manual");
  });

  it("lists prefs for many sessions in one lookup", () => {
    const repo = createRepo("sess-1", "sess-2");
    repo.patch("sess-1", { mode: "cowork" }, "2026-03-07T00:00:00.000Z");
    repo.patch("sess-2", { mode: "code" }, "2026-03-07T00:00:01.000Z");

    const listed = repo.listBySessionIds(["sess-2", "missing", "sess-1", "sess-1"]);

    assert.equal(listed.size, 2);
    // Both sessions resolve to the unified "chat" surface regardless of the mode
    // passed to patch; the batch lookup itself is what this case exercises.
    assert.equal(listed.get("sess-1")?.mode, "chat");
    assert.equal(listed.get("sess-2")?.mode, "chat");
    assert.equal(repo.listBySessionIds([]).size, 0);
  });

  it("preserves existing prefs, clears dependent model fields, and handles legacy nullable controls", () => {
    const repo = createRepo("sess-1");
    const created = repo.ensure("sess-1", "2026-03-07T00:00:00.000Z");

    assert.equal(repo.ensure("sess-1", "2026-03-07T00:01:00.000Z").createdAt, created.createdAt);

    repo.patch(
      "sess-1",
      {
        providerId: "openai",
        model: "gpt-5.2",
        imageProviderId: "google",
        imageModel: "gemini-image",
        visionFallbackModel: "vision-model",
        orchestrationEnabled: false,
      },
      "2026-03-07T00:02:00.000Z",
    );

    const cleared = repo.patch(
      "sess-1",
      {
        providerId: "   ",
        imageProviderId: "   ",
        visionFallbackModel: "   ",
      },
      "2026-03-07T00:03:00.000Z",
    );

    assert.equal(cleared.providerId, undefined);
    assert.equal(cleared.model, undefined);
    assert.equal(cleared.imageProviderId, undefined);
    assert.equal(cleared.imageModel, undefined);
    assert.equal(cleared.visionFallbackModel, undefined);
    assert.equal(cleared.orchestrationEnabled, false);

    const internal = repo as unknown as {
      getStmt: { get: (...args: unknown[]) => unknown };
    };
    internal.getStmt = {
      get: () => ({
        session_id: "legacy",
        mode: "chat",
        planning_mode: "off",
        provider_id: null,
        model: null,
        image_provider_id: null,
        image_model: null,
        web_mode: "auto",
        memory_mode: "auto",
        thinking_level: "standard",
        speed_mode: undefined,
        subagent_policy: undefined,
        tool_autonomy: "safe_auto",
        vision_fallback_model: null,
        orchestration_enabled: 1,
        orchestration_intensity: "balanced",
        orchestration_visibility: "summarized",
        orchestration_provider_preference: "balanced",
        orchestration_review_depth: "standard",
        orchestration_parallelism: "auto",
        code_auto_apply: "aggressive_auto",
        created_at: "2026-03-07T00:00:00.000Z",
        updated_at: "2026-03-07T00:00:00.000Z",
      }),
    };
    assert.equal(repo.get("legacy")?.speedMode, "standard");
    assert.equal(repo.get("legacy")?.subagentPolicy, "ask_when_useful");

    internal.getStmt = { get: () => null };
    assert.equal(repo.get("malformed"), undefined);
  });

  it("throws when an adapter write cannot be read back", () => {
    const repo = createRepo("sess-unreadable");
    let reads = 0;
    const internal = repo as unknown as {
      getStmt: { get: (...args: unknown[]) => unknown };
      upsertStmt: { run: (...args: unknown[]) => unknown };
    };
    internal.getStmt = {
      get: () => {
        reads += 1;
        return reads === 1 ? undefined : { malformed: true };
      },
    };
    internal.upsertStmt = { run: () => ({ changes: 1 }) };

    assert.throws(() => repo.ensure("sess-unreadable", "2026-03-07T00:00:00.000Z"), /chat session prefs/);
  });

  it("rejects malformed list rows from the adapter", () => {
    const repo = createRepo();
    const internal = repo as unknown as {
      db: { prepare: (...args: unknown[]) => { all: (...args: unknown[]) => unknown } };
    };
    internal.db.prepare = () => ({ all: () => [null] });

    assert.throws(() => repo.listBySessionIds(["sess-corrupt"]), /Unexpected chat_session_prefs row shape/);
  });
});
