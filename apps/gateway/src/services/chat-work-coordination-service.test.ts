import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResearchSearchResponse, ToolInvokeRequest } from "@goatcitadel/contracts";
import type { ShareableOfficialSearch } from "@goatcitadel/policy-engine";
import { createSqliteAsyncStorage, Storage, type AsyncStorage } from "@goatcitadel/storage";
import { ChatWorkCoordinationService, composeWorkCoordinationRoutes } from "./chat-work-coordination-service.js";

type Search = ShareableOfficialSearch["search"];
type Claims = AsyncStorage["chatWorkClaims"];
type AttemptStatus = NonNullable<ResearchSearchResponse["providerAttempts"]>[number]["status"];

const AT = "2026-12-25T10:00:00.000Z";
const SEARCH: Search = { query: "release date", mode: "quick", providers: ["brave"], maxResults: 5 };
/** Far more than any step takes, so that a slow computer changes nothing. A test about a limit sets its own. */
const NO_HURRY = { shareWaitMs: 600_000, recordLimitMs: 600_000 };
let storage: AsyncStorage;
let directory: string;

beforeAll(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "goat-work-coordination-"));
  storage = createSqliteAsyncStorage(
    new Storage({
      dbPath: path.join(directory, "runtime.db"),
      transcriptsDir: path.join(directory, "transcripts"),
      auditDir: path.join(directory, "audit"),
    }),
  );
}, 120_000);
afterAll(async () => {
  await storage?.close();
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

/** What Brave gave, and what came of Parallel when the search named it too. */
function answer(
  title = "Out on Friday",
  status: AttemptStatus = "succeeded",
  parallel?: AttemptStatus,
): ResearchSearchResponse {
  const attempt = { startedAt: AT, completedAt: AT, latencyMs: 1, resultCount: 1 };
  return {
    query: SEARCH.query,
    generatedAt: AT,
    providerAttempts: [
      { ...attempt, provider: "brave", status },
      ...(parallel ? [{ ...attempt, provider: "parallel" as const, status: parallel, resultCount: 0 }] : []),
    ],
    accounting: {
      scope: "response_local",
      persistence: "not_persisted",
      cost: "unknown",
      outboundRequests: [{ provider: "brave", requestCount: 1 }],
    },
    results: [
      { title, url: "https://example.com/", engine: "brave", retrievedAt: AT, confidence: 1, citations: [] },
    ] as ResearchSearchResponse["results"],
    engineStatuses: [],
    warnings: [],
  };
}

const soon = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 60_000 });

/** A provider the test answers by hand. */
function provider() {
  const { promise, resolve, reject } = Promise.withResolvers<ResearchSearchResponse>();
  const run = vi.fn(() => promise);
  return { run, resolve, reject };
}

describe("chats that work on the same things", { timeout: 120_000 }, () => {
  let pending: Set<Promise<void>>;
  let service: ChatWorkCoordinationService;
  let routes: ReturnType<typeof composeWorkCoordinationRoutes>;
  const registerBackgroundTask = (task: Promise<void>) => {
    pending.add(task);
    void task.finally(() => pending.delete(task));
  };
  const settled = async () => {
    while (pending.size > 0) await Promise.all(pending);
  };
  const build = (chatWorkClaims = storage.chatWorkClaims, limits: Partial<typeof NO_HURRY> = {}) =>
    new ChatWorkCoordinationService({
      storage: { chatWorkClaims, chatSessionProjects: storage.chatSessionProjects },
      registerBackgroundTask,
      ...NO_HURRY,
      ...limits,
    });
  /** The real records with some steps changed. */
  const changed = (steps: Partial<Claims>) =>
    new Proxy(storage.chatWorkClaims, { get: (target, name: keyof Claims) => steps[name] ?? target[name] });
  const claimsOf = ({ sessionId }: ToolInvokeRequest) =>
    storage.db.prepare("SELECT claim_id FROM chat_work_claims WHERE session_id = ?").all(sessionId);

  beforeEach(() => {
    pending = new Set();
    service = build();
    routes = composeWorkCoordinationRoutes(storage);
  });
  afterEach(settled);

  async function chat(title?: string, workspaceId = "default"): Promise<ToolInvokeRequest & { runId: string }> {
    const sessionId = `chat-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;
    await storage.sessions.upsert({
      sessionId,
      sessionKey: `mission:operator:${sessionId}`,
      kind: "dm",
      channel: "mission",
      account: "operator",
      timestamp: AT,
    });
    await storage.chatSessionMeta.ensure(sessionId, AT, workspaceId);
    if (title) await storage.chatSessionMeta.patch(sessionId, { title }, AT);
    await storage.durableRuns.createRun({
      runId,
      workflowKey: "chat.turn.execute",
      payload: { version: "chat.turn.execute.v2", workspaceId, sessionId },
    });
    await lease(runId);
    return { toolName: "browser.search", args: {}, agentId: "assistant", sessionId, runId, workspaceId };
  }
  const newProject = async () => {
    const name = `Project ${randomUUID()}`;
    return (await storage.chatProjects.create({ workspaceId: "default", name, workspacePath: name })).projectId;
  };
  const lease = (runId: string) =>
    storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
      runId,
      workerId: `worker-${randomUUID()}`,
      leaseDurationMs: 600_000,
    });
  const archive = (sessionId: string) =>
    storage.chatSessionMeta.patch(sessionId, { lifecycleStatus: "archived", archivedAt: AT }, new Date().toISOString());
  const items = async (sessionId: string) => (await routes.getChatWorkCoordination(sessionId)).items;
  /** What the chat list shows of this chat's wait, once it has started. */
  const waiting = (sessionId: string) =>
    soon(async () => expect(await items(sessionId)).toMatchObject([{ kind: "search_wait" }]));

  function search(
    request: ToolInvokeRequest,
    run: () => Promise<ResearchSearchResponse>,
    options: {
      search?: Partial<Search>;
      allowed?: () => Promise<void>;
      hasKeys?: () => Promise<boolean>;
      from?: ChatWorkCoordinationService;
    } = {},
  ): Promise<ResearchSearchResponse> {
    return (options.from ?? service).hooks().shareOfficialSearch({
      request,
      search: { ...SEARCH, ...options.search },
      run,
      assertStillAllowed: options.allowed ?? (async () => undefined),
      hasKeysFor: options.hasKeys ?? (async () => true),
    });
  }

  describe("the same search at the same moment", () => {
    it("asks the provider once and answers both chats", async () => {
      const [first, second, third] = [await chat("Release plan"), await chat(), await chat()];
      const brave = provider();
      const unused = vi.fn(async () => answer("Asked again"));
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const theirs = [search(second, unused), search(third, unused, { search: { query: " release date " } })];
      await waiting(second.sessionId);
      await waiting(third.sessionId);
      expect(await items(second.sessionId)).toEqual([
        { kind: "search_wait", sessionId: first.sessionId, title: "Release plan" },
      ]);
      expect(await items(first.sessionId)).toEqual([]);

      brave.resolve(answer());
      expect(await mine).toEqual(answer());
      for (const shared of await Promise.all(theirs)) {
        expect(shared.results).toEqual(answer().results);
        // This chat sent nothing, and its record says where the answer came from.
        expect(shared.accounting?.outboundRequests).toEqual([]);
        expect(shared.warnings).toEqual(["This answer came from the same search in another chat."]);
      }
      expect(unused).not.toHaveBeenCalled();
      expect(await items(second.sessionId)).toEqual([]);
    });

    it("gives each chat its own copy", async () => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const theirs = search(second, vi.fn());
      await waiting(second.sessionId);
      brave.resolve(answer());
      (await mine).results.length = 0;
      expect((await theirs).results).toHaveLength(1);
    });

    it.each<[string, Partial<Search>]>([
      ["other words", { query: "release dates" }],
      ["other providers", { providers: ["brave", "parallel"] }],
      ["another order of providers", { providers: ["parallel", "brave"] }],
      ["another number of results", { maxResults: 6 }],
      ["another period", { freshness: "week" as Search["freshness"] }],
      ["another mode", { mode: "research" }],
    ])("keeps a search with %s apart", async (_label, change) => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const own = vi.fn(async () => answer("Own"));
      expect((await search(second, own, { search: change })).results[0]?.title).toBe("Own");
      brave.resolve(answer());
      await mine;
    });

    it("searches again later instead of reusing an old answer", async () => {
      const [first, second] = [await chat(), await chat()];
      await search(first, async () => answer("Old"));
      expect((await search(second, async () => answer("New"))).results[0]?.title).toBe("New");
    });

    it("lets exactly one waiting chat take over when the first search fails", async () => {
      const chats = [await chat(), await chat(), await chat()] as const;
      const [failing, next] = [provider(), provider()];
      const mine = search(chats[0], failing.run);
      await soon(() => expect(failing.run).toHaveBeenCalledOnce());
      const others = [search(chats[1], next.run), search(chats[2], next.run)];
      await waiting(chats[1].sessionId);
      await waiting(chats[2].sessionId);
      failing.reject(new Error("provider down"));
      await expect(mine).rejects.toThrow("provider down");
      await soon(() => expect(next.run).toHaveBeenCalledOnce());
      next.resolve(answer("Second try"));
      expect((await Promise.all(others)).map(({ results }) => results[0]?.title)).toEqual(["Second try", "Second try"]);
      expect(next.run).toHaveBeenCalledOnce();
    });

    it("hands over an answer when the only other provider has no key", async () => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const own = vi.fn(async () => answer("Own"));
      const theirs = search(second, own);
      await waiting(second.sessionId);
      brave.resolve(answer("Shared", "succeeded", "unavailable"));
      await mine;
      expect((await theirs).results[0]?.title).toBe("Shared");
      expect(own).not.toHaveBeenCalled();
    });

    it.each<[string, ResearchSearchResponse]>([
      ["a provider failed", answer("Partly", "succeeded", "upstream_error")],
      ["nothing was found", { ...answer(), results: [] }],
    ])("does not hand over an answer when %s", async (_label, poor) => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const own = vi.fn(async () => answer("Own"));
      const theirs = search(second, own);
      await waiting(second.sessionId);
      brave.resolve(poor);
      expect(await mine).toEqual(poor);
      expect((await theirs).results[0]?.title).toBe("Own");
    });

    it("stops waiting as soon as the other chat is archived, stopped or taken over by another worker", async () => {
      const ends: ((first: { sessionId: string; runId: string }) => Promise<unknown>)[] = [
        ({ sessionId }) => archive(sessionId),
        ({ runId }) => storage.durableRuns.updateRun({ runId, status: "cancelled", clearLease: true }),
        async ({ runId }) => {
          await storage.durableRuns.updateRun({ runId, status: "queued", clearLease: true });
          await lease(runId);
        },
      ];
      for (const end of ends) {
        const [first, second] = [await chat(), await chat()];
        const brave = provider();
        const mine = search(first, brave.run);
        await soon(() => expect(brave.run).toHaveBeenCalledOnce());
        const own = vi.fn(async () => answer("Own"));
        const theirs = search(second, own);
        await waiting(second.sessionId);
        await end(first);
        expect((await theirs).results[0]?.title).toBe("Own");
        // The late answer still belongs to the chat that asked for it, and to nobody else.
        brave.resolve(answer("Late"));
        expect((await mine).results[0]?.title).toBe("Late");
        await settled();
      }
    });

    it.each<[string, (first: ToolInvokeRequest) => Parameters<typeof search>[2]]>([
      [
        "the other chat is archived during the last check",
        ({ sessionId }) => ({ allowed: async () => void (await archive(sessionId)) }),
      ],
      ["the waiting chat has no key for the provider that gave it", () => ({ hasKeys: async () => false })],
    ])("does not hand over an answer when %s", async (_label, options) => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const own = vi.fn(async () => answer("Own"));
      const theirs = search(second, own, options(first));
      await waiting(second.sessionId);
      brave.resolve(answer("Shared"));
      await mine;
      expect((await theirs).results[0]?.title).toBe("Own");
    });

    it("takes an answer that is recorded a moment before it arrives", async () => {
      const [first, second] = [await chat(), await chat()];
      const arrives = Promise.withResolvers<void>();
      const seen: string[] = [];
      const from = build(
        changed({
          answerSearch: async (...input) => {
            const recorded = await storage.chatWorkClaims.answerSearch(...input);
            await arrives.promise;
            return recorded;
          },
          followSearch: async (input) => {
            const state = await storage.chatWorkClaims.followSearch(input);
            seen.push(state);
            return state;
          },
        }),
      );
      const brave = provider();
      const own = vi.fn(async () => answer("Own"));
      const mine = search(first, brave.run, { from });
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const theirs = search(second, own, { from });
      await waiting(second.sessionId);
      brave.resolve(answer("Shared"));
      await soon(() => expect(seen).toContain("answered"));
      arrives.resolve();
      expect((await theirs).results[0]?.title).toBe("Shared");
      expect(own).not.toHaveBeenCalled();
      await mine;
    });

    it("leaves nothing behind when an answer cannot be recorded", async () => {
      const first = await chat();
      const from = build(changed({ answerSearch: () => Promise.reject(new Error("The database is locked.")) }));
      expect(await search(first, async () => answer(), { from })).toEqual(answer());
      await settled();
      expect(await claimsOf(first)).toEqual([]);
    });

    it.each(["answerSearch", "release"] as const)("lets the waiting chats go on when %s hangs", async (step) => {
      const [first, second] = [await chat(), await chat()];
      const late = Promise.withResolvers<void>();
      const records = storage.chatWorkClaims;
      const held: Partial<Claims> =
        step === "release"
          ? { release: (claimId) => late.promise.then(() => records.release(claimId)) }
          : { answerSearch: (claimId, at) => late.promise.then(() => records.answerSearch(claimId, at)) };
      const from = build(changed(held), { recordLimitMs: 200 });
      const brave = provider();
      const mine = search(first, brave.run, { from });
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const theirs = search(second, async () => answer("Own"), { from });
      await waiting(second.sessionId);
      if (step === "release") brave.reject(new Error("provider down"));
      else brave.resolve(answer("Not recorded"));
      await mine.catch(() => undefined);
      expect((await theirs).results[0]?.title).toBe("Own");
      // A closing Gateway still waits for the late record.
      expect(pending.size).toBeGreaterThan(0);
      late.resolve();
      await settled();
      expect(await claimsOf(first)).toEqual([]);
    });

    it("asks no provider when the chat is stopped while it joins", async () => {
      const stop = new AbortController();
      const from = build(
        changed({
          claimSearch: async (input) => {
            const place = await storage.chatWorkClaims.claimSearch(input);
            stop.abort();
            return place;
          },
        }),
      );
      const own = vi.fn(async () => answer());
      const stopped = search({ ...(await chat()), signal: stop.signal }, own, { from });
      await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
      expect(own).not.toHaveBeenCalled();
    });

    it("checks the waiting chat's permission again before it gets the answer or searches", async () => {
      for (const outcome of ["answer", "failure"] as const) {
        const [first, second] = [await chat(), await chat()];
        const brave = provider();
        const mine = search(first, brave.run);
        await soon(() => expect(brave.run).toHaveBeenCalledOnce());
        const own = vi.fn(async () => answer("Own"));
        const theirs = search(second, own, {
          allowed: async () => {
            throw new Error("Search is no longer allowed.");
          },
        });
        const refused = expect(theirs).rejects.toThrow("Search is no longer allowed.");
        await waiting(second.sessionId);
        if (outcome === "answer") brave.resolve(answer());
        else brave.reject(new Error("provider down"));
        await mine.catch(() => undefined);
        await refused;
        expect(own).not.toHaveBeenCalled();
        await settled();
        // Whatever it took over is free again.
        expect((await search(await chat(), async () => answer("Next"))).results[0]?.title).toBe("Next");
      }
    });

    it("ends the wait at once when the waiting chat is stopped", async () => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const stop = new AbortController();
      const own = vi.fn(async () => answer("Own"));
      const theirs = search({ ...second, signal: stop.signal }, own);
      const stopped = expect(theirs).rejects.toMatchObject({ name: "AbortError" });
      await waiting(second.sessionId);
      stop.abort();
      await stopped;
      await settled();
      expect(own).not.toHaveBeenCalled();
      expect(await items(second.sessionId)).toEqual([]);
      brave.resolve(answer());
      expect((await mine).results).toHaveLength(1);
    });

    /** The two last looks before a chat gets another chat's answer: may it still search, and has it the key? */
    const lastLooks = ["permission", "key"] as const;
    const lookWith = (look: (typeof lastLooks)[number], check: () => Promise<void>) =>
      look === "permission" ? { allowed: check } : { hasKeys: () => check().then(() => true) };
    const never = () => new Promise<never>(() => undefined);

    it.each(lastLooks)("ends at once when the chat is stopped during the last look at its %s", async (look) => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const stop = new AbortController();
      const own = vi.fn(async () => answer("Own"));
      const check = vi.fn(never);
      const theirs = search({ ...second, signal: stop.signal }, own, lookWith(look, check));
      const stopped = expect(theirs).rejects.toMatchObject({ name: "AbortError" });
      await waiting(second.sessionId);
      brave.resolve(answer());
      await mine;
      await soon(() => expect(check).toHaveBeenCalledOnce());
      stop.abort();
      await stopped;
      expect(own).not.toHaveBeenCalled();
    });

    it("ends at once when the chat is stopped while its permission is checked before its own search", async () => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const stop = new AbortController();
      const own = vi.fn(async () => answer("Own"));
      const check = vi.fn(never);
      const theirs = search({ ...second, signal: stop.signal }, own, { allowed: check });
      const stopped = expect(theirs).rejects.toMatchObject({ name: "AbortError" });
      await waiting(second.sessionId);
      brave.reject(new Error("provider down"));
      await mine.catch(() => undefined);
      await soon(() => expect(check).toHaveBeenCalledOnce());
      stop.abort();
      await stopped;
      expect(own).not.toHaveBeenCalled();
    });

    it.each(lastLooks)("searches for itself when the last look at its %s takes too long", async (look) => {
      const [first, second] = [await chat(), await chat()];
      const joined = Promise.withResolvers<void>();
      const from = build(
        changed({
          claimSearch: async (input) => {
            const place = await storage.chatWorkClaims.claimSearch(input);
            if (place.state === "theirs") joined.resolve();
            return place;
          },
        }),
        { shareWaitMs: 1_500 },
      );
      const brave = provider();
      const mine = search(first, brave.run, { from });
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const timeIsUp = Date.now() + 1_500;
      const check = () => (Date.now() < timeIsUp ? never() : Promise.resolve());
      const theirs = search(second, async () => answer("Own"), { from, ...lookWith(look, check) });
      await joined.promise;
      brave.resolve(answer("Shared"));
      await mine;
      expect((await theirs).results[0]?.title).toBe("Own");
    });

    it("searches for itself when the other chat takes too long", async () => {
      const [first, second] = [await chat(), await chat()];
      const from = build(undefined, { shareWaitMs: 200 });
      const brave = provider();
      const mine = search(first, brave.run, { from });
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const own = vi.fn(async () => answer("Own"));
      expect((await search(second, own, { from })).results[0]?.title).toBe("Own");
      brave.resolve(answer());
      await mine;
    });

    it("does not wait for a search that another Gateway runs", async () => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const own = vi.fn(async () => answer("Own"));
      expect((await search(second, own, { from: build() })).results[0]?.title).toBe("Own");
      await settled();
      expect(await items(second.sessionId)).toEqual([]);
      brave.resolve(answer());
      await mine;
    });

    it("keeps chats without a saved turn out of it", async () => {
      const { runId: _runId, ...request } = await chat();
      expect((await search(request, async () => answer("Own"))).results[0]?.title).toBe("Own");
    });
  });

  describe("files and topics", () => {
    const file = (name: string) => path.join(directory, "project", name);

    it("tells both chats when they change the same file", async () => {
      const [first, second] = [await chat("Release notes"), await chat("Clean up")];
      const { noteFileChange } = service.hooks();
      noteFileChange(first, [file("notes.md")]);
      noteFileChange(second, [file("notes.md"), file("other.md")]);
      noteFileChange(second, [file("notes.md")]);
      await settled();
      expect(await items(first.sessionId)).toEqual([
        { kind: "file", label: "notes.md", sessionId: second.sessionId, title: "Clean up" },
      ]);
      expect(await items(second.sessionId)).toEqual([
        { kind: "file", label: "notes.md", sessionId: first.sessionId, title: "Release notes" },
      ]);
    });

    it("tells both chats when they save the same file of their project", async () => {
      const [first, second, elsewhere, onDisk] = [
        await chat("Plan"),
        await chat("Review"),
        await chat(),
        await chat(),
      ] as const;
      const [project, other] = [await newProject(), await newProject()];
      await storage.chatSessionProjects.assign(first.sessionId, project);
      await storage.chatSessionProjects.assign(second.sessionId, project);
      await storage.chatSessionProjects.assign(elsewhere.sessionId, other);
      const { noteFileChange, noteProjectFileChange } = service.hooks();
      noteProjectFileChange(first, "reports/Plan.md");
      // The names of these files ignore case on every system.
      noteProjectFileChange(second, "Reports/plan.md");
      noteProjectFileChange(elsewhere, "reports/Plan.md");
      noteFileChange(onDisk, ["reports/Plan.md"]);
      await settled();
      expect(await items(first.sessionId)).toEqual([
        { kind: "file", label: "Plan.md", sessionId: second.sessionId, title: "Review" },
      ]);
      expect(await items(second.sessionId)).toEqual([
        { kind: "file", label: "plan.md", sessionId: first.sessionId, title: "Plan" },
      ]);
      expect(await items(elsewhere.sessionId)).toEqual([]);
      expect(await items(onDisk.sessionId)).toEqual([]);
    });

    it("notes no project file for a chat without a project, or under a name that no such file can have", async () => {
      const [first, second, outside, alsoOutside] = [await chat(), await chat(), await chat(), await chat()] as const;
      const project = await newProject();
      await storage.chatSessionProjects.assign(first.sessionId, project);
      await storage.chatSessionProjects.assign(second.sessionId, project);
      const { noteProjectFileChange } = service.hooks();
      for (const request of [first, second]) noteProjectFileChange(request, "../notes.md");
      for (const request of [outside, alsoOutside]) noteProjectFileChange(request, "notes.md");
      await settled();
      for (const request of [first, second, outside, alsoOutside]) expect(await claimsOf(request)).toEqual([]);
    });

    it("hides a secret in the other chat's title, as the chat list does", async () => {
      const [first, second] = [
        await chat("Use DATABASE_PASSWORD=synthetic-secret-value to update notes.md"),
        await chat(),
      ];
      for (const request of [first, second]) service.hooks().noteFileChange(request, [file("secret-title.md")]);
      await settled();
      const [notice] = await items(second.sessionId);
      expect(notice?.title).toContain("[REDACTED]");
      expect(notice?.title).not.toContain("synthetic-secret-value");
      // A chat without a title has none here either.
      expect(await items(first.sessionId)).toEqual([
        { kind: "file", label: "secret-title.md", sessionId: second.sessionId },
      ]);
    });

    it("treats a file in another copy of the project as another file", async () => {
      const [first, second] = [await chat(), await chat()];
      const { noteFileChange } = service.hooks();
      noteFileChange(first, [path.join(directory, "copy-a", "notes.md")]);
      noteFileChange(second, [path.join(directory, "copy-b", "notes.md")]);
      await settled();
      expect(await items(first.sessionId)).toEqual([]);
    });

    it.runIf(process.platform === "win32" || process.platform === "darwin")(
      "treats another spelling of the same file as the same file",
      async () => {
        const [first, second] = [await chat(), await chat()];
        const { noteFileChange } = service.hooks();
        noteFileChange(first, [file("Budget.md")]);
        noteFileChange(second, [file("budget.MD")]);
        await settled();
        // Each chat reads the name the way it wrote it.
        expect(await items(first.sessionId)).toMatchObject([{ kind: "file", label: "Budget.md" }]);
        expect(await items(second.sessionId)).toMatchObject([{ kind: "file", label: "budget.MD" }]);
      },
    );

    it("leaves out a file name that could mislead or that looks like a secret", async () => {
      const [first, second] = [await chat(), await chat()];
      const { noteFileChange } = service.hooks();
      const names = [`notes${String.fromCharCode(0x202e)}dm.md`, `ghp_${"a1B2".repeat(9)}`];
      for (const name of names) for (const request of [first, second]) noteFileChange(request, [file(name)]);
      await settled();
      const found = await items(first.sessionId);
      expect(found).toHaveLength(2);
      expect(found.map(({ label }) => label)).toEqual([undefined, undefined]);
    });

    it("tells both chats when they look up the same topic, however it is worded", async () => {
      const [first, second, other, short] = [await chat(), await chat(), await chat(), await chat()];
      const { noteWebSearch } = service.hooks();
      noteWebSearch(first, "What is the best tent for winter camping?");
      noteWebSearch(second, "winter camping: best tent");
      noteWebSearch(other, "best tent for summer camping");
      noteWebSearch(short, "weather");
      noteWebSearch(await chat(), "the weather");
      await settled();
      expect(await items(first.sessionId)).toEqual([{ kind: "topic", sessionId: second.sessionId }]);
      expect(await items(other.sessionId)).toEqual([]);
      expect(await items(short.sessionId)).toEqual([]);
    });

    it("shows a wait for a search instead of the shared topic", async () => {
      const [first, second] = [await chat(), await chat()];
      const brave = provider();
      const { noteWebSearch } = service.hooks();
      noteWebSearch(first, SEARCH.query);
      noteWebSearch(second, SEARCH.query);
      const mine = search(first, brave.run);
      await soon(() => expect(brave.run).toHaveBeenCalledOnce());
      const theirs = search(second, vi.fn());
      await waiting(second.sessionId);
      expect(await items(second.sessionId)).toHaveLength(1);
      expect(await items(first.sessionId)).toEqual([{ kind: "topic", sessionId: second.sessionId }]);
      brave.resolve(answer());
      await Promise.all([mine, theirs]);
      expect(await items(second.sessionId)).toEqual([{ kind: "topic", sessionId: first.sessionId }]);
    });

    it("withdraws an archived chat's notices at once", async () => {
      const [first, second] = [await chat(), await chat()];
      for (const request of [first, second]) service.hooks().noteFileChange(request, [file("plan.md")]);
      await settled();
      expect(await items(second.sessionId)).toHaveLength(1);
      await archive(first.sessionId);
      expect(await items(second.sessionId)).toEqual([]);
      expect(await items(first.sessionId)).toEqual([]);
    });

    it("answers only for a chat that exists", async () => {
      await expect(routes.getChatWorkCoordination("missing")).rejects.toThrow("missing");
    });
  });

  describe("when the records cannot be used", () => {
    const broken = (behaviour: () => Promise<never>) =>
      new Proxy(storage.chatWorkClaims, { get: () => behaviour }) as Claims;

    it("searches and writes as usual when they fail", async () => {
      const from = build(broken(() => Promise.reject(new Error("no such table: chat_work_claims"))));
      const request = await chat();
      expect((await search(request, async () => answer("Own"), { from })).results[0]?.title).toBe("Own");
      expect(() => from.hooks().noteFileChange(request, ["notes.md"])).not.toThrow();
      expect(() => from.hooks().noteWebSearch(request, "winter tent")).not.toThrow();
      await settled();
    });

    it("does not hold up a search when they hang, and takes back a claim that lands late", async () => {
      const request = await chat();
      const held = Promise.withResolvers<void>();
      const slow = build(
        changed({
          claimSearch: async (input) => {
            await held.promise;
            return storage.chatWorkClaims.claimSearch(input);
          },
        }),
        { recordLimitMs: undefined },
      );
      // The answer is here although the record is still being made.
      const own = await search(request, async () => answer("Own"), { from: slow });
      expect(own.results[0]?.title).toBe("Own");
      held.resolve();
      await settled();
      expect(await claimsOf(request)).toEqual([]);
    });
  });
});
