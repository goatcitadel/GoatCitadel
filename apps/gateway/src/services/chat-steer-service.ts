import type { ChatSteerRequest, ChatSteerResponse } from "@goatcitadel/contracts";

export interface ChatSteerQueuedInstruction {
  instruction: string;
  enqueuedAt: string;
}

interface ActiveTurnState {
  turnId: string;
  queue: ChatSteerQueuedInstruction[];
  unavailableReason?: string;
}

export class ChatSteerService {
  private readonly perSession = new Map<string, ActiveTurnState>();

  public registerActiveTurn(input: { sessionId: string; turnId: string; unavailableReason?: string }): void {
    this.perSession.set(input.sessionId, {
      turnId: input.turnId,
      queue: [],
      unavailableReason: input.unavailableReason,
    });
  }

  public unregisterActiveTurn(input: { sessionId: string; turnId: string }): void {
    const current = this.perSession.get(input.sessionId);
    if (current && current.turnId === input.turnId) {
      this.perSession.delete(input.sessionId);
    }
  }

  public enqueue(input: ChatSteerRequest & { sessionId: string }): ChatSteerResponse {
    const state = this.perSession.get(input.sessionId);
    if (!state) {
      return {
        sessionId: input.sessionId,
        turnId: "",
        accepted: false,
        reason: "No active turn to steer.",
      };
    }
    if (!input.expectedTurnId || state.turnId !== input.expectedTurnId) {
      return {
        sessionId: input.sessionId,
        turnId: state.turnId,
        accepted: false,
        reason: "The active reply changed. Review your instruction before sending it again.",
      };
    }
    if (state.unavailableReason) {
      return { sessionId: input.sessionId, turnId: state.turnId, accepted: false, reason: state.unavailableReason };
    }
    state.queue.push({ instruction: input.instruction, enqueuedAt: new Date().toISOString() });
    return {
      sessionId: input.sessionId,
      turnId: state.turnId,
      accepted: true,
    };
  }

  public drainPending(input: { sessionId: string; turnId: string }): ChatSteerQueuedInstruction[] {
    const state = this.perSession.get(input.sessionId);
    if (!state || state.turnId !== input.turnId) {
      return [];
    }
    const drained = state.queue;
    state.queue = [];
    return drained;
  }

  /**
   * Put drained steers that were not recorded back at the front of the turn's queue, ahead
   * of steers sent since the drain. A no-op once the turn is no longer the active one.
   */
  public requeuePending(input: { sessionId: string; turnId: string; items: ChatSteerQueuedInstruction[] }): void {
    const state = this.perSession.get(input.sessionId);
    if (!state || state.turnId !== input.turnId || input.items.length === 0) {
      return;
    }
    this.perSession.set(input.sessionId, { ...state, queue: [...input.items, ...state.queue] });
  }

  /**
   * Refuse new steers for a finishing turn with `reason`; steers already queued can still
   * be drained. A no-op once the turn is no longer the active one.
   */
  public closeActiveTurn(input: { sessionId: string; turnId: string; reason: string }): void {
    const state = this.perSession.get(input.sessionId);
    if (!state || state.turnId !== input.turnId) {
      return;
    }
    this.perSession.set(input.sessionId, { ...state, unavailableReason: input.reason });
  }
}
