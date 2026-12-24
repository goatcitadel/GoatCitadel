import { createGoalCheckMarker, type ToolPolicyEvaluateOptions } from "@goatcitadel/policy-engine";
import { logger } from "@goatcitadel/gateway-core";
import type { ToolAccessEvaluateRequest, ToolAccessEvaluateResponse, ToolInvokeRequest } from "@goatcitadel/contracts";
import { startBackgroundInterval, type BackgroundIntervalHandle } from "./background-scheduler.js";
import { goalStepMessageId } from "./chat-goal-run-messages.js";
import {
  ChatGoalRunService,
  type ChatGoalRunDeps,
  type GoalCheckOutcome,
  type GoalCheckTarget,
} from "./chat-goal-run-service.js";
import type { GatewayRouteCompositionPort } from "./gateway-route-composition-port.js";
import { resolveToolRequestPathsForSessionScope } from "./tool-path-session-scope.js";

const log = logger.child("chat-goal-runs");
const SWEEP_INTERVAL_MS = 2_000;
/** Long enough for a project's tests; shell commands allow at most 15 minutes. */
const CHECK_TIMEOUT_MS = 600_000;

type GoalCheckOptions = Required<Pick<ToolPolicyEvaluateOptions, "goalCheck">>;
export type ChatGoalRunGateway = Pick<
  GatewayRouteCompositionPort,
  "config" | "storage" | "readFeatureFlags" | "toolInvocationCoordinator" | "chatTurnRuntime" | "runSharedHostCronWork"
> & {
  /** Asks policy about the check command with the chat's real paths and profile. Creates no approval. */
  inspectToolAccess(request: ToolAccessEvaluateRequest, options: GoalCheckOptions): Promise<ToolAccessEvaluateResponse>;
};

/** The goal service plus the timer that moves goals on. The Gateway is read on first use, once it is fully built. */
export class ChatGoalRunRuntime {
  private built?: ChatGoalRunService;
  private scheduler?: BackgroundIntervalHandle;

  public constructor(
    private readonly gateway: () => ChatGoalRunGateway,
    private readonly isClosing: () => boolean,
    private readonly registerInflight: (task: Promise<void>) => void,
  ) {}

  public get service(): ChatGoalRunService {
    return (this.built ??= new ChatGoalRunService(createChatGoalRunDeps(this.gateway())));
  }

  public start(): void {
    this.scheduler ??= startBackgroundInterval({
      label: "chat goal scheduler",
      intervalMs: SWEEP_INTERVAL_MS,
      bootDelayMs: 500,
      task: () => this.service.sweep(),
      isClosing: this.isClosing,
      registerInflight: this.registerInflight,
      onError: (error) => log.error("chat goal scheduler tick failed", error),
    });
  }

  /** Stops new work and any running check, and lets the Gateway wait for what is left. */
  public stop(): void {
    this.scheduler?.stop();
    this.scheduler = undefined;
    if (!this.built) return;
    this.built.stop();
    this.registerInflight(this.built.settled());
  }
}

export function createChatGoalRunDeps(gateway: ChatGoalRunGateway): ChatGoalRunDeps {
  const { storage } = gateway;
  const readChat = (sessionId: string) => readGoalChat(gateway, sessionId);
  const inspectCheck = async (target: GoalCheckTarget & { actorId?: string; actorSource?: string }) => {
    const { request, options } = buildCheckCall(target);
    const access = await gateway.inspectToolAccess(request, options);
    if (!access.allowed) return `This command can't run here: ${access.reasonCodes.join(", ")}.`;
    return access.requiresApproval
      ? "This command needs your approval every time, so it can't be a goal's check. Choose a command that only checks."
      : undefined;
  };
  return {
    repo: storage.chatGoalRuns,
    now: () => new Date(),
    readChat,
    inspectCheck,
    readiness: async () => {
      const flags = await gateway.readFeatureFlags();
      const { durable } = gateway.config.assistant;
      return {
        savedTurns: durable.enabled && durable.executionEnabled && flags.durableKernelV1Enabled === true,
        checks: flags.shellCommandsInChatEnabled === true,
        paused: flags.autonomyV1Disabled === true,
      };
    },
    resolveCheckFolder: async ({ sessionId, workspaceId, command }) => {
      const request = await resolveToolRequestPathsForSessionScope(
        { toolName: "shell.exec", sessionId, workspaceId, agentId: "assistant", args: { command, cwd: "." } },
        {
          rootDir: gateway.config.rootDir,
          workspaceDir: gateway.config.assistant.workspaceDir,
          sandbox: gateway.config.toolPolicy?.sandbox,
          storage,
        },
      );
      return String(request.args.cwd);
    },
    runCheck: async (run, signal) => {
      const { checkCommand, checkFolder } = run;
      if (!checkCommand || !checkFolder) return { kind: "blocked", detail: "The goal has no check command." };
      if (!(await readChat(run.sessionId))?.eligible)
        return { kind: "blocked", detail: "This chat can't run a goal's check any more." };
      const target = { ...run, checkCommand, checkFolder };
      const problem = await inspectCheck(target);
      if (problem) return { kind: "blocked", detail: problem };
      let outcome: GoalCheckOutcome = { kind: "later" };
      await gateway.runSharedHostCronWork("chat-goal-check", async () => {
        outcome = await invokeCheck(gateway, target, signal);
      });
      return outcome;
    },
    isChatBusy: async (workspaceId, sessionId) =>
      (await storage.sessionMutationAdmissions.listActive(workspaceId, sessionId)).length > 0,
    readStepCostUsd: (sessionId, turnId) => readStepCostUsd(gateway, sessionId, turnId),
    readStep: async (sessionId, turnId) => {
      const trace = (await storage.chatTurnTraces.getByTurnIds([turnId])).get(turnId);
      if (!trace || trace.sessionId !== sessionId) return undefined;
      const answer = trace.assistantMessageId ? await storage.chatMessages.get(trace.assistantMessageId) : undefined;
      return { status: trace.status, ...(answer ? { answer: answer.content } : {}) };
    },
    sendStep: async (run, turnId, content) => {
      const userMessageId = goalStepMessageId(turnId);
      // No signed-in request stands behind a step, so it carries no Auto-approval: anything that asks still asks.
      await gateway.chatTurnRuntime.agentSendChatMessage(
        run.sessionId,
        {
          content,
          mode: "chat",
          normalizationProfile: "live",
          operatorId: run.actorId,
          authActorId: run.actorId,
          ...(run.actorSource ? { authActorSource: run.actorSource as "token" } : {}),
        },
        { turnIdentity: { turnId, userMessageId, assistantMessageId: `assistant-${userMessageId}` } },
      );
    },
  };
}

/** Channel chats, helpers and chats GoatCitadel made for itself never qualify. A failed lookup refuses. */
async function readGoalChat(gateway: ChatGoalRunGateway, sessionId: string) {
  const { storage } = gateway;
  const meta = await storage.chatSessionMeta.get(sessionId);
  if (!meta) return undefined;
  const [binding, sessions, parents] = await Promise.all([
    storage.chatSessionBindings.get(sessionId),
    storage.sessions.listBySessionIds([sessionId]),
    storage.chatDelegationSteps.listParentsByChildSessionIds([sessionId]),
  ]);
  return {
    workspaceId: meta.workspaceId,
    eligible:
      meta.origin === "operator" &&
      meta.lifecycleStatus === "active" &&
      sessions.get(sessionId)?.kind === "dm" &&
      binding?.transport !== "integration" &&
      !parents.has(sessionId),
  };
}

/** Helpers work in chats of their own, so what they cost is added to what the step's own turn cost. */
async function readStepCostUsd({ storage }: ChatGoalRunGateway, sessionId: string, turnId: string): Promise<number> {
  const { summary } = await storage.modelUsageEvents.list({ sessionId, turnId, limit: 1 });
  const parentRunId = (await storage.chatTurnTraces.getByTurnIds([turnId])).get(turnId)?.durable?.runId;
  const own = summary.costUsd ?? 0;
  if (!parentRunId) return own;
  const runs = await storage.chatDelegationRuns.listRecent({ sessionId, parentRunId });
  const steps = await Promise.all(runs.map(({ runId }) => storage.chatDelegationSteps.listByRun(runId)));
  const helpers = [...new Set(steps.flat().flatMap(({ childSessionId }) => (childSessionId ? [childSessionId] : [])))];
  if (helpers.length === 0) return own;
  const sessions = await storage.sessions.listBySessionIds(helpers);
  return [...sessions.values()].reduce((sum, session) => sum + session.costUsdTotal, own);
}

function buildCheckCall(target: GoalCheckTarget & { actorId?: string; actorSource?: string }): {
  request: ToolInvokeRequest;
  options: GoalCheckOptions;
} {
  const args = { command: target.checkCommand, cwd: target.checkFolder, timeoutMs: CHECK_TIMEOUT_MS };
  return {
    request: {
      toolName: "shell.exec",
      args,
      agentId: "assistant",
      sessionId: target.sessionId,
      workspaceId: target.workspaceId,
      ...(target.actorId
        ? {
            policyContext: {
              operatorId: target.actorId,
              authActorId: target.actorId,
              ...(target.actorSource ? { authActorSource: target.actorSource as "token" } : {}),
            },
          }
        : {}),
    },
    options: { goalCheck: createGoalCheckMarker({ goalId: target.goalId, sessionId: target.sessionId, args }) },
  };
}

async function invokeCheck(
  gateway: ChatGoalRunGateway,
  target: GoalCheckTarget,
  signal: AbortSignal,
): Promise<GoalCheckOutcome> {
  const { request, options } = buildCheckCall(target);
  try {
    const result = await gateway.toolInvocationCoordinator.invokeTool({ ...request, signal }, options);
    if (result.outcome !== "executed")
      return { kind: "blocked", detail: result.policyReason || "This command needs an approval." };
    const { exitCode, stdout, stderr } = result.result ?? {};
    const output = [stdout, stderr].filter((part) => typeof part === "string" && part.trim()).join("\n");
    return { kind: "ran", ...(typeof exitCode === "number" ? { exitCode } : {}), output };
  } catch (error) {
    return { kind: "blocked", detail: error instanceof Error ? error.message : String(error) };
  }
}
