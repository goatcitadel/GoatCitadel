import type {
  ChatSteerRequest,
  ChatSteerResponse,
  ChatGoalRequest,
  ChatGoalStatusResponse,
} from "@goatcitadel/contracts";
import type { ChatSteerService } from "./chat-steer-service.js";

export interface ChatSessionMetaSlice {
  ensure(sessionId: string): Promise<{
    revision: number;
    pinnedGoal?: string;
    goalTurnBudget?: number;
    goalTurnsUsed: number;
    goalSetAt?: string;
  }>;
  patch(
    sessionId: string,
    patch: {
      pinnedGoal?: string | null;
      goalTurnBudget?: number | null;
      goalSetAt?: string | null;
    },
  ): Promise<{
    revision: number;
    pinnedGoal?: string;
    goalTurnBudget?: number;
    goalTurnsUsed: number;
    goalSetAt?: string;
  }>;
  patchWithRevision(
    sessionId: string,
    patch: {
      pinnedGoal?: string | null;
      goalTurnBudget?: number | null;
      goalSetAt?: string | null;
    },
    expectedRevision: number,
  ): Promise<{
    revision: number;
    pinnedGoal?: string;
    goalTurnBudget?: number;
    goalTurnsUsed: number;
    goalSetAt?: string;
  }>;
}

export async function handleChatSteerRequest(input: {
  sessionId: string;
  body: ChatSteerRequest;
  steerService: ChatSteerService;
}): Promise<ChatSteerResponse> {
  const instruction = input.body.instruction?.trim();
  if (!instruction) {
    return {
      sessionId: input.sessionId,
      turnId: "",
      accepted: false,
      reason: "instruction is required.",
    };
  }
  return input.steerService.enqueue({
    sessionId: input.sessionId,
    expectedTurnId: input.body.expectedTurnId,
    instruction,
  });
}

export async function handleChatGoalSetRequest(input: {
  sessionId: string;
  body: ChatGoalRequest;
  chatSessionMeta: ChatSessionMetaSlice;
  now?: () => string;
}): Promise<ChatGoalStatusResponse> {
  const goal = input.body.goal?.trim();
  if (!goal) {
    throw new Error("goal is required.");
  }
  const setAt = (input.now ?? (() => new Date().toISOString()))();
  const current = await input.chatSessionMeta.ensure(input.sessionId);
  const patched = await input.chatSessionMeta.patchWithRevision(
    input.sessionId,
    {
      pinnedGoal: goal,
      goalTurnBudget: input.body.turnBudget ?? null,
      goalSetAt: setAt,
    },
    input.body.expectedRevision ?? current.revision,
  );
  return {
    sessionId: input.sessionId,
    revision: patched.revision,
    goal: patched.pinnedGoal ?? null,
    turnBudget: patched.goalTurnBudget ?? null,
    turnsUsed: patched.goalTurnsUsed,
    setAt: patched.goalSetAt ?? null,
  };
}

export async function handleChatGoalClearRequest(input: {
  sessionId: string;
  chatSessionMeta: ChatSessionMetaSlice;
  expectedRevision?: number;
}): Promise<ChatGoalStatusResponse> {
  const current = await input.chatSessionMeta.ensure(input.sessionId);
  const cleared = await input.chatSessionMeta.patchWithRevision(
    input.sessionId,
    {
      pinnedGoal: null,
      goalTurnBudget: null,
      goalSetAt: null,
    },
    input.expectedRevision ?? current.revision,
  );
  return {
    sessionId: input.sessionId,
    revision: cleared.revision,
    goal: cleared.pinnedGoal ?? null,
    turnBudget: cleared.goalTurnBudget ?? null,
    turnsUsed: cleared.goalTurnsUsed,
    setAt: cleared.goalSetAt ?? null,
  };
}

export async function handleChatGoalStatusRequest(input: {
  sessionId: string;
  chatSessionMeta: ChatSessionMetaSlice;
}): Promise<ChatGoalStatusResponse> {
  const current = await input.chatSessionMeta.ensure(input.sessionId);
  return {
    sessionId: input.sessionId,
    revision: current.revision,
    goal: current.pinnedGoal ?? null,
    turnBudget: current.goalTurnBudget ?? null,
    turnsUsed: current.goalTurnsUsed,
    setAt: current.goalSetAt ?? null,
  };
}
