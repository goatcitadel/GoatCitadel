import { randomInt, randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  AGENT_TEST_ACTIVE_STATUSES,
  ConflictError,
  ExternalServiceError,
  DEFAULT_AGENT_TEST_CRITERIA,
  isGoatError,
  NotFoundError,
  redactStructuredSecrets,
  renderChatAgentInstructions,
  ValidationError,
  type AgentModel,
  type AgentTestCandidate,
  type AgentTestCandidateInput,
  type AgentTestCase,
  type AgentTestCasePage,
  type AgentTestCaseInput,
  type AgentTestEstimate,
  type AgentTestEstimateInputSchema,
  type AgentTestLevel,
  type AgentTestOpinionInput,
  type AgentTestResult,
  type AgentTestReviewInput,
  type AgentTestRun,
  type AgentTestRunInputSchema,
  type AgentTestRunSummary,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatSessionPrefsPatch,
  type FrozenChatAgent,
  type ModelUsageAttributionContext,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage, StoredAgentTestResult, StoredAgentTestRun } from "@goatcitadel/storage";
import {
  readChatModelDefaults,
  usesLocalProvider,
  withAgentModel,
  withCheckedProviders,
} from "./agent-model-runtime.js";
import {
  previewAgentRuntime,
  referenceTo,
  resolveTestedDraft,
  resolveTestedRevision,
} from "./agent-runtime-resolver.js";
import { agentTestChatSettings } from "./agent-test-levels.js";
import { askForAgentTestOpinion } from "./agent-test-opinion.js";
import { labelOf, readAgentTestTurn, type AgentTestTurnStorage } from "./agent-test-outcome.js";
import { estimateListPriceUsd } from "./llm-pricing.js";

const log = logger.child("agent-tests");

/** How many candidates answer at the same time. The others wait their turn; there is no limit on how many. */
const AT_THE_SAME_TIME = 3;
const LEASE_RENEWAL_MS = 60_000;
/** Long enough to miss a few renewals. After it, whatever was never sent never will be. */
const LEASE_MS = 5 * 60_000;
/** What one answer usually takes when no earlier test says: the instructions and tools it is sent, and its answer. */
const TYPICAL_TOKENS = { inputTokens: 8_000, outputTokens: 1_000 };
const SUMMARY_CHARS = 200;

export interface AgentTestActor {
  actorId?: string;
  actorSource?: string;
}

export interface AgentTestHost {
  storage: AgentTestTurnStorage & Pick<AsyncStorage, "agentProfiles" | "chatSessionMeta">;
  llm: Parameters<typeof withCheckedProviders>[0];
  normalizeWorkspaceId(workspaceId?: string): string;
  /** A chat that appears in no list. */
  createHiddenChat(workspaceId: string): Promise<string>;
  configureChat(sessionId: string, settings: ChatSessionPrefsPatch): Promise<unknown>;
  /** Returns when the turn ends or waits for an approval. */
  send(sessionId: string, turnId: string, content: string, actor: AgentTestActor): Promise<unknown>;
  cancel(sessionId: string, turnId: string, actorId?: string): Promise<unknown>;
  deleteChat(sessionId: string): Promise<unknown>;
  complete(request: ChatCompletionRequest, attribution: ModelUsageAttributionContext): Promise<ChatCompletionResponse>;
  now?(): Date;
}

/** Called once a change is saved, so a later failure can't make the same request run again. */
type Committed = () => Promise<void>;
const ignoreCommit: Committed = async () => undefined;

interface Prepared {
  candidate: AgentTestCandidate;
  agent?: FrozenChatAgent;
  model?: AgentModel;
}

/**
 * Gives several agents the same assignment. Each one answers in its own hidden chat through the ordinary Chat path, so
 * a result is what the agent would really have done. Admission applies the test's limits; this service only starts,
 * reads and compares.
 */
export class AgentTestService {
  private readonly running = new Set<Promise<void>>();

  private readonly llm: AgentTestHost["llm"];
  /** Ends when the last agent on a model on this computer has answered, whichever test it is in. */
  private lastLocal: Promise<unknown> = Promise.resolve();

  public constructor(private readonly host: AgentTestHost) {
    this.llm = host.llm;
  }

  /** Resolves when nothing is being sent. For tests and an orderly stop. */
  public async idle(): Promise<void> {
    while (this.running.size) await Promise.all(this.running);
  }

  public async createRun(
    input: z.output<typeof AgentTestRunInputSchema>,
    actor: AgentTestActor = {},
    committed: Committed = ignoreCommit,
  ): Promise<AgentTestRun> {
    const prepared: Prepared[] = [];
    for (const candidate of input.candidates) prepared.push(await this.prepare(candidate));
    // A model that can't run is better said now than after the others have answered.
    for (const { model } of prepared) await this.chatSettings(input.level, model);
    const run = await this.tests.createRun({
      runId: randomUUID(),
      workspaceId: this.host.normalizeWorkspaceId(input.workspaceId),
      ...(input.caseId ? { caseId: input.caseId } : {}),
      assignment: input.assignment,
      criteria: input.criteria ?? [...DEFAULT_AGENT_TEST_CRITERIA],
      level: input.level,
      blind: input.blind,
      createdAt: this.now().toISOString(),
      actorId: actor.actorId,
      // The order would say who is who.
      results: (input.blind ? shuffled(prepared) : prepared).map(({ candidate, agent }) => ({
        resultId: randomUUID(),
        candidate,
        agent,
      })),
    });
    const work: Promise<void> = this.execute(run, actor)
      .catch((error: unknown) => {
        log.error("an agent test stopped unexpectedly", { runId: run.runId, error: messageOf(error) });
      })
      .finally(() => this.running.delete(work));
    this.running.add(work);
    await committed();
    return this.present(run);
  }

  public async getRun(runId: string): Promise<AgentTestRun> {
    return this.present(await this.settle(await this.tests.getRun(runId)));
  }

  public async listRuns(workspaceId?: string): Promise<{ items: AgentTestRunSummary[] }> {
    const runs = await this.tests.listRuns(this.host.normalizeWorkspaceId(workspaceId));
    return { items: await Promise.all(runs.map(async (run) => summarize(await this.settle(run)))) };
  }

  public async stopRun(runId: string, actorId?: string): Promise<AgentTestRun> {
    const run = await this.settle(await this.tests.getRun(runId));
    if (run.status !== "running") return this.present(run);
    for (const result of run.results.filter(isActive)) {
      // One that is still being prepared can't start after this, because saving its turn needs it to be waiting.
      if (await this.tests.stopWaiting(result.resultId)) continue;
      const turn = await readAgentTestTurn(this.host.storage, result.resultId);
      // Read again: it may have been given its chat since this stop began.
      const { sessionId } = (await this.tests.getRun(runId)).results[result.position] ?? result;
      if (turn && !turn.outcome && sessionId)
        await this.host.cancel(sessionId, result.resultId, actorId).catch(ignoreMissing);
      const ended = turn && (await readAgentTestTurn(this.host.storage, result.resultId));
      await this.tests.updateResult(result.resultId, ended?.outcome ? ended.status : "stopped", ended?.outcome);
    }
    await this.tests.finishRun(runId, "stopped", this.now().toISOString());
    return this.present(await this.tests.getRun(runId));
  }

  /** Removes the results and their hidden chats. */
  public async deleteRun(runId: string): Promise<void> {
    const run = await this.settle(await this.tests.getRun(runId));
    if (run.status === "running") throw new ConflictError({ message: "Stop this test before you delete it." });
    // The chats go first. A chat without its test would have no limits of its own.
    for (const { sessionId } of run.results)
      if (sessionId && (await this.host.storage.chatSessionMeta.get(sessionId))) await this.host.deleteChat(sessionId);
    await this.tests.deleteRun(runId);
  }

  public async review(
    runId: string,
    input: AgentTestReviewInput,
    actorId?: string,
    committed: Committed = ignoreCommit,
  ): Promise<AgentTestRun> {
    const run = await this.settle(await this.tests.getRun(runId));
    if (run.status === "running") throw new ConflictError({ message: "Wait until every agent has finished." });
    assertScoresFit(run, input.scores);
    await this.tests.addReview(
      runId,
      { reviewId: randomUUID(), kind: "person", scores: input.scores, createdAt: this.now().toISOString() },
      actorId,
    );
    await committed();
    return this.getRun(runId);
  }

  /** Asks one model to score the answers. It sees letters, never names. */
  public async askForOpinion(
    runId: string,
    judge: AgentTestOpinionInput,
    actorId?: string,
    committed: Committed = ignoreCommit,
  ): Promise<AgentTestRun> {
    const run = await this.settle(await this.tests.getRun(runId));
    if (run.status === "running") throw new ConflictError({ message: "Wait until every agent has finished." });
    const { scores, costUsd } = await askForAgentTestOpinion(
      async (request, attribution) => {
        try {
          return await this.host.complete(request, attribution);
        } catch (error) {
          // A refusal by a Ward arrives wrapped, and says what to do.
          const refusal = error instanceof Error && isGoatError(error.cause) ? error.cause : error;
          if (isGoatError(refusal)) throw refusal;
          log.warn("a model could not give its opinion of a test", { runId, error: messageOf(error) });
          throw new ExternalServiceError("The model didn't answer. Try again, or choose another model.");
        }
      },
      run,
      judge,
    );
    await this.tests.addReview(
      runId,
      {
        reviewId: randomUUID(),
        kind: "model",
        scores,
        judge: { ...judge, ...(costUsd === undefined ? {} : { costUsd }) },
        createdAt: this.now().toISOString(),
      },
      actorId,
    );
    await committed();
    return this.getRun(runId);
  }

  public async estimate(input: z.output<typeof AgentTestEstimateInputSchema>): Promise<AgentTestEstimate> {
    const past = await this.tests.recentTokens(input.level);
    const average = (read: (tokens: typeof TYPICAL_TOKENS) => number) =>
      Math.round(past.reduce((sum, tokens) => sum + read(tokens), 0) / past.length);
    const tokens = past.length
      ? { inputTokens: average((t) => t.inputTokens), outputTokens: average((t) => t.outputTokens) }
      : { ...TYPICAL_TOKENS, inputTokens: TYPICAL_TOKENS.inputTokens + Math.ceil(input.assignment.length / 4) };
    const defaults = readChatModelDefaults(this.llm);
    const costs = await Promise.all(
      input.candidates.map(async (candidate) => {
        const { model } = await this.prepare(candidate);
        const { providerId, model: name } = model?.model ? model : defaults;
        return estimateListPriceUsd({ providerId, model: name, ...tokens });
      }),
    );
    const known = costs.filter((cost) => cost !== undefined);
    const unpriced = costs.length - known.length;
    return {
      ...(unpriced ? {} : { costUsd: known.reduce((sum, cost) => sum + cost, 0) }),
      unpriced,
      basis: past.length ? "past_tests" : "typical",
    };
  }

  public async listCases(workspaceId?: string, after?: string): Promise<AgentTestCasePage> {
    return await this.tests.listCases(this.host.normalizeWorkspaceId(workspaceId), after);
  }

  public async createCase(input: AgentTestCaseInput, actorId?: string): Promise<AgentTestCase> {
    const at = this.now().toISOString();
    return this.tests.createCase(
      {
        caseId: randomUUID(),
        workspaceId: this.host.normalizeWorkspaceId(input.workspaceId),
        title: input.title,
        assignment: input.assignment,
        criteria: input.criteria ?? [...DEFAULT_AGENT_TEST_CRITERIA],
        createdAt: at,
        updatedAt: at,
      },
      actorId,
    );
  }

  public async deleteCase(caseId: string): Promise<void> {
    await this.tests.deleteCase(caseId);
  }

  private get tests() {
    return this.host.storage.agentTests;
  }

  private now(): Date {
    return this.host.now?.() ?? new Date();
  }

  private async prepare(input: AgentTestCandidateInput): Promise<Prepared> {
    const { agent, model: own } = await this.resolve(input);
    // A model chosen for the test takes the place of the agent's. Its backups and privacy choice don't apply here.
    const model = input.model ?? pickModel(own);
    return {
      candidate: {
        kind: input.kind,
        name: agent?.name ?? "Goatherder",
        ...(agent && input.kind !== "draft"
          ? { agentId: agent.agentId, revision: agent.revision, sha256: agent.sha256 }
          : {}),
        ...(input.kind === "draft" && input.agentId ? { agentId: input.agentId } : {}),
        ...(model ? { model } : {}),
        ...(input.model ? { modelChosen: true } : {}),
      },
      ...(agent ? { agent } : {}),
      ...(model ? { model } : {}),
    };
  }

  private async resolve(input: AgentTestCandidateInput): Promise<{ agent?: FrozenChatAgent; model?: AgentModel }> {
    const { agentProfiles } = this.host.storage;
    switch (input.kind) {
      case "agent":
        return previewAgentRuntime(agentProfiles, input.agentId);
      case "version":
        return resolveTestedRevision(agentProfiles, input.agentId, input.revision);
      case "draft":
        return resolveTestedDraft(agentProfiles, input.config, input.agentId);
      case "none":
        return {};
    }
  }

  private async chatSettings(level: AgentTestLevel, model: AgentModel | undefined): Promise<ChatSessionPrefsPatch> {
    const llm = await withCheckedProviders(this.llm, [model]);
    return withAgentModel({ patch: agentTestChatSettings(level), chat: undefined, next: model, llm });
  }

  private async execute(run: StoredAgentTestRun, actor: AgentTestActor): Promise<void> {
    const waiting = [...run.results];
    const renewal = setInterval(() => {
      this.tests.renewLease(run.runId, this.now().toISOString()).catch((error: unknown) => {
        log.warn("could not renew an agent test's lease", { runId: run.runId, error: messageOf(error) });
      });
    }, LEASE_RENEWAL_MS);
    renewal.unref();
    try {
      const local = usesLocalProvider(
        this.llm,
        run.results.map(({ candidate }) => candidate.model?.providerId),
      );
      const work = async () => {
        for (let next = waiting.shift(); next; next = waiting.shift()) {
          const result = next;
          const answer = () => this.answer(run, result, actor);
          await (local ? this.inLocalTurn(answer) : answer());
        }
      };
      await Promise.all(Array.from({ length: local ? 1 : AT_THE_SAME_TIME }, work));
    } finally {
      clearInterval(renewal);
    }
    await this.settle(await this.tests.getRun(run.runId));
  }

  /** Agents on this computer's own model would slow each other down until some time out, so they take turns. */
  private async inLocalTurn(answer: () => Promise<void>): Promise<void> {
    const turn = this.lastLocal.then(answer);
    this.lastLocal = turn.catch(() => undefined);
    await turn;
  }

  private async answer(run: StoredAgentTestRun, result: StoredAgentTestResult, actor: AgentTestActor): Promise<void> {
    try {
      const sessionId = await this.host.createHiddenChat(run.workspaceId);
      // Tied to its test before anything is sent, because admission finds the limits through this.
      if (!(await this.tests.startResult(result.resultId, sessionId, this.now().toISOString()))) {
        await this.host.deleteChat(sessionId);
        return;
      }
      await this.host.configureChat(sessionId, await this.chatSettings(run.level, result.candidate.model));
      await this.host.send(sessionId, result.resultId, run.assignment, actor);
    } catch (error) {
      const turn = await readAgentTestTurn(this.host.storage, result.resultId);
      // A saved turn says more than the error, and may still be going on.
      if (!turn) {
        log.warn("an agent test candidate could not answer", { runId: run.runId, error: messageOf(error) });
        const reason = isGoatError(error) ? messageOf(error) : "GoatCitadel couldn't send the assignment.";
        await this.tests.updateResult(result.resultId, "failed", { error: reason, toolCalls: [], skills: [] });
      }
    }
  }

  /** Brings a run up to date with its saved turns, so a restart or a late approval can't leave it wrong. */
  private async settle(run: StoredAgentTestRun): Promise<StoredAgentTestRun> {
    if (run.status !== "running") return run;
    const abandoned = Date.parse(run.leaseAt) < this.now().getTime() - LEASE_MS;
    for (const result of run.results.filter(isActive)) {
      const turn = result.sessionId ? await readAgentTestTurn(this.host.storage, result.resultId) : undefined;
      if (turn && (turn.outcome || turn.status !== result.status))
        await this.tests.updateResult(result.resultId, turn.status, turn.outcome);
      else if (!turn && abandoned)
        await this.tests.updateResult(result.resultId, "not_run", {
          error: "GoatCitadel stopped before this agent started.",
          toolCalls: [],
          skills: [],
        });
    }
    const current = await this.tests.getRun(run.runId);
    if (current.status !== "running" || current.results.some(isActive)) return current;
    await this.tests.finishRun(run.runId, "finished", this.now().toISOString());
    return this.tests.getRun(run.runId);
  }

  /** What a client may see. While names are hidden, nothing that could identify an agent leaves the Gateway. */
  private async present(run: StoredAgentTestRun): Promise<AgentTestRun> {
    const { results, leaseAt: _leaseAt, ...shown } = run;
    return { ...shown, results: await Promise.all(results.map((result) => this.presentResult(run, result))) };
  }

  private async presentResult(run: StoredAgentTestRun, result: StoredAgentTestResult): Promise<AgentTestResult> {
    const { resultId, position, status, startedAt, outcome, candidate, agent } = result;
    const approvalId =
      status === "needs_approval" ? (await readAgentTestTurn(this.host.storage, resultId))?.approvalId : undefined;
    const shown: AgentTestResult = {
      resultId,
      label: labelOf(position),
      status,
      ...(startedAt && !run.namesHidden ? { startedAt } : {}),
      ...(approvalId ? { approvalId } : {}),
    };
    if (run.namesHidden) {
      return {
        ...shown,
        ...(outcome?.answer ? { answer: outcome.answer } : {}),
        // The provider's own message can name the model.
        ...(outcome?.error ? { error: "This one ended with an error. Show names to see it." } : {}),
        ...(outcome ? { toolCalls: outcome.toolCalls } : {}),
      };
    }
    const outdated = run.status === "running" ? undefined : await this.whyOutdated(result);
    return {
      ...shown,
      ...outcome,
      candidate,
      instructions: agent ? renderChatAgentInstructions(agent) : null,
      ...(outdated ? { outdated } : {}),
    };
  }

  /** Whether the same test would now use something else. An old version and a draft never change. */
  private async whyOutdated({
    candidate,
    outcome,
  }: StoredAgentTestResult): Promise<AgentTestResult["outdated"] | undefined> {
    if (candidate.kind === "agent" && candidate.agentId) {
      const profile = await this.host.storage.agentProfiles.find(candidate.agentId);
      if (!profile) return "agent_deleted";
      if (referenceTo(profile)?.sha256 !== candidate.sha256) return "agent_changed";
    }
    if (candidate.model?.model || !outcome?.model) return undefined;
    const now = readChatModelDefaults(this.llm);
    return now.providerId === outcome.providerId && now.model === outcome.model ? undefined : "model_changed";
  }
}

function summarize(run: StoredAgentTestRun): AgentTestRunSummary {
  const { runId, level, status, namesHidden, createdAt, finishedAt, results } = run;
  return {
    runId,
    level,
    status,
    namesHidden,
    createdAt,
    ...(finishedAt ? { finishedAt } : {}),
    assignment: run.assignment.slice(0, SUMMARY_CHARS),
    names: namesHidden ? [] : results.map(({ candidate }) => candidate.name),
    candidateCount: results.length,
    answeredCount: results.filter(({ outcome }) => outcome?.answer).length,
    scored: run.reviews.some(({ kind, scores }) => kind === "person" && scores.length > 0),
  };
}

function assertScoresFit(run: StoredAgentTestRun, scores: AgentTestReviewInput["scores"]): void {
  const criteria = new Set(run.criteria.map(({ id }) => id));
  const results = new Set(run.results.map(({ resultId }) => resultId));
  const fits = scores.every(
    (entry) => results.delete(entry.resultId) && Object.keys(entry.scores).every((id) => criteria.has(id)),
  );
  if (!fits) throw new ValidationError({ field: "scores", message: "These scores don't belong to this test." });
}

function pickModel(own: AgentModel | undefined): AgentTestCandidate["model"] {
  const { providerId, model, thinkingLevel } = own ?? {};
  return model || thinkingLevel
    ? { ...(model ? { providerId, model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) }
    : undefined;
}

function shuffled<T>(items: readonly T[]): T[] {
  return items.reduce<T[]>((order, item) => {
    order.splice(randomInt(order.length + 1), 0, item);
    return order;
  }, []);
}

const isActive = ({ status }: StoredAgentTestResult) => AGENT_TEST_ACTIVE_STATUSES.includes(status);

function ignoreMissing(error: unknown): void {
  if (!(error instanceof NotFoundError)) throw error;
}

function messageOf(error: unknown): string {
  return String(redactStructuredSecrets(error instanceof Error ? error.message : String(error)).value);
}
