import { createHash, randomUUID } from "node:crypto";
import {
  CHAT_GOAL_NO_PROGRESS_LIMIT,
  CHAT_GOAL_SAME_FAILURE_LIMIT,
  ConflictError,
  NotFoundError,
  ValidationError,
  type ChatGoalCheckResult,
  type ChatGoalRunAction,
  type ChatGoalRunRecord,
  type ChatGoalRunResponse,
  type ChatGoalRunStartInput,
  type ChatTurnLifecycleStatus,
} from "@goatcitadel/contracts";
import type { AsyncStorage, ChatGoalRunPatch, StoredChatGoalRun } from "@goatcitadel/storage";
import { logger } from "@goatcitadel/gateway-core";
import {
  buildGoalStepMessage,
  GOAL_NEEDS_SAVED_TURNS,
  normalizeFailure,
  readGoalAnswer,
  shortenCheckOutput,
} from "./chat-goal-run-messages.js";

const log = logger.child("chat-goal-runs");
const MAX_RUNNING_GOALS = 50;
/** Leaves room for a message the operator queued while the step was running: it goes first. */
const STEP_GAP_MS = 3_000;
/** About five minutes of a busy chat before the goal gives up on sending a step. */
const MAX_SEND_CONFLICTS = 150;
const SHELL_SETTING_OFF =
  'A check command needs "Shell commands in Chat". Switch it on in Settings, or start the goal without a command.';

export interface GoalStep {
  status: ChatTurnLifecycleStatus;
  answer?: string;
}

export type GoalCheckOutcome =
  | { kind: "ran"; exitCode?: number; output: string }
  /** The command may not run any more, or would need an approval. */
  | { kind: "blocked"; detail: string }
  /** The Gateway is pausing its background work; the same step is checked again later. */
  | { kind: "later" };

export interface ChatGoalRunDeps {
  repo: Pick<AsyncStorage["chatGoalRuns"], "get" | "listRunning" | "start" | "update">;
  now(): Date;
  /** `eligible` is false for channel chats, helpers and chats GoatCitadel made for itself. */
  readChat(sessionId: string): Promise<{ workspaceId: string; eligible: boolean } | undefined>;
  readiness(): Promise<{ savedTurns: boolean; checks: boolean; paused: boolean }>;
  resolveCheckFolder(input: { sessionId: string; workspaceId: string; command: string }): Promise<string>;
  /** Why the exact command could not run without asking, or nothing when it can. */
  inspectCheck(run: GoalCheckTarget): Promise<string | undefined>;
  runCheck(run: StoredChatGoalRun, signal: AbortSignal): Promise<GoalCheckOutcome>;
  isChatBusy(workspaceId: string, sessionId: string): Promise<boolean>;
  /** What one reply used at API prices, with the helpers it started. The operator's own messages are never counted. */
  readReplyUseUsd(sessionId: string, turnId: string): Promise<number>;
  /** False when a finished reply got no tool result that the goal did not have yet. */
  broughtSomethingNew(run: StoredChatGoalRun, turnId: string): Promise<boolean>;
  readStep(sessionId: string, turnId: string): Promise<GoalStep | undefined>;
  /** Settles when the turn does. Sending the same turn id again never starts a second turn. */
  sendStep(run: StoredChatGoalRun, turnId: string, content: string): Promise<void>;
}

export interface GoalCheckTarget {
  goalId: string;
  sessionId: string;
  workspaceId: string;
  checkCommand: string;
  checkFolder: string;
}

/**
 * Works on a chat's goal one saved chat turn at a time. Everything it needs is in storage, so it carries on after a
 * restart. It only looks at finished turns and an idle chat, which is why the operator's own messages go first.
 */
export class ChatGoalRunService {
  private readonly advancing = new Map<string, AbortController>();
  private readonly sending = new Set<string>();
  private readonly sendConflicts = new Map<string, number>();
  private readonly tasks = new Set<Promise<void>>();

  public constructor(private readonly deps: ChatGoalRunDeps) {}

  public async status(sessionId: string): Promise<ChatGoalRunResponse> {
    await this.requireChat(sessionId);
    return this.respond(await this.deps.repo.get(sessionId));
  }

  public async start(request: {
    sessionId: string;
    input: ChatGoalRunStartInput;
    actorId: string;
    actorSource?: string;
  }): Promise<ChatGoalRunResponse> {
    const { sessionId, input } = request;
    const { workspaceId } = await this.requireOwnChat(sessionId);
    await this.requireReady(input.checkCommand);
    const goalId = randomUUID();
    let checkFolder: string | undefined;
    if (input.checkCommand) {
      checkFolder = await this.deps.resolveCheckFolder({ sessionId, workspaceId, command: input.checkCommand });
      const target = { goalId, sessionId, workspaceId, checkCommand: input.checkCommand, checkFolder };
      const problem = await this.deps.inspectCheck(target);
      if (problem) throw new ValidationError({ field: "checkCommand", message: problem });
    }
    return this.respond(
      await this.deps.repo.start({
        goalId,
        sessionId,
        workspaceId,
        goal: input.goal,
        checkCommand: input.checkCommand,
        checkFolder,
        budgetUsd: input.budgetUsd,
        actorId: request.actorId,
        actorSource: request.actorSource,
        at: this.at(),
      }),
    );
  }

  public async act(request: {
    sessionId: string;
    goalId: string;
    action: ChatGoalRunAction;
  }): Promise<ChatGoalRunResponse> {
    await this.requireChat(request.sessionId);
    const run = await this.deps.repo.get(request.sessionId);
    if (!run) throw new NotFoundError({ entity: "Goal", id: request.goalId });
    if (run.goalId !== request.goalId)
      throw new ConflictError({ message: "This chat has a newer goal. Refresh and try again." });
    const patch = await this.patchFor(run, request.action);
    if (!patch) return this.respond(run);
    const saved = await this.deps.repo.update(run, patch, this.at());
    if (saved.status !== "running") this.advancing.get(run.sessionId)?.abort();
    return this.respond(saved);
  }

  /** Moves every running goal on by one decision. It never waits for a turn or a check command. */
  public async sweep(): Promise<void> {
    const ready = await this.deps.readiness();
    if (ready.paused) return;
    for (const run of await this.deps.repo.listRunning(MAX_RUNNING_GOALS)) {
      if (this.advancing.has(run.sessionId)) continue;
      if (!ready.savedTurns) {
        // A step already sent stays in hand and is settled when the goal carries on.
        await this.pause(run, "step_failed", GOAL_NEEDS_SAVED_TURNS).catch((error: unknown) =>
          this.reportAdvanceError(run, error),
        );
        continue;
      }
      const controller = new AbortController();
      this.advancing.set(run.sessionId, controller);
      this.track(
        this.advance(run, controller.signal)
          .catch((error: unknown) => this.reportAdvanceError(run, error))
          .finally(() => this.advancing.delete(run.sessionId)),
      );
    }
  }

  /** Stops check commands when the Gateway closes. The goals carry on from storage at the next start. */
  public stop(): void {
    for (const controller of this.advancing.values()) controller.abort();
  }

  /** Resolves when nothing this process started for a goal is still going. */
  public async settled(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all(this.tasks);
  }

  private async advance(run: StoredChatGoalRun, signal: AbortSignal): Promise<void> {
    if (!run.stepTurnId) return this.beginStep(run);
    const step = await this.deps.readStep(run.sessionId, run.stepTurnId);
    if (!step) return this.sendAgain(run);
    if (isUnfinished(step.status)) return;
    this.sendConflicts.delete(run.goalId);
    await this.settleStep(run, step, signal);
  }

  private async beginStep(run: StoredChatGoalRun): Promise<void> {
    if (run.stepsUsed > 0 && this.deps.now().getTime() - Date.parse(run.updatedAt) < STEP_GAP_MS) return;
    if (!(await this.isOwnChat(run))) return this.pause(run, "step_failed", CHAT_LOST);
    if (await this.deps.isChatBusy(run.workspaceId, run.sessionId)) return;
    const turnId = randomUUID();
    const started = await this.deps.repo.update(
      run,
      { stepsUsed: run.stepsUsed + 1, stepTurnId: turnId, lastTurnId: turnId },
      this.at(),
    );
    this.send(started, turnId);
  }

  private async sendAgain(run: StoredChatGoalRun): Promise<void> {
    if (!run.stepTurnId || this.sending.has(run.stepTurnId)) return;
    if (!(await this.isOwnChat(run))) return this.pauseUnsent(run, CHAT_LOST);
    if (await this.deps.isChatBusy(run.workspaceId, run.sessionId)) return;
    this.send(run, run.stepTurnId);
  }

  private send(run: StoredChatGoalRun, turnId: string): void {
    this.sending.add(turnId);
    this.track(
      this.deps
        .sendStep(run, turnId, buildGoalStepMessage(run))
        .catch((error: unknown) => this.handleSendError(run, turnId, error))
        .catch((error: unknown) => this.reportAdvanceError(run, error))
        .finally(() => this.sending.delete(turnId)),
    );
  }

  /** A turn that got as far as being saved reports its own failure, so only a step that never started is handled. */
  private async handleSendError(run: StoredChatGoalRun, turnId: string, error: unknown): Promise<void> {
    if (await this.deps.readStep(run.sessionId, turnId)) return;
    if (error instanceof ConflictError) {
      const conflicts = (this.sendConflicts.get(run.goalId) ?? 0) + 1;
      this.sendConflicts.set(run.goalId, conflicts);
      if (conflicts < MAX_SEND_CONFLICTS) return;
    }
    this.sendConflicts.delete(run.goalId);
    const current = await this.deps.repo.get(run.sessionId);
    if (current?.goalId !== run.goalId || current.stepTurnId !== turnId || current.status !== "running") return;
    await this.pauseUnsent(current, errorMessage(error));
  }

  /** The step never happened, so it is not counted and "Keep going" starts it afresh. */
  private async pauseUnsent(run: StoredChatGoalRun, detail: string): Promise<void> {
    const patch = { ...CLEAR_STEP, stepsUsed: Math.max(0, run.stepsUsed - 1) };
    await this.pause(run, "step_failed", detail, patch);
  }

  private async isOwnChat(run: StoredChatGoalRun): Promise<boolean> {
    const chat = await this.deps.readChat(run.sessionId);
    return chat?.eligible === true && chat.workspaceId === run.workspaceId;
  }

  private async settleStep(run: StoredChatGoalRun, step: GoalStep, signal: AbortSignal): Promise<void> {
    const spent = await this.readReplyInHandUsd(run);
    const costUsd = run.costUsd + spent;
    const settled = { ...CLEAR_STEP, costUsd };
    if (step.status === "cancelled") return this.pause(run, "step_stopped", undefined, settled);
    if (step.status === "failed") return this.pause(run, "step_failed", undefined, settled);
    const answer = readGoalAnswer(step.answer);
    if (!run.checkCommand) {
      if (answer.kind === "met") return this.save(run, { ...settled, status: "done", reason: "not_checked" });
      if (answer.kind === "blocked") return this.pause(run, "needs_you", answer.need, settled);
      return this.save(run, { ...settled, ...(await this.nextFrom({ ...run, costUsd })) });
    }
    const outcome = (await this.deps.readiness()).checks
      ? await this.deps.runCheck(run, signal)
      : ({ kind: "blocked", detail: SHELL_SETTING_OFF } as const);
    // Paused, ended or closing: the finished step stays in hand and is checked again when the goal carries on.
    if (signal.aborted || outcome.kind === "later") return;
    // Still unchecked, so the step stays in hand here too, and is counted once it is checked.
    if (outcome.kind === "blocked") return this.pause(run, "check_blocked", outcome.detail);
    const lastCheck: ChatGoalCheckResult = {
      passed: outcome.exitCode === 0,
      ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
      output: shortenCheckOutput(outcome.output),
      checkedAt: this.at(),
    };
    if (lastCheck.passed) {
      return this.save(run, {
        ...settled,
        lastCheck,
        status: "done",
        reason: "check_passed",
        sameFailureCount: 0,
        failureKey: undefined,
      });
    }
    const failureKey = createHash("sha256").update(normalizeFailure(lastCheck)).digest("hex");
    const sameFailureCount = failureKey === run.failureKey ? run.sameFailureCount + 1 : 1;
    const failure = { ...settled, lastCheck, failureKey, sameFailureCount };
    if (answer.kind === "blocked") return this.pause(run, "needs_you", answer.need, failure);
    if (sameFailureCount >= CHAT_GOAL_SAME_FAILURE_LIMIT) return this.pause(run, "same_failure", undefined, failure);
    return this.save(run, { ...failure, ...(await this.nextFrom({ ...run, costUsd })) });
  }

  private async readReplyInHandUsd({ sessionId, stepTurnId }: StoredChatGoalRun): Promise<number> {
    return stepTurnId ? await this.deps.readReplyUseUsd(sessionId, stepTurnId) : 0;
  }

  /** An unfinished goal goes on unless its replies stopped bringing anything new or the operator's limit is used. */
  private async nextFrom(run: StoredChatGoalRun): Promise<ChatGoalRunPatch> {
    const isNew = !run.stepTurnId || (await this.deps.broughtSomethingNew(run, run.stepTurnId));
    const noProgressCount = isNew ? 0 : run.noProgressCount + 1;
    const stuck = noProgressCount >= CHAT_GOAL_NO_PROGRESS_LIMIT;
    return { noProgressCount, ...(stuck ? ({ status: "paused", reason: "no_progress" } as const) : limitReached(run)) };
  }

  private async patchFor(run: StoredChatGoalRun, action: ChatGoalRunAction): Promise<ChatGoalRunPatch | undefined> {
    if (run.status !== "running" && run.status !== "paused") return undefined;
    if (action === "end") return { status: "ended", reason: undefined, detail: undefined };
    if (action === "pause") return run.status === "paused" ? undefined : { status: "paused", reason: "paused_by_you" };
    if (run.status === "running") return undefined;
    await this.requireOwnChat(run.sessionId);
    await this.requireReady(run.checkCommand);
    // A step that is still to be checked comes first; its result decides whether more use is needed.
    const another =
      !run.stepTurnId && run.budgetPerRunUsd !== undefined && limitReached(run).status
        ? { costLimitUsd: run.costUsd + run.budgetPerRunUsd }
        : {};
    return {
      ...another,
      status: "running",
      reason: undefined,
      detail: undefined,
      sameFailureCount: 0,
      failureKey: undefined,
      noProgressCount: 0,
    };
  }

  private async pause(
    run: StoredChatGoalRun,
    reason: ChatGoalRunRecord["reason"],
    detail?: string,
    patch: ChatGoalRunPatch = {},
  ): Promise<void> {
    await this.save(run, { ...patch, status: "paused", reason, detail });
  }

  private async save(run: StoredChatGoalRun, patch: ChatGoalRunPatch): Promise<void> {
    await this.deps.repo.update(run, patch, this.at());
  }

  private async requireChat(sessionId: string) {
    const chat = await this.deps.readChat(sessionId);
    if (!chat) throw new NotFoundError({ entity: "Chat session", id: sessionId });
    return chat;
  }

  private async requireOwnChat(sessionId: string) {
    const chat = await this.requireChat(sessionId);
    if (!chat.eligible) throw new ConflictError({ message: "A goal needs a chat you started in GoatCitadel." });
    return chat;
  }

  private async requireReady(checkCommand: string | undefined): Promise<void> {
    const ready = await this.deps.readiness();
    if (ready.paused) {
      throw new ConflictError({
        message: "Automatic work is paused, so a goal can't run. Turn it on in Settings › Safety.",
      });
    }
    if (!ready.savedTurns) throw new ConflictError({ message: GOAL_NEEDS_SAVED_TURNS });
    if (checkCommand && !ready.checks) throw new ConflictError({ message: SHELL_SETTING_OFF });
  }

  private async respond(run: StoredChatGoalRun | undefined): Promise<ChatGoalRunResponse> {
    const { checks } = await this.deps.readiness();
    if (!run) return { checksAvailable: checks, goalRun: null };
    // A reply still in hand is added to what is shown only: it is saved once, when it is settled.
    const inHand = await this.readReplyInHandUsd(run);
    return { checksAvailable: checks, goalRun: toPublic({ ...run, costUsd: run.costUsd + inHand }) };
  }

  /** Another change won, for example Pause: the next sweep starts from the saved goal. */
  private reportAdvanceError(run: StoredChatGoalRun, error: unknown): void {
    if (error instanceof ConflictError) return;
    log.warn("goal step could not be advanced", {
      goalId: run.goalId,
      sessionId: run.sessionId,
      error: errorMessage(error),
    });
  }

  private track(task: Promise<void>): void {
    this.tasks.add(task);
    const done = () => {
      this.tasks.delete(task);
    };
    void task.then(done, done);
  }

  private at(): string {
    return this.deps.now().toISOString();
  }
}

const CLEAR_STEP = { stepTurnId: undefined } satisfies ChatGoalRunPatch;
const CHAT_LOST = "This chat can't work on a goal any more.";

/** Only a limit the operator set can stop a goal. */
function limitReached({
  costUsd,
  costLimitUsd,
}: Pick<StoredChatGoalRun, "costUsd" | "costLimitUsd">): ChatGoalRunPatch {
  return costLimitUsd !== undefined && costUsd >= costLimitUsd ? { status: "paused", reason: "budget_used" } : {};
}

function isUnfinished(status: ChatTurnLifecycleStatus): boolean {
  return status !== "completed" && status !== "partial" && status !== "failed" && status !== "cancelled";
}

function toPublic(run: StoredChatGoalRun): ChatGoalRunRecord {
  const {
    actorId: _actor,
    actorSource: _source,
    stepTurnId: _turn,
    failureKey: _key,
    stepsUsed: _replies,
    ...rest
  } = run;
  return rest;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
