import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { AgentNoteRepository, NOTES_PER_PAGE } from "./agent-note-repo.js";
import { AgentProfileRepository } from "./agent-profile-repo.js";
import { ChatMessageRepository } from "./chat-message-repo.js";
import { ChatProjectRepository } from "./chat-project-repo.js";
import { ChatSessionLifecycleRepository } from "./chat-session-lifecycle-repo.js";
import { ChatSessionMetaRepository } from "./chat-session-meta-repo.js";
import { ChatSessionProjectRepository } from "./chat-session-project-repo.js";
import { ChatSideChatRepository } from "./chat-side-chat-repo.js";
import type { DatabaseClient } from "./db.js";
import { SessionRepository } from "./session-repo.js";

export function agentNoteSetup(db: DatabaseClient) {
  const notes = new AgentNoteRepository(db);
  const profiles = new AgentProfileRepository(db);
  const workspaceId = `workspace-${randomUUID()}`;
  const newAgent = () => {
    const name = `agent-${randomUUID()}`;
    return profiles.create({ roleId: name, name, title: "Helper", summary: "Helps" }).agentId;
  };
  const newChat = (inWorkspace = workspaceId, projectId?: string) => {
    const sessionId = `session-${randomUUID()}`;
    new SessionRepository(db).upsert({
      sessionId,
      sessionKey: sessionId,
      kind: "dm",
      channel: "chat",
      account: "operator",
      timestamp: new Date().toISOString(),
    });
    new ChatSessionLifecycleRepository(db).initialize({
      workspaceId: inWorkspace,
      sessionId,
      actorId: "operator-a",
      idempotencyKey: `initialize-${sessionId}`,
      correlationId: "initialize",
    });
    new ChatSessionMetaRepository(db).patch(sessionId, { origin: "operator" } as never);
    if (projectId) new ChatSessionProjectRepository(db).assign(sessionId, projectId);
    return sessionId;
  };
  const newProject = () =>
    new ChatProjectRepository(db).create({ workspaceId, name: `Project ${randomUUID()}`, workspacePath: "p" })
      .projectId;
  const prepare = (agentId: string, sessionId: string, title = "Tea", more = {}) =>
    notes.prepareWrite({
      agentId,
      sessionId,
      namespace: "default",
      title,
      upsert: false,
      trustLevel: "trusted_workspace",
      ...more,
    });
  const save = (agentId: string, sessionId: string, title = "Tea", content = "Likes green tea") =>
    notes.write({
      binding: prepare(agentId, sessionId, title),
      namespace: "default",
      title,
      content,
      upsert: false,
    });
  const titles = (agentId: string, sessionId: string, query?: string) =>
    notes.search({ agentId, sessionId, query, limit: 50 }).map(({ title }) => title);
  return { db, notes, profiles, workspaceId, newAgent, newChat, newProject, prepare, save, titles };
}

/** The same checks run on SQLite, a new PostgreSQL database and an upgraded one. */
export function agentNoteTests(open: () => DatabaseClient): void {
  const setup = () => agentNoteSetup(open());

  it("finds a note only for its own agent, workspace and project", () => {
    const { newAgent, newChat, newProject, save, titles } = setup();
    const [owner, other] = [newAgent(), newAgent()];
    const [projectId, otherProject] = [newProject(), newProject()];
    save(owner, newChat(), "Outside");
    save(owner, newChat(undefined, projectId), "Inside");
    assert.deepEqual(titles(owner, newChat()), ["Outside"]);
    assert.deepEqual(titles(owner, newChat(undefined, projectId)), ["Inside"]);
    assert.deepEqual(titles(owner, newChat(undefined, otherProject)), []);
    assert.deepEqual(titles(owner, newChat(`workspace-${randomUUID()}`)), []);
    assert.deepEqual(titles(other, newChat()), []);
    assert.deepEqual(titles(other, newChat(undefined, projectId)), []);
  });

  it("refuses a workspace that isn't the chat's", () => {
    const { notes, newAgent, newChat } = setup();
    const scope = { agentId: newAgent(), sessionId: newChat(), workspaceId: "someone-elses" };
    assert.throws(() => notes.search({ ...scope, limit: 5 }), /scope is unavailable/);
  });

  it("puts the best match first and leaves out notes without any of the words", () => {
    const { newAgent, newChat, save, titles } = setup();
    const [agentId, chat] = [newAgent(), newChat()];
    save(agentId, chat, "Release steps", "Tag, build, publish");
    save(agentId, chat, "Coffee", "Dark roast before a release");
    save(agentId, chat, "Birthday", "In May");
    assert.deepEqual(titles(agentId, chat, "release"), ["Release steps", "Coffee"]);
    assert.equal(titles(agentId, chat).length, 3);
  });

  it("replaces a note only when its current text was read", () => {
    const { notes, newAgent, newChat, prepare, save } = setup();
    const [agentId, chat] = [newAgent(), newChat()];
    const first = save(agentId, chat);
    assert.throws(() => prepare(agentId, chat, "Tea", { upsert: true }), /Read the current note/);
    const current = { upsert: true, expectedItemId: first.noteId, expectedSourceHash: first.sourceHash };
    const binding = prepare(agentId, chat, "Tea", current);
    const changed = notes.write({ binding, namespace: "default", title: "Tea", content: "Black tea", upsert: true });
    assert.deepEqual([changed.noteId, changed.content], [first.noteId, "Black tea"]);
    // The approval was for the text as it was then.
    assert.throws(
      () => notes.write({ binding, namespace: "default", title: "Tea", content: "Oolong", upsert: true }),
      /Read the current note/,
    );
  });

  it("refuses a write when the chat moved to another project after review", () => {
    const { db, notes, newAgent, newChat, newProject, prepare } = setup();
    const [agentId, chat] = [newAgent(), newChat()];
    const binding = prepare(agentId, chat);
    new ChatSessionProjectRepository(db).assign(chat, newProject());
    assert.throws(
      () => notes.write({ binding, namespace: "default", title: "Tea", content: "x", upsert: false }),
      /changed after review/,
    );
  });

  it("deletes the notes with the agent, and refuses one approved before", () => {
    const { notes, profiles, workspaceId, newAgent, newChat, prepare, save } = setup();
    const [agentId, chat] = [newAgent(), newChat()];
    save(agentId, chat);
    const late = prepare(agentId, chat, "Late");
    profiles.hardDelete(agentId);
    assert.deepEqual(notes.listForOperator(workspaceId, agentId).items, []);
    assert.throws(
      () => notes.write({ binding: late, namespace: "default", title: "Late", content: "x", upsert: false }),
      /no longer exists/,
    );
  });

  it("marks the chats that showed notes, with their side chats and copies", () => {
    const { db, notes, workspaceId, newAgent, newChat, newProject, save, titles } = setup();
    const [owner, other] = [newAgent(), newAgent()];
    const [chat, sideChat, deeper, copy, reading] = [newChat(), newChat(), newChat(), newChat(), newChat()];
    titles(owner, reading);
    assert.equal(notes.hasUsedNotes(reading), false, "an empty search showed nothing");
    save(owner, chat);
    for (const [parentSessionId, childSessionId] of [
      [chat, sideChat],
      [sideChat, deeper],
    ] as const) {
      new ChatSideChatRepository(db).upsert({
        sideChatId: `side-${randomUUID()}`,
        parentSessionId,
        childSessionId,
        workspaceId,
        createdFromSurface: "chat",
      });
    }
    notes.copyChatMarks(chat, copy);
    titles(owner, reading);
    for (const sessionId of [chat, sideChat, deeper, copy, reading]) {
      assert.equal(notes.hasUsedNotes(sessionId), true);
      assert.equal(notes.holdsOthersNotes(sessionId, owner), false);
      assert.equal(notes.holdsOthersNotes(sessionId, other), true);
      assert.equal(notes.holdsOthersNotes(sessionId, undefined), true);
    }
    new ChatSessionProjectRepository(db).assign(chat, newProject());
    assert.equal(notes.holdsOthersNotes(chat, owner), true, "its notes from outside the project are in this chat");
    assert.equal(notes.hasUsedNotes(newChat()), false);
  });

  it("refuses a note that shared memory would find too long, or that is empty", () => {
    const { notes, workspaceId, newAgent, newChat, prepare } = setup();
    const [agentId, chat] = [newAgent(), newChat()];
    const write = (title: string, content: string) =>
      notes.write({ binding: prepare(agentId, chat, title), namespace: "default", title, content, upsert: false });
    assert.throws(() => write("Long", "a".repeat(65_537)), /content is too long/);
    assert.throws(() => write("a".repeat(501), "Text"), /title is too long/);
    assert.throws(() => write("Empty", " "), /no text/);
    assert.deepEqual(notes.listForOperator(workspaceId, agentId).items, []);
    assert.equal(write("Longest", "a".repeat(65_536)).content.length, 65_536);
  });

  it("searches past the chats that hold notes, and never leaves out the chat that asks", () => {
    const { db, notes, workspaceId, newAgent, newChat, save } = setup();
    const messages = new ChatMessageRepository(db);
    const [marked, sideChat, open] = [newChat(), newChat(), newChat()];
    save(newAgent(), marked);
    new ChatSideChatRepository(db).upsert({
      sideChatId: `side-${randomUUID()}`,
      parentSessionId: marked,
      childSessionId: sideChat,
      workspaceId,
      createdFromSurface: "chat",
    });
    for (const [sessionId, content] of [
      [marked, "kingfisher kingfisher kingfisher"],
      [sideChat, "kingfisher kingfisher"],
      [open, "a kingfisher in a much longer message about other things"],
    ] as const) {
      messages.upsert({
        messageId: `message-${randomUUID()}`,
        sessionId,
        role: "user",
        actorType: "user",
        actorId: "operator",
        sourceAuthority: "operator",
        content,
        timestamp: new Date().toISOString(),
      });
    }
    const found = (options: object) =>
      messages.searchMessages("kingfisher", { workspaceId, limit: 1, ...options }).map((hit) => hit.sessionId);
    assert.deepEqual(found({}), [marked], "the operator's own search finds everything");
    assert.deepEqual(found({ withoutAgentNotesFor: open }), [open]);
    assert.deepEqual(found({ withoutAgentNotesFor: newChat(), excludeSessionId: marked }), [open]);
    assert.deepEqual(found({ withoutAgentNotesFor: marked }), [marked]);
    assert.equal(notes.hasUsedNotes(open), false);
  });

  it("lists every note once, a page at a time", () => {
    const { notes, workspaceId, newAgent, newChat, save } = setup();
    const [agentId, chat] = [newAgent(), newChat()];
    // Many of these share a time, so the order has to fall back on the ID.
    const saved = Array.from({ length: NOTES_PER_PAGE * 2 + 1 }, (_, index) => save(agentId, chat, `Note ${index}`));
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = notes.listForOperator(workspaceId, agentId, before);
      assert.ok(page.items.length <= NOTES_PER_PAGE);
      seen.push(...page.items.map(({ noteId }) => noteId));
      before = page.nextBefore;
    } while (before);
    assert.deepEqual(seen.sort(), saved.map(({ noteId }) => noteId).sort());
  });

  it("accepts an approved target whose fields come back in another order", () => {
    const { notes, newAgent, newChat, prepare, save } = setup();
    const [agentId, chat] = [newAgent(), newChat()];
    const { noteId, sourceHash } = save(agentId, chat);
    const replacing = { upsert: true, expectedItemId: noteId, expectedSourceHash: sourceHash };
    const binding = Object.fromEntries(Object.entries(prepare(agentId, chat, "Tea", replacing)).reverse()) as never;
    const changed = { namespace: "default", title: "Tea", content: "Black tea", upsert: true };
    assert.equal(notes.write({ binding, ...changed }).content, "Black tea");
  });

  it("lets the operator list and delete notes in one workspace", () => {
    const { notes, workspaceId, newAgent, newChat, save } = setup();
    const [owner, other, chat] = [newAgent(), newAgent(), newChat()];
    const { noteId } = save(owner, chat);
    assert.deepEqual(notes.listForOperator("elsewhere", owner).items, []);
    assert.equal(notes.delete("elsewhere", owner, noteId), false);
    assert.equal(notes.delete(workspaceId, other, noteId), false);
    assert.equal(notes.listForOperator(workspaceId, owner).items[0]?.sourceSessionId, chat);
    assert.equal(notes.delete(workspaceId, owner, noteId), true);
    assert.deepEqual(notes.listForOperator(workspaceId, owner).items, []);
  });
}
