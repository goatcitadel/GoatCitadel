import { randomUUID } from "node:crypto";
import {
  NotFoundError,
  redactSecretText,
  ValidationError,
  type SkillTest,
  type SkillTestModelChoice,
  type SkillTestRunStatus,
  type SkillTestsRunRequest,
  type SkillTestTarget,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import { findMissingMentions } from "./skill-test-check.js";
import type { CallGate } from "./skill-test-gate.js";
import { findSkill, openSkill, type SkillInstructions, type SkillTestSkills } from "./skill-test-instructions.js";
import { STOPPED_EARLY, type ChosenModel, type ModelAnswer, type SkillTestModel } from "./skill-test-model.js";
import type { SavedSkillTestResult, SavedSkillTestRun, SkillTestRecord, SkillTestStore } from "./skill-test-store.js";

const log = logger.child("skill-tests");

/** A run counts as cut off when its process hasn't moved this on for so long. */
const ALIVE_FOR_MS = 30_000;
const RENEW_EVERY_MS = 10_000;

const WITHOUT_TOOLS =
  "This is a test without tools: don't claim to have opened, changed or sent anything. Where the instructions need a tool, say what you would do with it.";

const NO_TESTS = "This skill has no tests yet. Add one first.";
const TEST_GONE = "This test is no longer there. Open the skill again to see its tests.";
const ALREADY_RUNNING = "These tests are already running. Wait until they are done, or stop them first.";
export const SHUTTING_DOWN = "GoatCitadel is shutting down. Try again once it's back.";
const SKILL_GONE = "This skill is no longer here.";
const NOT_PREPARED = "GoatCitadel couldn't prepare this test. Try again.";
const EMPTY_ANSWER = "The model's answer was empty. Try again, or pick another model.";
const RUN_STOPPED = "The run was stopped.";
const LEASE_LOST = "The run couldn't be saved.";

interface RunJob {
  target: SkillTestTarget;
  choice: SkillTestModelChoice;
  runId: string;
  /** Ends one test, by its id. */
  tests: Map<string, AbortController>;
  /** Ends the whole run. */
  stop: AbortController;
  /** Wall-clock expiry of the last persisted lease. */
  expiresAt: number;
  leaseWrite?: Promise<SkillTestRecord>;
}

/** Runs tests in the background. The record says how far they are, so a reload or a second tab sees the same. */
export class SkillTestRunner {
  private readonly active = new Map<string, { job: RunJob; ended: Promise<void> }>();
  private closed = false;

  public constructor(
    private readonly store: SkillTestStore,
    private readonly skills: SkillTestSkills,
    private readonly model: SkillTestModel,
    private readonly gate: CallGate,
  ) {}

  public async start(request: SkillTestsRunRequest): Promise<SkillTestRecord> {
    const { workspaceId, skillId, testId, providerId, model } = request;
    const target = { workspaceId, skillId };
    const choice = { providerId, model };
    const planned = this.testsToRun(await this.store.read(target), testId);
    await this.assertRunnable(target, choice, planned);
    const runId = randomUUID();
    const claimed = await this.store.change(target, (record) => {
      const testIds = this.testsToRun(record, testId).map((test) => test.testId);
      return {
        ...record,
        results: record.results.filter((result) => !testIds.includes(result.testId)),
        run: { runId, status: "running", testIds, startedAt: new Date().toISOString(), aliveUntil: aliveUntil() },
      };
    });
    const stop = new AbortController();
    if (this.closed) stop.abort(cancelled(SHUTTING_DOWN));
    const tests = new Map(claimed.run?.testIds.map((id) => [id, new AbortController()]));
    const job: RunJob = { target, choice, runId, tests, stop, expiresAt: Date.parse(claimed.run?.aliveUntil ?? "") };
    const ended = this.work(job).finally(() => this.active.delete(runId));
    this.active.set(runId, { job, ended });
    return claimed;
  }

  /** Ends a run. What came in stays, and a run that is already over stays as it is. */
  public async stop(target: SkillTestTarget, runId: string): Promise<SkillTestRecord> {
    const record = await this.store.change(target, (latest) => withRunEnded(latest, runId, "stopped"));
    if (record.run?.runId !== runId) return record;
    const run = this.active.get(runId);
    run?.job.stop.abort(cancelled(RUN_STOPPED));
    await run?.ended;
    return record;
  }

  /** Ends the calls of tests that are no longer in the record. Their run goes on with the others. */
  public dropRemoved({ run, tests }: SkillTestRecord): void {
    this.active.get(run?.runId ?? "")?.job.tests.forEach((test, id) => {
      if (!tests.some(({ testId }) => testId === id)) test.abort(cancelled("The test was removed."));
    });
  }

  public isRunning(run: SavedSkillTestRun | undefined): boolean {
    if (run?.status !== "running") return false;
    return this.active.has(run.runId) || Date.parse(run.aliveUntil ?? "") > Date.now();
  }

  public async close(): Promise<void> {
    this.closed = true;
    const runs = [...this.active.values()];
    runs.forEach(({ job }) => job.stop.abort(cancelled(SHUTTING_DOWN)));
    await Promise.all(runs.map(({ ended }) => ended));
  }

  private testsToRun(record: SkillTestRecord, testId: string | undefined): SkillTest[] {
    if (this.closed) throw refusal(SHUTTING_DOWN);
    if (this.isRunning(record.run)) throw refusal(ALREADY_RUNNING);
    const tests = testId === undefined ? record.tests : record.tests.filter((test) => test.testId === testId);
    if (tests.length === 0) throw refusal(testId === undefined ? NO_TESTS : TEST_GONE);
    return tests;
  }

  /** Refuses a run in which no test could get as far as the model. */
  private async assertRunnable(target: SkillTestTarget, choice: SkillTestModelChoice, tests: SkillTest[]) {
    const skill = await openSkill(this.skills, target);
    const { contextWindow } = await this.model.choose(target.workspaceId, choice);
    let reason: unknown;
    for (const { request } of tests) {
      try {
        skill.instructionsFor(request, contextWindow);
        return;
      } catch (error) {
        reason ??= error;
      }
    }
    throw reason;
  }

  private async work(job: RunJob): Promise<void> {
    const { target, runId, tests, stop } = job;
    let pendingRenewal: Promise<void> | undefined;
    const renewal = setInterval(() => {
      if (!this.hasLease(job) || pendingRenewal) return;
      pendingRenewal = this.renew(job).finally(() => {
        pendingRenewal = undefined;
      });
    }, RENEW_EVERY_MS);
    renewal.unref();
    try {
      await Promise.all([...tests].map(([testId, { signal }]) => this.runTest(job, testId, signal)));
    } finally {
      clearInterval(renewal);
      await pendingRenewal;
    }
    try {
      const status = stop.signal.aborted ? "interrupted" : "finished";
      await this.store.change(target, (record) => withRunEnded(record, runId, status));
    } catch (error) {
      log.error("a skill test run's end couldn't be saved", { ...target, runId, error });
    }
  }

  /** Saves that the run is alive, so that no other process takes it over. Gives back the record as it is now. */
  private async keepAlive(job: RunJob): Promise<SkillTestRecord> {
    const { target, runId, stop } = job;
    this.hasLease(job);
    stop.signal.throwIfAborted();
    job.leaseWrite ??= this.store
      .change(target, (latest) => {
        if (!this.hasLease(job) || !isGoingOn(latest, runId)) return latest;
        if (!(Date.parse(latest.run.aliveUntil ?? "") > Date.now())) {
          stop.abort(cancelled(LEASE_LOST));
          return latest;
        }
        return { ...latest, run: { ...latest.run, aliveUntil: aliveUntil() } };
      })
      .then((record) => {
        if (!this.hasLease(job)) return record;
        if (isGoingOn(record, runId)) job.expiresAt = Date.parse(record.run.aliveUntil ?? "");
        else stop.abort(cancelled(RUN_STOPPED));
        return record;
      })
      .finally(() => {
        delete job.leaseWrite;
      });
    return await job.leaseWrite;
  }

  private hasLease({ expiresAt, stop }: RunJob): boolean {
    if (!(expiresAt > Date.now())) stop.abort(cancelled(LEASE_LOST));
    return !stop.signal.aborted;
  }

  /** Marks the run as alive, and notices what was stopped or removed where this runner doesn't hear of it. */
  private async renew(job: RunJob): Promise<void> {
    const { target, runId, stop } = job;
    try {
      const record = await this.keepAlive(job);
      if (stop.signal.aborted) return;
      this.dropRemoved(record);
      await findSkill(this.skills, target);
    } catch (error) {
      if (error instanceof NotFoundError) stop.abort(cancelled(SKILL_GONE));
      else if (!stop.signal.aborted)
        log.warn("a skill test run couldn't be marked as alive", { ...target, runId, error });
    }
  }

  /** Never rejects. A failure that isn't about this one test ends the whole run. */
  private async runTest(job: RunJob, testId: string, removed: AbortSignal): Promise<void> {
    const { target, runId, stop } = job;
    const { store, gate } = this;
    const signal = AbortSignal.any([stop.signal, removed]);
    try {
      await gate.run(signal, async () => {
        // The mark may have run out, as after a sleep.
        const record = await this.keepAlive(job);
        if (!isGoingOn(record, runId)) return stop.abort(cancelled(RUN_STOPPED));
        const test = record.tests.find((entry) => entry.testId === testId);
        if (!test) return;
        const { endsHere, ...result } = await this.testOnce(job, test, signal);
        this.hasLease(job);
        signal.throwIfAborted();
        // Before the save: while that takes its time, a test that waits in line would make its call.
        if (endsHere) stop.abort(cancelled("No other call may follow."));
        await store.change(target, (latest) => {
          if (isGoingOn(latest, runId) && !(Date.parse(latest.run.aliveUntil ?? "") > Date.now())) {
            stop.abort(cancelled(LEASE_LOST));
            return latest;
          }
          return withResult(latest, runId, result);
        });
      });
    } catch (error) {
      if (error === signal.reason) return;
      log.error("a skill test run failed", { ...target, runId, error });
      stop.abort(cancelled("The run failed."));
    }
  }

  /** The skill, the rules and the spending limit are read again for each test: any of them may have changed. */
  private async testOnce(
    job: RunJob,
    { testId, request, mustMention }: SkillTest,
    signal: AbortSignal,
  ): Promise<SavedSkillTestResult & { endsHere?: true }> {
    const { target, choice, runId } = job;
    const { skills, model } = this;
    const tested = { request, mustMention };
    let chosen: ChosenModel;
    let instructions: SkillInstructions;
    try {
      const skill = await openSkill(skills, target);
      chosen = await model.choose(target.workspaceId, choice);
      instructions = skill.instructionsFor(request, chosen.contextWindow);
    } catch (error) {
      return { testId, outcome: "no_answer", reason: whyNotAsked(error), finishedAt: now(), tested };
    }
    this.hasLease(job);
    signal.throwIfAborted();
    const answer = await model.ask(chosen, {
      workspaceId: target.workspaceId,
      operationId: `skill-test:${runId}:${testId}`,
      utilityKind: "skill_test",
      messages: [
        { role: "system", content: `${instructions.text}\n\n${WITHOUT_TOOLS}` },
        { role: "user", content: request },
      ],
      signal,
    });
    return {
      testId,
      ...judge(answer, mustMention),
      providerId: chosen.providerId,
      model: chosen.model,
      ...(chosen.note ? { modelNote: chosen.note } : {}),
      durationMs: answer.durationMs,
      finishedAt: now(),
      tested: { ...tested, treeSha256: instructions.treeSha256 },
    };
  }
}

function judge(
  answer: ModelAnswer,
  mustMention: string[],
): Pick<SavedSkillTestResult, "outcome" | "reason" | "missing" | "answer" | "cutOff" | "costUsd"> & {
  endsHere?: true;
} {
  if (answer.failure !== undefined) {
    return { outcome: "no_answer", reason: answer.failure, ...(answer.endsHere ? { endsHere: true } : {}) };
  }
  const { text, cutOff, costUsd } = answer;
  const cost = costUsd === undefined ? {} : { costUsd };
  if (!text) return { outcome: "no_answer", reason: cutOff ? STOPPED_EARLY : EMPTY_ANSWER, ...cost };
  const missing = findMissingMentions(text, mustMention);
  return {
    outcome: missing.length > 0 ? "missing" : "passed",
    ...(missing.length > 0 ? { missing } : {}),
    answer: redactSecretText(text, { env: process.env }).value,
    ...(cutOff ? { cutOff: true } : {}),
    ...cost,
  };
}

function whyNotAsked(error: unknown): string {
  if (error instanceof ValidationError) return error.message;
  if (error instanceof NotFoundError) return SKILL_GONE;
  log.error("a skill test couldn't be prepared", { error });
  return NOT_PREPARED;
}

function isGoingOn(record: SkillTestRecord, runId: string): record is SkillTestRecord & { run: SavedSkillTestRun } {
  return record.run?.runId === runId && record.run.status === "running";
}

function withRunEnded(record: SkillTestRecord, runId: string, status: SkillTestRunStatus): SkillTestRecord {
  if (!isGoingOn(record, runId)) return record;
  const { aliveUntil: _over, ...run } = record.run;
  return { ...record, run: { ...run, status, finishedAt: now() } };
}

/** A result only counts while its run goes on and its test is still there. */
function withResult(record: SkillTestRecord, runId: string, result: SavedSkillTestResult): SkillTestRecord {
  if (!isGoingOn(record, runId) || !record.tests.some(({ testId }) => testId === result.testId)) return record;
  return { ...record, results: [...record.results.filter(({ testId }) => testId !== result.testId), result] };
}

/** Why a call ends early. Only an AbortError is recorded as a cancelled call; any other as one that failed. */
function cancelled(message: string): DOMException {
  return new DOMException(message, "AbortError");
}

function refusal(message: string): ValidationError {
  return new ValidationError({ message });
}

function now(): string {
  return new Date().toISOString();
}

function aliveUntil(): string {
  return new Date(Date.now() + ALIVE_FOR_MS).toISOString();
}
