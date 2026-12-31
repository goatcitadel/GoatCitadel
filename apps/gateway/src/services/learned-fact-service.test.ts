import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSqliteAsyncStorage, type Storage } from "@goatcitadel/storage";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LEARNED_FACT_ACTOR_ID, LearnedFactService } from "./learned-fact-service.js";
import { MemoryLifecycleService } from "./memory-lifecycle-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);

const chat = { workspaceId: "default", sessionId: "chat" };
const at = (turn: number, second = 0) => new Date(Date.UTC(2026, 11, 22, 12, turn, second)).toISOString();

let root: string;
let storage: Storage;
let memory: MemoryLifecycleService;
let service: LearnedFactService;
let envelopes: ReturnType<typeof vi.fn>;
let onError: ReturnType<typeof vi.fn>;
let sourcesCurrent: boolean;
let signals: unknown[];
let tasks: Promise<void>[];
const settings = { on: true, admin: true, memory: true, autonomyOff: false, profile: "local" };
let turns = 0;
/** Seconds since the last turn. */
let later = 0;

beforeEach(() => {
  Object.assign(settings, { on: true, admin: true, memory: true, autonomyOff: false, profile: "local" });
  turns = 0;
  later = 0;
  sourcesCurrent = true;
  signals = [];
  tasks = [];
  root = fs.mkdtempSync(path.join(os.tmpdir(), "gc-learned-facts-"));
  storage = storages.open({ transcriptsDir: path.join(root, "transcripts"), auditDir: path.join(root, "audit") });
  const store = createSqliteAsyncStorage(storage);
  envelopes = vi.fn(async () => ({}));
  onError = vi.fn();
  memory = new MemoryLifecycleService({
    context: {} as never,
    learned: { listChatSessionLearnedMemory: async () => ({ items: [], conflicts: [] }) } as never,
    registerBackgroundTask: (task) => tasks.push(task),
    maintenance: {} as never,
    admin: {
      gatewaySql: store.gatewaySql,
      memoryQualityIssues: store.memoryQualityIssues,
      tryParseJson: (raw: string | null | undefined, fallback: unknown) => (raw ? JSON.parse(raw) : fallback),
      requireFeatureEnabled: () => undefined,
      publishRealtime: async (_channel: string, _topic: string, payload: { type: string }) => {
        signals.push(payload.type);
      },
    } as never,
    learnings: store.memoryLearnings,
    recallStorage: store,
    isLearningRecallEnabled: async () => settings.memory,
    evidence: { createEnvelope: envelopes } as never,
    resolveLearnedMemoryPolicy: async () => ({ allowWrite: true, reason: "allowed" }),
    readTranscriptOrEmpty: async () => [],
    validateQueuedLearningCandidate: async () => sourcesCurrent,
  });
  service = create();
  openChat("chat");
});

afterEach(() => {
  storage.close();
  storages.cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});

function create() {
  return new LearnedFactService({
    storage: createSqliteAsyncStorage(storage),
    memory,
    memoryEnabled: () => settings.memory,
    readFeatureFlags: async () => ({
      learnedMemoryAutoSaveV1Enabled: settings.on,
      memoryLifecycleAdminV1Enabled: settings.admin,
      autonomyV1Disabled: settings.autonomyOff,
    }),
    deploymentProfile: () => settings.profile,
    now: () => new Date(at(turns, later)),
    onError,
  });
}

function openChat(sessionId: string, kind: "dm" | "group" = "dm") {
  storage.sessions.upsert({
    sessionId,
    sessionKey: sessionId,
    kind,
    channel: "mission",
    account: "operator",
    timestamp: at(0),
  } as never);
  storage.chatSessionMeta.ensure(sessionId, at(0), "default");
  storage.chatSessionMeta.patch(sessionId, { origin: "operator" });
}

/** One finished turn in which the operator said this. */
function say(content: string, options: { sessionId?: string; tool?: string; authority?: string } = {}) {
  turns += 1;
  later = 0;
  const sessionId = options.sessionId ?? "chat";
  const turnId = `turn-${turns}`;
  const base = { sessionId, timestamp: at(turns) };
  storage.chatMessages.upsert(
    {
      ...base,
      messageId: `user-${turns}`,
      role: "user",
      actorType: "user",
      actorId: "operator",
      sourceAuthority: (options.authority ?? "operator") as never,
      content,
    },
    at(turns),
  );
  storage.chatMessages.upsert(
    {
      ...base,
      messageId: `assistant-${turns}`,
      role: "assistant",
      actorType: "agent",
      actorId: "assistant",
      sourceAuthority: "agent_proposed",
      content: "Noted.",
    },
    at(turns, 1),
  );
  storage.chatTurnTraces.create({
    turnId,
    sessionId,
    ...(turns > 1 && sessionId === "chat" ? { parentTurnId: `turn-${turns - 1}` } : {}),
    userMessageId: `user-${turns}`,
    assistantMessageId: `assistant-${turns}`,
    status: "completed",
    mode: "chat",
    webMode: "off",
    memoryMode: "auto",
    thinkingLevel: "standard",
    finishedAt: at(turns, 2),
    completion: { status: "complete", providerCallCount: 0, repaired: false },
  });
  if (options.tool)
    storage.chatToolRuns.create({
      toolRunId: `tool-${turns}`,
      turnId,
      sessionId,
      toolName: options.tool,
      status: "executed",
      startedAt: at(turns),
      finishedAt: at(turns, 1),
    } as never);
  return { turnId, messageId: `user-${turns}`, content, sessionId };
}

/** What the Gateway does after a turn: the exact-words capture, then this service. */
async function finish(turn: ReturnType<typeof say>) {
  const { turnId, messageId, content, sessionId } = turn;
  await memory.captureNaturalChatMemoryIntent({ workspaceId: "default", sessionId, turnId, messageId, content });
  await service.saveFromTurn({ workspaceId: "default", sessionId, turnId });
}
const tell = async (content: string, options?: Parameters<typeof say>[1]) => {
  const turn = say(content, options);
  await service.noteTurn();
  await finish(turn);
};

/** A background review's summary of the given turns. */
async function reviewed(fact: string, turnIds: string[], extra: Record<string, unknown> = {}) {
  const candidate = await memory.proposeTraceMemoryCandidate(
    {
      workspaceId: "default",
      candidateType: "operator_preference",
      proposedInsight: fact,
      confidence: 0.9,
      sourceText: "Completed private Chat work.",
      sourceSessionId: "chat",
      sourceRefs: turnIds.map((sourceRef) => ({ sourceType: "turn" as const, sourceRef })),
      metadata: {
        source: "background_learning_queue",
        learningJobId: "blj-1",
        learningReviewSources: turnIds.map((sourceTurnId) => ({ sourceTurnId, sessionId: "chat" })),
        learnedFact: true,
        ...extra,
      },
    },
    "background-reviewer",
    "agent_proposed",
    { deferEmbedding: true },
  );
  if (!extra.skipSave) await service.saveCandidates([candidate.candidateId], "default");
  return candidate.candidateId;
}

const saved = async () => (await memory.listMemoryLearnings({ status: "trusted" })).map((item) => item.insight);
const notices = async () => (await service.list("chat", "default")).items;
async function act(action: "undo" | "save" | "dismiss", index = 0) {
  const { candidateId, revision } = (await notices())[index]!;
  return await service.change({ ...chat, candidateId, revision, actorId: "operator-1" }, action);
}

describe("lessons from local compaction", () => {
  const fix = "Checking the schema before import fixed the duplicate invoice bug.";
  async function compact() {
    const previous = say("Please review the import.");
    const source = say(fix);
    const window = { ...chat, turnIds: [previous.turnId, source.turnId], local: true, sourceHash: "window-hash" };
    memory.schedulePrecompactionFlush(window);
    await Promise.all(tasks);
    memory.schedulePrecompactionFlush(window);
    await Promise.all(tasks);
    const pending = await memory.listTraceMemoryCandidates({ ...chat, status: "proposed" });
    expect(pending).toHaveLength(1);
    const proposal = pending[0]!;
    expect(proposal).toMatchObject({
      sourceMessageId: source.messageId,
      candidateType: "workflow",
      proposedInsight: fix,
      sourceRefs: expect.arrayContaining([{ sourceType: "turn", sourceRef: source.turnId }]),
      metadata: {
        compactionLesson: "successful_strategy",
        sourceHash: "window-hash",
        embeddingStatus: "deferred_until_review",
      },
    });
    return {
      candidateId: proposal.candidateId,
      review: { workspaceId: chat.workspaceId, expectedReviewHash: proposal.reviewHash! },
      source,
    };
  }

  it("makes a reviewed workflow available in another private chat, never through automatic fact saving", async () => {
    openChat("next");
    openChat("shared", "group");
    const recall = (sessionId: string, workspaceId = "default") =>
      memory.collectTrustedRecallSources({ workspaceId, sessionId });
    const { candidateId, review } = await compact();
    await service.saveCandidates([candidateId], chat.workspaceId);
    await expect(
      memory.promoteTraceMemoryCandidate(candidateId, LEARNED_FACT_ACTOR_ID, review, { automatic: true }),
    ).rejects.toThrow("Review this lesson");
    await expect(memory.promoteTraceMemoryCandidate(candidateId)).rejects.toThrow("Review this lesson");
    expect(await recall("next")).toEqual([]);
    const learning = await memory.promoteTraceMemoryCandidate(candidateId, "operator-1", review);
    expect(learning).toMatchObject({ type: "workflow", status: "trusted", authority: "operator" });
    expect(await recall("next")).toMatchObject([{ learningId: learning.learningId, content: fix }]);
    expect(await recall("shared")).toEqual([]);
    expect(await recall("next", "another-workspace")).toEqual([]);
  });

  it("rechecks the memory switch before editing or saving a lesson", async () => {
    const { candidateId, review } = await compact();
    settings.memory = false;
    await expect(
      memory.editTraceMemoryCandidate(
        candidateId,
        { ...review, proposedInsight: "Check the invoice schema before importing." },
        "operator-1",
      ),
    ).rejects.toThrow("no longer eligible");
    await expect(memory.promoteTraceMemoryCandidate(candidateId, "operator-1", review)).rejects.toThrow(
      "no longer eligible",
    );
    expect(await saved()).toEqual([]);
  });

  it("refuses a stale lesson when the operator's original message changes", async () => {
    const { candidateId, review, source } = await compact();
    storage.chatMessages.upsert(
      {
        sessionId: source.sessionId,
        messageId: source.messageId,
        timestamp: at(2),
        role: "user",
        actorType: "user",
        actorId: "operator",
        sourceAuthority: "operator",
        content: "The import problem remains open.",
      },
      at(3),
    );
    await expect(memory.promoteTraceMemoryCandidate(candidateId, "operator-1", review)).rejects.toThrow(
      "source of this memory suggestion changed",
    );
    expect(await saved()).toEqual([]);
  });
});

describe("saving without asking", () => {
  it("saves what the operator said and records that nobody approved it", async () => {
    await tell("I prefer 24-hour times.");
    expect(await memory.listMemoryLearnings({})).toEqual([
      expect.objectContaining({
        insight: "I prefer 24-hour times.",
        status: "trusted",
        authority: "trusted_lifecycle",
      }),
    ]);
    expect(await notices()).toEqual([
      expect.objectContaining({
        state: "saved",
        text: "You prefer 24-hour times.",
        messageId: "user-1",
        reason: "From what you said in this chat.",
      }),
    ]);
    expect(envelopes).toHaveBeenCalledWith(
      expect.objectContaining({
        eventKind: "memory_write",
        metadata: expect.objectContaining({ status: "promoted", automatic: true, savedBy: LEARNED_FACT_ACTOR_ID }),
      }),
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it("saves a review's summary only when the operator's own words say it", async () => {
    await service.noteTurn();
    say("Plan the week. I like bullet points.");
    say("Thanks");
    await reviewed("The operator prefers answers in bullet points.", ["turn-1", "turn-2"]);
    await reviewed("The operator prefers long tables.", ["turn-1", "turn-2"]);
    expect(await saved()).toEqual(["The operator prefers answers in bullet points."]);
    expect(await notices()).toEqual([expect.objectContaining({ messageId: "user-1", state: "saved" })]);
  });

  it("does not save the same fact twice", async () => {
    await tell("I prefer 24-hour times.");
    const repeat = await reviewed("The operator prefers 24-hour times.", ["turn-1"]);
    await tell("Remember that I prefer 24-hour times.");
    expect(await saved()).toHaveLength(1);
    expect(await memory.getTraceMemoryCandidate(repeat, "default")).toMatchObject({
      status: "rejected",
      actorId: LEARNED_FACT_ACTOR_ID,
    });
    expect(await notices()).toHaveLength(1);
  });

  it("finds a repeat even when both arrive together", async () => {
    say("I prefer 24-hour times.");
    await Promise.all([
      reviewed("The operator prefers 24-hour times.", ["turn-1"]),
      reviewed("The user prefers 24-hour times.", ["turn-1"]),
    ]);
    expect(await saved()).toHaveLength(1);
  });

  it.each([
    ["the setting is off", { on: false }],
    ["autonomy is off", { autonomyOff: true }],
    ["the install is shared remotely", { profile: "remote_hardened" }],
    ["memory is off", { memory: false }],
  ])("asks for everything when %s", async (_label, change) => {
    Object.assign(settings, change);
    await tell("I prefer 24-hour times.");
    expect(await saved()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it("stops when the setting is switched off while it checks", async () => {
    say("I prefer 24-hour times.");
    const original = memory.readFactHistory.bind(memory);
    vi.spyOn(memory, "readFactHistory").mockImplementation(async (...args) => {
      settings.on = false;
      return await original(...args);
    });
    await reviewed("The operator prefers 24-hour times.", ["turn-1"]);
    vi.restoreAllMocks();
    expect(await saved()).toEqual([]);
  });

  it("waits, as before, when an earlier turn read something from outside", async () => {
    await tell("Summarise this page", { tool: "browser.search" });
    await tell("I prefer 24-hour times.");
    expect(await saved()).toEqual([]);
    expect(await notices()).toEqual([]);
    expect(await memory.listTraceMemoryCandidates({ status: "proposed" })).toHaveLength(1);
  });

  it("never takes someone else's message for the operator's", async () => {
    say("I prefer 24-hour times.", { authority: "external_channel" });
    await reviewed("The operator prefers 24-hour times.", ["turn-1"]);
    expect(await saved()).toEqual([]);
  });

  it("leaves maintenance plans and proposals from before this feature alone", async () => {
    say("I prefer 24-hour times.");
    await reviewed("The operator prefers 24-hour times.", ["turn-1"], { learnedFact: undefined });
    await reviewed("The operator prefers 24-hour times!", ["turn-1"], { governedMemoryPlan: { operation: "add" } });
    expect(await saved()).toEqual([]);
  });

  it("reports a source that changed and keeps the proposal", async () => {
    say("I prefer 24-hour times.");
    sourcesCurrent = false;
    const id = await reviewed("The operator prefers 24-hour times.", ["turn-1"]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(id, expect.any(Error));
    expect(await memory.getTraceMemoryCandidate(id, "default")).toMatchObject({ status: "proposed" });
  });
});

describe("asking", () => {
  it.each([
    [
      "I'm allergic to penicillin.",
      "You are allergic to penicillin.",
      "Health details are saved only when you say so.",
    ],
    [
      "Remember that my sister likes jazz.",
      "Your sister likes jazz.",
      "Details about other people are saved only when you say so.",
    ],
    [
      "Remember that the deploy is on Friday.",
      "The deploy is on Friday.",
      "It isn’t clearly about you, so it didn’t save by itself.",
    ],
  ])("asks about %s", async (message, text, reason) => {
    await tell(message);
    expect(await saved()).toEqual([]);
    expect(await notices()).toEqual([expect.objectContaining({ state: "asks", text, reason })]);
    await act("save");
    expect(await memory.listMemoryLearnings({})).toEqual([
      expect.objectContaining({ status: "trusted", authority: "operator" }),
    ]);
    expect(await notices()).toEqual([expect.objectContaining({ state: "saved", text })]);
  });

  it("tells an open Chat that there is a question", async () => {
    const turn = say("I'm allergic to penicillin.");
    await memory.captureNaturalChatMemoryIntent({ ...chat, ...turn });
    expect(signals).toEqual([]);
    await service.saveFromTurn({ ...chat, turnId: turn.turnId });
    expect(signals).toEqual(["memory_trace_candidate_proposed"]);
  });

  it("asks once when the message and the review say the same", async () => {
    await tell("I'm allergic to penicillin.");
    await reviewed("The operator is allergic to penicillin.", ["turn-1"]);
    expect(await notices()).toHaveLength(1);
  });

  it("will not save something that looks like a password, even when asked", async () => {
    await tell("Remember that my garage code is 9921.");
    expect(await notices()).toEqual([expect.objectContaining({ state: "asks", canSave: false })]);
    await expect(act("save")).rejects.toThrow(/password or code/);
    await act("dismiss");
    expect(await saved()).toEqual([]);
    expect(await notices()).toEqual([expect.objectContaining({ state: "declined" })]);
  });

  it("asks before replacing a saved preference, and replaces it", async () => {
    await tell("I prefer short replies.");
    await tell("I prefer detailed replies.");
    expect(await saved()).toEqual(["I prefer short replies."]);
    const ask = (await notices()).findIndex((item) => item.state === "asks");
    expect((await notices())[ask]).toMatchObject({ reason: "Saving it replaces “You prefer short replies.”" });
    await act("save", ask);
    expect(await saved()).toEqual(["I prefer detailed replies."]);
  });

  it("asks when a fact may contradict a saved one", async () => {
    await tell("I prefer dark roast coffee.");
    await tell("I prefer light roast coffee.");
    expect(await saved()).toEqual(["I prefer dark roast coffee."]);
    expect(await notices()).toContainEqual(
      expect.objectContaining({
        state: "asks",
        reason: "You already saved “You prefer dark roast coffee.” Saving this keeps both.",
      }),
    );
  });
});

describe("Undo and Don't save", () => {
  it("keeps an undone fact away", async () => {
    await tell("I prefer 24-hour times.");
    await act("undo");
    expect(await saved()).toEqual([]);
    expect(await notices()).toEqual([
      expect.objectContaining({ state: "undone", reason: "Chat won’t use it or save it by itself again." }),
    ]);
    await reviewed("The operator prefers 24-hour times.", ["turn-1"]);
    expect(await notices()).toHaveLength(1);
    await tell("Remember that I prefer 24-hour times.");
    expect(await saved()).toEqual([]);
    expect(await notices()).toContainEqual(
      expect.objectContaining({ state: "asks", reason: "You removed or turned down something like this before." }),
    );
  });

  it("hears an Undo given while a repeat was being checked", async () => {
    await tell("I prefer 24-hour times.");
    say("I prefer 24-hour times. I like dark charts.");
    const [item] = await notices();
    const read = memory.readFactHistory.bind(memory);
    vi.spyOn(memory, "readFactHistory").mockImplementationOnce(async () => {
      await service.change(
        { ...chat, candidateId: item!.candidateId, revision: item!.revision, actorId: "operator-1" },
        "undo",
      );
      // The first look finds nothing, as if the Undo had come a moment later.
      return { ...(await read("default", { ignoreRejectionsBy: "", limit: 10 })), saved: [], declined: [] };
    });
    await reviewed("The operator prefers 24-hour times.", ["turn-1"]);
    expect(await saved()).toEqual([]);
  });

  it("still remembers after hundreds of newer lessons", { timeout: 60_000 }, async () => {
    await tell("I prefer 24-hour times.");
    await tell("I'm allergic to penicillin.");
    await act(
      "dismiss",
      (await notices()).findIndex((item) => item.state === "asks"),
    );
    const [first] = storage.memoryLearnings.list({ workspaceId: "default" });
    for (let index = 0; index < 600; index += 1)
      storage.memoryLearnings.insert({
        ...first!,
        learningId: `filler-${index}`,
        key: `filler-${index}`,
        insight: `Topic${index} notes`,
        updatedAt: new Date(Date.now() + 60_000 + index).toISOString(),
      });
    expect(await notices()).toContainEqual(
      expect.objectContaining({ state: "saved", text: "You prefer 24-hour times." }),
    );
    await tell("Remember that I prefer 24-hour times.");
    expect((await memory.listTraceMemoryCandidates({ status: "rejected" })).map((item) => item.actorId)).toContain(
      LEARNED_FACT_ACTOR_ID,
    );
  });

  it("does not bring up again what was turned down", async () => {
    await tell("I'm allergic to penicillin.");
    await act("dismiss");
    await reviewed("The operator is allergic to penicillin.", ["turn-1"]);
    expect(await notices()).toEqual([expect.objectContaining({ state: "declined" })]);
  });

  it("answers a second click the same and refuses a stale one", async () => {
    await tell("I prefer 24-hour times.");
    const [item] = await notices();
    const input = { ...chat, candidateId: item!.candidateId, actorId: "operator-1" };
    await expect(service.change({ ...input, revision: "0".repeat(64) }, "undo")).rejects.toThrow(/changed/);
    expect(await service.change({ ...input, revision: item!.revision }, "undo")).toEqual({ status: "done" });
    expect(await service.change({ ...input, revision: item!.revision }, "undo")).toEqual({ status: "done" });
  });

  it("works only in the chat it came from", async () => {
    await tell("I prefer 24-hour times.");
    openChat("other");
    openChat("room", "group");
    const [item] = await notices();
    const input = { candidateId: item!.candidateId, revision: item!.revision, actorId: "operator-1" };
    for (const sessionId of ["other", "room"]) {
      expect(await service.list(sessionId)).toEqual({ items: [] });
      await expect(service.change({ ...input, sessionId }, "undo")).rejects.toMatchObject({ code: "ENTITY_NOT_FOUND" });
    }
    await expect(service.list("chat", "elsewhere")).rejects.toMatchObject({ code: "ENTITY_NOT_FOUND" });
    expect(await saved()).toHaveLength(1);
  });

  it("still offers Undo after the setting is switched off", async () => {
    await tell("I prefer 24-hour times.");
    settings.on = false;
    await act("undo");
    expect(await saved()).toEqual([]);
  });
});

describe("recovery", () => {
  it("saves what a stopped Gateway left waiting, but nothing older than a day", async () => {
    const turn = say("I prefer 24-hour times.");
    await memory.captureNaturalChatMemoryIntent({
      ...chat,
      turnId: turn.turnId,
      messageId: turn.messageId,
      content: turn.content,
    });
    await create().recoverPending(new Date(Date.now() + 25 * 60 * 60 * 1_000));
    expect(await saved()).toEqual([]);
    await create().recoverPending();
    expect(await saved()).toEqual(["I prefer 24-hour times."]);
  });

  it("leaves alone what was said while it was off", async () => {
    settings.on = false;
    await tell("I prefer 24-hour times.");
    await service.recoverPending(new Date(Date.now() + 1_000));
    settings.on = true;
    later = 30;
    await service.recoverPending(new Date(Date.now() + 10 * 60_000));
    expect(await saved()).toEqual([]);
  });

  it.each(["a restart", "a quick switch"])("leaves alone what was said while it was off, after %s", async (how) => {
    settings.on = false;
    await tell("I prefer 24-hour times.");
    settings.on = true;
    later = 30;
    if (how === "a restart") service = create();
    await service.recoverPending();
    expect(await saved()).toEqual([]);
    await tell("I prefer 24-hour times.");
    expect(await saved()).toEqual(["I prefer 24-hour times."]);
  });

  it.each(["a restart", "a quick switch"])("asks about it when the review of it ran late, after %s", async (how) => {
    settings.on = false;
    say("I prefer 24-hour times.");
    await service.noteTurn();
    settings.on = true;
    later = 30;
    if (how === "a restart") service = create();
    await reviewed("The operator prefers 24-hour times.", ["turn-1"]);
    expect(await saved()).toEqual([]);
  });

  it("saves what was said while it was on when the review ran after a restart", async () => {
    say("I prefer 24-hour times.");
    await service.noteTurn();
    later = 30;
    service = create();
    await reviewed("The operator prefers 24-hour times.", ["turn-1"]);
    expect(await saved()).toEqual(["The operator prefers 24-hour times."]);
  });

  it("does not save when it was switched off and on while the save was being checked", async () => {
    const turn = say("I prefer 24-hour times.");
    await service.noteTurn();
    const read = memory.readFactHistory.bind(memory);
    vi.spyOn(memory, "readFactHistory").mockImplementationOnce(async (...args) => {
      settings.on = false;
      await service.noteTurn();
      settings.on = true;
      later = 30;
      await service.noteTurn();
      return await read(...args);
    });
    await finish(turn);
    expect(await saved()).toEqual([]);
  });

  it("looks once at the start for turns that begin together", async () => {
    await service.noteTurn();
    later = 30;
    service = create();
    await Promise.all([service.noteTurn(), service.noteTurn(), service.recoverPending()]);
    expect(storage.systemSettings.get("learned_facts_open_since_v1")?.value).toBe(at(0));
  });

  it("never fails a turn when it can't record the setting", async () => {
    const failing = vi.spyOn(storage.systemSettings, "set").mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(await service.noteTurn()).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
    failing.mockRestore();
    expect(await service.noteTurn()).toBe(true);
  });

  it("gives up after three failures", async () => {
    sourcesCurrent = false;
    say("I prefer 24-hour times.");
    await service.noteTurn();
    settings.on = false;
    // Filed but not tried: saving is off for the moment, and nobody has looked.
    await reviewed("The operator prefers 24-hour times.", ["turn-1"], { skipSave: true });
    settings.on = true;
    const now = Date.now();
    for (let pass = 0; pass < 5; pass += 1) await service.recoverPending(new Date(now + pass * 6 * 60_000));
    expect(onError).toHaveBeenCalledTimes(3);
  });
});
