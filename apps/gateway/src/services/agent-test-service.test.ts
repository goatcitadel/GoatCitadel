import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BUILTIN_AGENT_PROFILES, type AgentTestRun } from "@goatcitadel/contracts";
import { createSqliteAsyncStorage, Storage, type AsyncStorage } from "@goatcitadel/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { labelOf } from "./agent-test-outcome.js";
import { AgentTestService, type AgentTestHost } from "./agent-test-service.js";

const START = Date.parse("2026-12-31T00:00:00.000Z");
const qa = BUILTIN_AGENT_PROFILES.find(({ roleId }) => roleId === "qa")!;
const priced = { providerId: "anthropic", model: "claude-opus-5-6" };

/** What the live checks in agent-testing.integration.test.ts can't reach: restarts, prices and later changes. */
describe("agent test service", () => {
  let root: string;
  let storage: AsyncStorage;
  let now: number;

  beforeEach(async () => {
    now = START;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-agent-test-service-"));
    storage = createSqliteAsyncStorage(
      new Storage({
        dbPath: path.join(root, "runtime.db"),
        transcriptsDir: path.join(root, "transcripts"),
        auditDir: path.join(root, "audit"),
      }),
    );
    await storage.agentProfiles.seedBuiltins(BUILTIN_AGENT_PROFILES);
  });

  afterEach(async () => {
    await storage.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  function service(changes: Partial<AgentTestHost> = {}) {
    let chats = 0;
    return new AgentTestService({
      storage,
      llm: {
        getRuntimeConfig: () => ({
          activeProviderId: priced.providerId,
          activeModel: priced.model,
          providers: [{ ...priced, defaultModel: priced.model, hasApiKey: true, enabled: true }],
        }),
      } as never,
      normalizeWorkspaceId: (id) => id ?? "default",
      createHiddenChat: async () => `chat-${++chats}`,
      configureChat: async () => undefined,
      send: async () => undefined,
      cancel: async () => undefined,
      deleteChat: async () => undefined,
      complete: async () => ({ choices: [] }) as never,
      now: () => new Date(now),
      ...changes,
    });
  }

  const input = (candidates: number) => ({
    assignment: "Find the risk.",
    level: "answer_only" as const,
    blind: false,
    candidates: Array.from({ length: candidates }, () => ({ kind: "agent" as const, agentId: qa.agentId })),
  });
  const statuses = (run: AgentTestRun) => run.results.map(({ status }) => status);

  it("ends a test whose Gateway stopped, once nobody has worked on it for a while", async () => {
    // The first Gateway never gets past opening the chats.
    const { runId } = await service({ createHiddenChat: () => new Promise<never>(() => undefined) }).createRun(
      input(2),
    );
    const restarted = service();
    now = START + 60_000;
    expect(statuses(await restarted.getRun(runId))).toEqual(["waiting", "waiting"]);
    now = START + 6 * 60_000;
    const ended = await restarted.getRun(runId);
    expect(ended.status).toBe("finished");
    expect(ended.results).toEqual([
      expect.objectContaining({ status: "not_run", error: "GoatCitadel stopped before this agent started." }),
      expect.objectContaining({ status: "not_run" }),
    ]);
  });

  it("keeps the others when one can't be sent, and doesn't pass on a raw error", async () => {
    let first = true;
    const tests = service({
      send: async () => {
        if (!first) return;
        first = false;
        throw new Error("ECONNREFUSED 10.0.0.1");
      },
    });
    const { runId } = await tests.createRun(input(2));
    await tests.idle();
    const run = await tests.getRun(runId);
    expect(run.results[0]).toMatchObject({ status: "failed", error: "GoatCitadel couldn't send the assignment." });
    expect(JSON.stringify(run)).not.toContain("ECONNREFUSED");
    // This stand-in saves no turn, so the other one still waits.
    expect(run.results[1]!.status).toBe("waiting");
  });

  it("deletes the chat of a candidate that was stopped while it opened, and sends nothing", async () => {
    let open = (_id: string) => {};
    const send = vi.fn(async () => undefined);
    const deleteChat = vi.fn(async () => undefined);
    const tests = service({ createHiddenChat: () => new Promise((resolve) => (open = resolve)), send, deleteChat });
    const { runId } = await tests.createRun(input(1));
    await vi.waitFor(() => expect(open).toHaveLength(1));
    expect(statuses(await tests.stopRun(runId))).toEqual(["stopped"]);
    open("late-chat");
    await tests.idle();
    expect(send).not.toHaveBeenCalled();
    expect(deleteChat).toHaveBeenCalledWith("late-chat");
  });

  it.each([
    ["http://127.0.0.1:11434/v1", 1],
    ["https://api.example.test/v1", 3],
  ])("runs agents on %s %i at a time", async (baseUrl, expected) => {
    let sending = 0;
    let most = 0;
    const tests = service({
      llm: {
        getRuntimeConfig: () => ({
          activeProviderId: priced.providerId,
          activeModel: priced.model,
          providers: [{ ...priced, baseUrl, defaultModel: priced.model, hasApiKey: true, enabled: true }],
        }),
      } as never,
      send: async () => {
        most = Math.max(most, ++sending);
        await new Promise((resolve) => setTimeout(resolve, 20));
        sending -= 1;
      },
    });
    await tests.createRun(input(4));
    await tests.idle();
    expect(most).toBe(expected);
    // Two tests at once share this computer too.
    most = 0;
    await Promise.all([tests.createRun(input(1)), tests.createRun(input(1))]);
    await tests.idle();
    expect(most).toBe(Math.min(expected, 2));
  });

  it("says plainly that a judging model didn't answer", async () => {
    const tests = service({ complete: () => Promise.reject(new Error("Chat completion timed out.")) });
    const { runId } = await tests.createRun(input(1));
    await tests.idle();
    const [result] = (await tests.getRun(runId)).results;
    await storage.agentTests.updateResult(result!.resultId, "finished", { answer: "Hold.", toolCalls: [], skills: [] });
    await expect(tests.askForOpinion(runId, { providerId: "local", model: "small" })).rejects.toThrow(
      "The model didn't answer. Try again, or choose another model.",
    );
  });

  it("reports a saved review before it reads the test again, so a failed read can't repeat it", async () => {
    const complete = vi.fn(async () => ({
      choices: [{ message: { content: JSON.stringify([{ answer: "A", scores }]) } }],
    }));
    const tests = service({ complete: complete as never });
    const { runId, criteria } = await tests.createRun(input(1));
    const scores = Object.fromEntries(criteria.map(({ id }) => [id, 3]));
    await tests.idle();
    const [result] = (await tests.getRun(runId)).results;
    await storage.agentTests.updateResult(result!.resultId, "finished", { answer: "Hold.", toolCalls: [], skills: [] });
    await tests.getRun(runId);
    const unreadable = async () => {
      vi.spyOn(tests, "getRun").mockRejectedValue(new Error("unreadable"));
    };
    for (const save of [
      () => tests.review(runId, { scores: [] }, undefined, unreadable),
      () => tests.askForOpinion(runId, priced, undefined, unreadable),
    ]) {
      await expect(save()).rejects.toThrow("unreadable");
      vi.restoreAllMocks();
    }
    expect((await tests.getRun(runId)).reviews.map(({ kind }) => kind).sort()).toEqual(["model", "person"]);
    expect(complete).toHaveBeenCalledOnce();
  });

  it("estimates from list prices, and gives no total when one price is unknown", async () => {
    const tests = service();
    const one = await tests.estimate(input(1));
    const two = await tests.estimate(input(2));
    expect(one).toMatchObject({ unpriced: 0, basis: "typical" });
    expect(one.costUsd).toBeGreaterThan(0);
    expect(two.costUsd).toBeCloseTo(one.costUsd! * 2);
    const unknown = { kind: "none" as const, model: { providerId: "local", model: "home-made" } };
    expect(await tests.estimate({ ...input(1), candidates: [...input(1).candidates, unknown] })).toEqual({
      unpriced: 1,
      basis: "typical",
    });
  });

  it("refuses scores for another test or an unknown criterion, and keeps the names hidden", async () => {
    const tests = service({ createHiddenChat: async () => Promise.reject(new Error("no")) });
    const { runId } = await tests.createRun({ ...input(1), blind: true });
    await tests.idle();
    const { results } = await tests.getRun(runId);
    const { resultId } = results[0]!;
    for (const scores of [
      [{ resultId: "another", scores: { useful: 3 } }],
      [{ resultId, scores: { style: 3 } }],
      [
        { resultId, scores: { useful: 3 } },
        { resultId, scores: { useful: 1 } },
      ],
    ])
      await expect(tests.review(runId, { scores })).rejects.toThrow("don't belong to this test");
    expect((await tests.getRun(runId)).namesHidden).toBe(true);
    const shown = await tests.review(runId, { scores: [] });
    expect(shown.results[0]!.candidate?.name).toBe(qa.name);
    expect((await tests.listRuns()).items[0]).toMatchObject({ scored: false, names: [qa.name] });
  });

  it("names more than 26 answers", () => {
    expect([0, 25, 26, 51, 52].map(labelOf)).toEqual(["A", "Z", "AA", "AZ", "BA"]);
  });
});
