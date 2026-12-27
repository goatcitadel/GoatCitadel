import type {
  ChatDelegationStepRecord,
  ChatMode,
  LearnedMemoryItemRecord,
  ToolPolicyActorContext,
} from "@goatcitadel/contracts";
import { looksSensitive } from "./chat-learned-memory-service.js";

export interface ChatGoalCommandPolicyContext {
  policyRunId?: string;
  policyTaskId?: string;
  operatorId?: string;
  authActorId?: string;
  authActorSource?: ToolPolicyActorContext["authActorSource"];
  permissionProfileId?: string;
  localOperatorOverrideId?: string;
  surface?: ToolPolicyActorContext["surface"];
  fullWebAccess?: boolean;
}

export interface ChatGoalCommandDependencies {
  extractAndPersistLearnedMemory(
    sessionId: string,
    content: string,
    source: { role: "user" | "assistant"; sourceRef: string },
  ): Promise<void>;
  getSession(sessionId: string): Promise<unknown>;
  listChatSessionLearnedMemory(
    sessionId: string,
    limit?: number,
  ): Promise<{ items: LearnedMemoryItemRecord[]; conflicts: unknown[] }>;
  runChatDelegation(
    sessionId: string,
    input: {
      objective: string;
      roles: string[];
      mode: "sequential";
      surfaceMode?: ChatMode;
      policyRunId?: string;
      policyTaskId?: string;
      operatorId?: string;
      authActorId?: string;
      authActorSource?: ToolPolicyActorContext["authActorSource"];
      permissionProfileId?: string;
      localOperatorOverrideId?: string;
      surface?: ToolPolicyActorContext["surface"];
      fullWebAccess?: boolean;
      steps?: Array<{
        stepId: string;
        index: number;
        role: string;
        dependsOnStepIds?: string[];
      }>;
    },
    callbacks?: undefined,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{ runId: string; taskId?: string; steps: ChatDelegationStepRecord[]; stitchedOutput?: string }>;
  updateChatSessionLearnedMemory(
    sessionId: string,
    itemId: string,
    input: { status?: "active" | "superseded" | "disabled"; content?: string; confidence?: number },
  ): Promise<LearnedMemoryItemRecord>;
}

type GoalCommandAction = "status" | "pause" | "resume" | "clear" | "run";

interface GoalLoopOptions {
  maxIterations: number;
  budgetUsd: number;
  surfaceMode: ChatMode;
}

interface ParsedGoalCommand {
  action: GoalCommandAction;
  objective: string;
  options: GoalLoopOptions;
}

interface GoalLoopIteration {
  iteration: number;
  runId?: string;
  taskId?: string;
  verdict: "pass" | "fail" | "unknown" | "blocked";
  reason?: string;
  costUsd: number;
}

interface GoalLoopResult {
  ok: boolean;
  objective: string;
  stopReason: "goal_hit" | "iteration_cap" | "budget_cap" | "blocked";
  iterations: GoalLoopIteration[];
  totalCostUsd: number;
  maxIterations: number;
  budgetUsd: number;
  latestOutput?: string;
  pendingDelegation?: Promise<unknown>;
}

const GOAL_LOOP_ITERATION_TIMEOUT_MS = 5 * 60 * 1000;
const LEGACY_RESUME_GOAL_OPTIONS: GoalLoopOptions = {
  maxIterations: 1,
  budgetUsd: 0.5,
  surfaceMode: "code",
};
const activeGoalLoopSessionIds = new Set<string>();

class GoalLoopIterationTimeout extends Error {
  constructor(readonly settlement: Promise<unknown>) {
    super(
      "Goal iteration timed out. Cancellation requested. Wait for the delegation to finish before starting another goal.",
    );
  }
}

export async function handleGoalCommand(
  deps: ChatGoalCommandDependencies,
  sessionId: string,
  args: string[],
  policyContext: ChatGoalCommandPolicyContext = {},
): Promise<{ ok: boolean; message: string }> {
  const parsedGoal = parseGoalCommandArgs(args);
  if (parsedGoal.action === "status") {
    return { ok: true, message: formatGoalMemoryList(await readGoalMemory(deps, sessionId)) };
  }
  if (parsedGoal.action === "pause" || parsedGoal.action === "clear") {
    const goals = await readGoalMemory(deps, sessionId);
    const targets =
      parsedGoal.action === "pause"
        ? goals.filter((item) => item.status === "active" || item.status === "conflict")
        : goals.filter((item) => item.status !== "disabled");
    for (const item of targets) {
      await updateGoalMemory(deps, sessionId, item.itemId, { status: "disabled" });
    }
    return {
      ok: true,
      message:
        targets.length === 0
          ? `No ${parsedGoal.action === "pause" ? "active" : "stored"} session goals to ${parsedGoal.action}.`
          : `${parsedGoal.action === "pause" ? "Paused" : "Cleared"} ${targets.length} session goal(s).`,
    };
  }

  let objective = parsedGoal.objective;
  let loopOptions = parsedGoal.options;
  let shouldPersistGoalMemory = true;
  if (activeGoalLoopSessionIds.has(sessionId)) {
    return {
      ok: false,
      message: "A /goal loop is already running for this session. Wait for it to finish before starting another.",
    };
  }
  activeGoalLoopSessionIds.add(sessionId);
  const release = () => {
    activeGoalLoopSessionIds.delete(sessionId);
  };
  let pendingDelegation: Promise<unknown> | undefined;
  try {
    if (parsedGoal.action === "resume") {
      const paused = (await readGoalMemory(deps, sessionId)).find(
        (item) => item.status === "disabled" && isGoalCommandMemory(item),
      );
      if (!paused) {
        return { ok: false, message: "No paused session goal found to resume." };
      }
      await updateGoalMemory(deps, sessionId, paused.itemId, { status: "active" });
      const storedGoal = parseStoredGoalMemory(paused.content);
      objective = storedGoal.objective;
      loopOptions = storedGoal.options ?? {
        ...LEGACY_RESUME_GOAL_OPTIONS,
        surfaceMode: parsedGoal.options.surfaceMode,
      };
      shouldPersistGoalMemory = false;
    }
    if (!objective) {
      return {
        ok: false,
        message:
          "Usage: /goal Complete [objective] without stopping until [verifiable end state]. Optional: --max-iterations 3 --budget-usd 3",
      };
    }

    const loop = await runGoalLoop(deps, sessionId, objective, loopOptions, {
      persistGoalMemory: shouldPersistGoalMemory,
      policyContext,
    });
    pendingDelegation = loop.pendingDelegation;
    // A goal that stopped early is paused, which is the state `/goal resume` continues from.
    const nextStep = await storeWholeGoal(
      deps,
      sessionId,
      objective,
      loopOptions,
      loop.stopReason === "goal_hit" ? "active" : "disabled",
    ).then(
      (remembered) =>
        remembered && loop.stopReason !== "goal_hit" && !loop.pendingDelegation
          ? "Use /goal resume to continue the latest paused goal, or /goal clear to clear stored goals."
          : undefined,
      (error: unknown) =>
        loop.stopReason === "goal_hit"
          ? undefined
          : `The goal could not be paused for later: ${(error as Error).message}`,
    );
    return {
      ok: loop.ok,
      message: formatGoalLoopResult(loop, nextStep),
    };
  } finally {
    if (pendingDelegation) {
      void pendingDelegation.then(release, release);
    } else {
      release();
    }
  }
}

/**
 * Stores the whole goal under one item. Learned memory keeps only a goal's first sentence and drops its limits, and each
 * run's own instructions can file it again. False when the goal was not remembered at all, or holds a secret: the
 * extractor screens only the sentences it keeps, so the rest is screened here.
 */
async function storeWholeGoal(
  deps: ChatGoalCommandDependencies,
  sessionId: string,
  objective: string,
  options: GoalLoopOptions,
  status: "active" | "disabled",
): Promise<boolean> {
  const content = serializeGoalMemory(objective, options);
  if (looksSensitive(content)) return false;
  const goals = await readGoalMemory(deps, sessionId);
  const [stored, ...copies] = goals.filter((item) => remembersObjective(item, objective));
  if (!stored) return false;
  for (const copy of copies) {
    await updateGoalMemory(deps, sessionId, copy.itemId, { status: "superseded" });
  }
  await updateGoalMemory(deps, sessionId, stored.itemId, {
    status,
    content,
  });
  return true;
}

function remembersObjective(item: LearnedMemoryItemRecord, objective: string): boolean {
  if (!isGoalCommandMemory(item)) return false;
  const stored = parseStoredGoalMemory(item.content);
  const wanted = objective.normalize("NFKC");
  if (stored.objective === objective || stored.objective === wanted) return true;
  // Without its limits an item may hold only the first sentence.
  return !stored.options && /[.!?]$/.test(stored.objective) && wanted.startsWith(`${stored.objective} `);
}

/** Learned memory also files ordinary sentences that mention a goal; only these came from `/goal`. */
function isGoalCommandMemory(item: LearnedMemoryItemRecord): boolean {
  return /^goal:/i.test(item.content);
}

async function runGoalLoop(
  deps: ChatGoalCommandDependencies,
  sessionId: string,
  objective: string,
  options: GoalLoopOptions,
  runtimeOptions: { persistGoalMemory?: boolean; policyContext?: ChatGoalCommandPolicyContext } = {},
): Promise<GoalLoopResult> {
  if (runtimeOptions.persistGoalMemory !== false) {
    await deps.extractAndPersistLearnedMemory(sessionId, serializeGoalMemory(objective, options), {
      role: "user",
      sourceRef: "chat-command:/goal",
    });
    await storeWholeGoal(deps, sessionId, objective, options, "active");
  }

  const iterations: GoalLoopIteration[] = [];
  const seenChildSessions = new Set<string>();
  let latestOutput: string | undefined;
  let totalCostUsd = 0;
  let consecutiveUnknownVerdicts = 0;

  for (let index = 0; index < options.maxIterations; index += 1) {
    if (totalCostUsd >= options.budgetUsd) {
      return buildLoopResult(false, objective, "budget_cap", iterations, totalCostUsd, options, latestOutput);
    }

    const iteration = index + 1;
    let response: Awaited<ReturnType<ChatGoalCommandDependencies["runChatDelegation"]>>;
    try {
      response = await withGoalLoopTimeout((abortSignal) =>
        deps.runChatDelegation(
          sessionId,
          {
            objective: buildGoalIterationObjective({
              objective,
              iteration,
              maxIterations: options.maxIterations,
              previousVerifierOutput: latestOutput,
            }),
            roles: ["coder", "qa"],
            mode: "sequential",
            surfaceMode: options.surfaceMode,
            policyRunId: runtimeOptions.policyContext?.policyRunId,
            policyTaskId: runtimeOptions.policyContext?.policyTaskId,
            operatorId: runtimeOptions.policyContext?.operatorId,
            authActorId: runtimeOptions.policyContext?.authActorId,
            authActorSource: runtimeOptions.policyContext?.authActorSource,
            permissionProfileId: runtimeOptions.policyContext?.permissionProfileId,
            localOperatorOverrideId: runtimeOptions.policyContext?.localOperatorOverrideId,
            surface: runtimeOptions.policyContext?.surface,
            fullWebAccess: runtimeOptions.policyContext?.fullWebAccess,
            steps: [
              {
                stepId: `goal-${iteration}-implement`,
                index: 0,
                role: "coder",
              },
              {
                stepId: `goal-${iteration}-verify`,
                index: 1,
                role: "qa",
                dependsOnStepIds: [`goal-${iteration}-implement`],
              },
            ],
          },
          undefined,
          { abortSignal },
        ),
      );
    } catch (error) {
      const result = buildLoopResult(
        false,
        objective,
        "blocked",
        [
          ...iterations,
          {
            iteration,
            verdict: "blocked",
            reason: (error as Error).message,
            costUsd: 0,
          },
        ],
        totalCostUsd,
        options,
        latestOutput,
      );
      if (error instanceof GoalLoopIterationTimeout) {
        result.pendingDelegation = error.settlement;
      }
      return result;
    }

    const iterationCostUsd = await estimateDelegationRunCostUsd(deps, response.steps, seenChildSessions);
    totalCostUsd += iterationCostUsd;
    const qaStep = [...response.steps].reverse().find((step) => step.role === "qa");
    const verifierOutput = qaStep?.status === "completed" ? qaStep.output : undefined;
    latestOutput = verifierOutput ?? latestOutput;
    const stepBlocked = response.steps.some((step) => step.status === "failed" || step.status === "skipped");
    const verdict = stepBlocked
      ? { status: "blocked" as const, reason: qaStep?.error }
      : parseGoalVerifierVerdict(verifierOutput);
    if (verdict.status === "unknown") {
      consecutiveUnknownVerdicts += 1;
    } else {
      consecutiveUnknownVerdicts = 0;
    }
    iterations.push({
      iteration,
      runId: response.runId,
      taskId: response.taskId,
      verdict: verdict.status,
      reason: verdict.reason,
      costUsd: iterationCostUsd,
    });

    if (verdict.status === "pass") {
      return buildLoopResult(true, objective, "goal_hit", iterations, totalCostUsd, options, latestOutput);
    }
    if (verdict.status === "blocked" || consecutiveUnknownVerdicts >= 2) {
      return buildLoopResult(false, objective, "blocked", iterations, totalCostUsd, options, latestOutput);
    }
    if (totalCostUsd >= options.budgetUsd) {
      return buildLoopResult(false, objective, "budget_cap", iterations, totalCostUsd, options, latestOutput);
    }
  }

  return buildLoopResult(
    false,
    objective,
    totalCostUsd >= options.budgetUsd ? "budget_cap" : "iteration_cap",
    iterations,
    totalCostUsd,
    options,
    latestOutput,
  );
}

function buildLoopResult(
  ok: boolean,
  objective: string,
  stopReason: GoalLoopResult["stopReason"],
  iterations: GoalLoopIteration[],
  totalCostUsd: number,
  options: GoalLoopOptions,
  latestOutput?: string,
): GoalLoopResult {
  return {
    ok,
    objective,
    stopReason,
    iterations,
    totalCostUsd,
    maxIterations: options.maxIterations,
    budgetUsd: options.budgetUsd,
    latestOutput,
  };
}

function parseGoalCommandArgs(args: string[]): ParsedGoalCommand {
  const defaultOptions: GoalLoopOptions = {
    maxIterations: 3,
    budgetUsd: 3,
    surfaceMode: "code",
  };
  if (args.length === 0 || args[0]?.toLowerCase() === "list" || args[0]?.toLowerCase() === "status") {
    return { action: "status", objective: "", options: defaultOptions };
  }
  const first = args[0]?.toLowerCase();
  if ((first === "pause" || first === "resume" || first === "clear") && args.length === 1) {
    return { action: first, objective: "", options: defaultOptions };
  }
  if (first === "pause" || first === "resume" || first === "clear") {
    return { action: "run", objective: "", options: defaultOptions };
  }

  const objectiveParts: string[] = [];
  const options = { ...defaultOptions };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const [flag, inlineValue] = arg.split("=", 2);
    if (flag === "--max-iterations" || flag === "--iterations") {
      const raw = inlineValue ?? args[++index];
      options.maxIterations = clampInteger(Number(raw), 1, 8, defaultOptions.maxIterations);
      continue;
    }
    if (flag === "--budget-usd" || flag === "--max-cost-usd" || flag === "--budget") {
      const raw = inlineValue ?? args[++index];
      options.budgetUsd = clampNumber(Number(raw), 0.01, 100, defaultOptions.budgetUsd);
      continue;
    }
    if (flag === "--surface") {
      const raw = (inlineValue ?? args[++index] ?? "").toLowerCase();
      if (raw === "chat" || raw === "cowork" || raw === "code") {
        options.surfaceMode = raw;
      }
      continue;
    }
    objectiveParts.push(arg);
  }
  return {
    action: "run",
    objective: objectiveParts.join(" ").trim(),
    options,
  };
}

function buildGoalIterationObjective(input: {
  objective: string;
  iteration: number;
  maxIterations: number;
  previousVerifierOutput?: string;
}): string {
  return [
    `Goal: ${input.objective}`,
    `Iteration: ${input.iteration}/${input.maxIterations}`,
    "",
    "Work loop:",
    "1. Implement the smallest safe change that advances the goal.",
    "2. Run the validation that proves progress, or identify the exact blocker if validation cannot run.",
    "3. Keep changes scoped to the goal and preserve existing project patterns.",
    "",
    "The qa step must decide whether the verifiable stopping condition is met.",
    "The qa final response must end with exact lines:",
    "GOAL_STATUS: pass|fail",
    "GOAL_REASON: <one sentence>",
    input.previousVerifierOutput ? `\nPrevious verifier output:\n${input.previousVerifierOutput.slice(0, 3000)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function parseGoalVerifierVerdict(output?: string): { status: GoalLoopIteration["verdict"]; reason?: string } {
  const text = output?.trim() ?? "";
  if (!text) {
    return { status: "unknown", reason: "Verifier returned no output." };
  }
  const statusMatch = text.match(/^GOAL_STATUS:\s*(pass|fail)\s*$/im);
  const reasonMatch = text.match(/^GOAL_REASON:\s*(.+)$/im);
  if (statusMatch?.[1]?.toLowerCase() === "pass") {
    return { status: "pass", reason: reasonMatch?.[1]?.trim() };
  }
  if (statusMatch?.[1]?.toLowerCase() === "fail") {
    return { status: "fail", reason: reasonMatch?.[1]?.trim() };
  }
  return { status: "unknown", reason: "Verifier did not emit GOAL_STATUS." };
}

async function estimateDelegationRunCostUsd(
  deps: ChatGoalCommandDependencies,
  steps: ChatDelegationStepRecord[],
  seenChildSessions: Set<string>,
): Promise<number> {
  let cost = 0;
  for (const step of steps) {
    if (!step.childSessionId || seenChildSessions.has(step.childSessionId)) {
      continue;
    }
    seenChildSessions.add(step.childSessionId);
    const session = (await deps.getSession(step.childSessionId)) as { costUsdTotal?: unknown } | undefined;
    if (typeof session?.costUsdTotal === "number" && Number.isFinite(session.costUsdTotal)) {
      cost += Math.max(0, session.costUsdTotal);
    }
  }
  return roundCurrency(cost);
}

function formatGoalLoopResult(result: GoalLoopResult, nextStep?: string): string {
  const status =
    result.stopReason === "goal_hit"
      ? "Goal hit"
      : result.stopReason === "budget_cap"
        ? "Budget cap hit"
        : result.stopReason === "blocked"
          ? "Blocked"
          : "Iteration cap hit";
  const lines = [
    `${status}: ${result.objective}`,
    `Iterations: ${result.iterations.length}/${result.maxIterations}`,
    result.pendingDelegation
      ? `Estimated cost so far: $${result.totalCostUsd.toFixed(4)} / $${result.budgetUsd.toFixed(2)}. The timed-out iteration's cost is unknown.`
      : `Estimated cost: $${result.totalCostUsd.toFixed(4)} / $${result.budgetUsd.toFixed(2)}`,
    "",
    "Runs:",
    ...result.iterations.map((iteration) => {
      const reason = iteration.reason ? ` - ${iteration.reason}` : "";
      const run = iteration.runId ? ` (${iteration.runId})` : "";
      return `- ${iteration.iteration}: ${iteration.verdict}${run}${reason}`;
    }),
  ];
  if (result.latestOutput) {
    lines.push("", "Latest verifier output:", result.latestOutput.slice(0, 1200));
  }
  if (nextStep) lines.push("", nextStep);
  return lines.join("\n");
}

function formatGoalMemoryList(goals: LearnedMemoryItemRecord[]): string {
  if (goals.length === 0) {
    return [
      "No session goals recorded.",
      "Usage: /goal Complete [objective] without stopping until [verifiable end state].",
    ].join("\n");
  }
  return [
    "Session goals:",
    ...goals.slice(0, 8).map((item) => {
      const confidence = Math.round(item.confidence * 100);
      return `- Goal: ${parseStoredGoalMemory(item.content).objective} [${item.status}, ${confidence}%, ${item.itemId.slice(0, 8)}]`;
    }),
  ].join("\n");
}

async function readGoalMemory(
  deps: ChatGoalCommandDependencies,
  sessionId: string,
): Promise<LearnedMemoryItemRecord[]> {
  const { items } = await deps.listChatSessionLearnedMemory(sessionId, 200);
  return items.filter((item) => item.itemType === "goal" && item.status !== "superseded" && item.status !== "dropped");
}

async function updateGoalMemory(
  deps: ChatGoalCommandDependencies,
  sessionId: string,
  itemId: string,
  input: Parameters<ChatGoalCommandDependencies["updateChatSessionLearnedMemory"]>[2],
): Promise<void> {
  await deps.updateChatSessionLearnedMemory(sessionId, itemId, input);
}

function stripGoalPrefix(value: string): string {
  return value.replace(/^goal:\s*/i, "").trim();
}

function serializeGoalMemory(objective: string, options: GoalLoopOptions): string {
  return [
    `Goal: ${objective}`,
    `GOAL_OPTIONS: maxIterations=${options.maxIterations}; budgetUsd=${options.budgetUsd}; surface=${options.surfaceMode}`,
  ].join("\n");
}

function parseStoredGoalMemory(content: string): { objective: string; options?: GoalLoopOptions } {
  const lines = content.split(/\r?\n/);
  const objective = stripGoalPrefix(lines[0] ?? content);
  const optionsLine = lines.find((line) => /^GOAL_OPTIONS:/i.test(line));
  if (!optionsLine) {
    return { objective };
  }
  const options = parseGoalOptionsLine(optionsLine);
  return options ? { objective, options } : { objective };
}

function parseGoalOptionsLine(line: string): GoalLoopOptions | undefined {
  const raw = line.replace(/^GOAL_OPTIONS:\s*/i, "");
  const fields = new Map(
    raw
      .split(";")
      .map((part) => part.trim().split("=", 2))
      .filter((part): part is [string, string] => Boolean(part[0]) && Boolean(part[1])),
  );
  const surfaceMode = fields.get("surface");
  return {
    maxIterations: clampInteger(Number(fields.get("maxIterations")), 1, 8, 3),
    budgetUsd: clampNumber(Number(fields.get("budgetUsd")), 0.01, 100, 3),
    surfaceMode: surfaceMode === "chat" || surfaceMode === "cowork" || surfaceMode === "code" ? surfaceMode : "code",
  };
}

async function withGoalLoopTimeout<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const promise = start(controller.signal);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      const error = new GoalLoopIterationTimeout(promise);
      reject(error);
      controller.abort(new Error("Goal iteration timed out."));
    }, GOAL_LOOP_ITERATION_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

function clampInteger(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, value));
}

function roundCurrency(value: number): number {
  return Math.round(value * 10000) / 10000;
}
