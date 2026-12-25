import {
  isDurableRunTerminal,
  NotFoundError,
  type ChatDelegationStepRecord,
  type ChatFanoutInvocationRecord,
  type ChatHelper,
  type ChatHelpersResponse,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import { buildHelperResultMessage, toHelperResultTranscriptEvent } from "./chat-background-helper-message.js";
import type { ChatDurableFanoutService } from "./chat-durable-fanout-service.js";
import { readHelperLabel } from "./chat-fanout-result-projection.js";

const ENDED = new Set<ChatFanoutInvocationRecord["status"]>(["completed", "partial", "failed", "cancelled", "blocked"]);
const STARTING = new Set<ChatFanoutInvocationRecord["status"]>(["reserving", "reserved", "dispatching"]);
const SWEEP_SIZE = 100;
const PAGE_TOOLS = new Set(["browser.navigate", "browser.extract", "http.get"]);

export interface ChatBackgroundHelpersDependencies {
  storage: Pick<
    Storage,
    | "chatFanoutInvocations"
    | "chatDelegationSteps"
    | "chatMessages"
    | "chatSessionMeta"
    | "chatToolRuns"
    | "chatTurnTraces"
    | "durableRuns"
    | "runImmediateTransaction"
    | "sessionMutationAdmissions"
    | "sessions"
    | "transcriptOutbox"
  >;
  fanout: Pick<ChatDurableFanoutService, "cancel" | "settleBackground">;
  cancelRun: (runId: string, actorId: string) => Promise<unknown>;
  publishThreadUpdated: (sessionId: string, workspaceId: string, messageId: string) => Promise<unknown>;
  now?: () => string;
}

export function composeBackgroundHelperRoutes(
  helpers: Pick<ChatBackgroundHelpersService, "stopGroup" | "list" | "stop">,
) {
  return {
    stopChatFanout: async (sessionId: string, invocationId: string) => await helpers.stopGroup(sessionId, invocationId),
    listChatHelpers: async (sessionId: string) => await helpers.list(sessionId),
    stopChatHelper: async (sessionId: string, invocationId: string, index: number) =>
      await helpers.stop(sessionId, invocationId, index),
  };
}

/**
 * Posts what background helpers found, once, after the turn that started them has ended. All state is stored, so a
 * restart picks up where it left off; nothing here starts a helper or widens what one may do.
 */
export class ChatBackgroundHelpersService {
  private sweptUpTo: string | undefined;

  public constructor(private readonly deps: ChatBackgroundHelpersDependencies) {}

  public async sweep(): Promise<void> {
    const failures: unknown[] = [];
    const page = await this.deps.storage.chatFanoutInvocations.listUndeliveredBackground(SWEEP_SIZE, this.sweptUpTo);
    this.sweptUpTo = page.length === SWEEP_SIZE ? page.at(-1)!.invocationId : undefined;
    for (const invocation of page) {
      try {
        await this.settle(invocation.invocationId);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Some background helpers could not be settled.");
  }

  public async settle(invocationId: string): Promise<void> {
    const { storage, fanout } = this.deps;
    const invocation = await storage.chatFanoutInvocations.get(invocationId);
    if (!invocation.background || invocation.background.deliveredAt) return;
    const session = await storage.chatSessionMeta.get(invocation.sessionId);
    const parent = await storage.durableRuns.getRun(invocation.parentRunId);
    const parentEnded = isDurableRunTerminal(parent.status);
    const turnId = String(parent.payload.turnId);
    const archived = session?.lifecycleStatus === "archived";
    // Undo removes the turn, and with it the place its results would go.
    const removed = !session || (parentEnded && !(await storage.chatTurnTraces.getByTurnIds([turnId])).has(turnId));
    const orphaned = parentEnded && (parent.status !== "completed" || STARTING.has(invocation.status));
    // A group still at work that carries a reason was asked to stop, and a helper was missed.
    const stopping = invocation.terminalReason;
    if ((removed || archived || orphaned || stopping) && !ENDED.has(invocation.status)) {
      // Stopping reports back through this method, which then finishes the job below.
      const reason =
        stopping || (removed ? "chat_or_turn_removed" : archived ? "chat_archived" : `parent_${parent.status}`);
      await fanout.cancel(invocationId, reason);
      return;
    }
    const current = await fanout.settleBackground(invocationId);
    if (!ENDED.has(current.status)) return;
    if (removed || parent.status === "cancelled") {
      await storage.chatFanoutInvocations.markBackgroundDelivered(invocationId, this.now());
      return;
    }
    // An archived chat gets the findings when it is restored.
    if (!parentEnded || archived) return;
    const steps = current.delegationRunId ? await storage.chatDelegationSteps.listByRun(current.delegationRunId) : [];
    if (!steps.some((step) => step.durableRunId)) {
      // No helper ever ran, and the starting turn was told so.
      await storage.chatFanoutInvocations.markBackgroundDelivered(invocationId, this.now());
      return;
    }
    await this.post(current, steps, turnId);
  }

  private async post(
    invocation: ChatFanoutInvocationRecord,
    steps: ChatDelegationStepRecord[],
    turnId: string,
  ): Promise<void> {
    const { storage } = this.deps;
    const { sessionId, workspaceId, invocationId } = invocation;
    const at = this.now();
    const message = buildHelperResultMessage(invocation, steps, turnId, at);
    const { sessionKey } = await storage.sessions.getBySessionId(sessionId);
    const posted = await storage.runImmediateTransaction(async () => {
      // The chat can be archived or deleted at any moment; the next sweep then deals with it.
      if ((await storage.chatSessionMeta.getForUpdate(sessionId))?.lifecycleStatus !== "active") return false;
      // Undo takes the same lock, so a turn that is still here stays until the findings are saved.
      if (!(await storage.chatTurnTraces.getByTurnIds([turnId])).has(turnId)) return false;
      // The person's own message goes first; the sweep comes back after its answer.
      if ((await storage.sessionMutationAdmissions.listActive(workspaceId, sessionId)).length > 0) return false;
      if (!(await storage.chatFanoutInvocations.markBackgroundDelivered(invocationId, at))) return false;
      await storage.chatMessages.upsert(message, at);
      await storage.transcriptOutbox.enqueue(toHelperResultTranscriptEvent(message, sessionKey), at);
      return true;
    });
    if (posted) await this.deps.publishThreadUpdated(sessionId, workspaceId, message.messageId);
  }

  /** The helpers of this chat whose results are not posted yet. */
  public async list(sessionId: string): Promise<ChatHelpersResponse> {
    const { storage } = this.deps;
    const invocation = (await storage.chatFanoutInvocations.listBackgroundBySession(sessionId)).find(
      (candidate) => !candidate.background?.deliveredAt,
    );
    if (!invocation) return { group: null };
    const steps = invocation.delegationRunId
      ? await storage.chatDelegationSteps.listByRun(invocation.delegationRunId)
      : [];
    const helpers = await Promise.all(
      invocation.subtasks.map((_, index) =>
        this.readHelper(
          invocation,
          index,
          steps.find((step) => step.index === index),
        ),
      ),
    );
    return { group: { invocationId: invocation.invocationId, helpers } };
  }

  private async readHelper(
    invocation: ChatFanoutInvocationRecord,
    index: number,
    step: ChatDelegationStepRecord | undefined,
  ): Promise<ChatHelper> {
    const base = {
      index,
      label: readHelperLabel(invocation, index),
      startedAt: step?.startedAt ?? invocation.createdAt,
      ...(step?.durableRunId ? { runId: step.durableRunId } : {}),
    };
    if (step?.status === "completed") return { ...base, status: "done" };
    if (step?.status === "failed") return { ...base, status: "failed" };
    if (step?.status === "cancelled" || step?.status === "skipped" || ENDED.has(invocation.status)) {
      return { ...base, status: "stopped" };
    }
    if (!step?.childTurnId) return { ...base, status: "working", pagesRead: 0 };
    const { storage } = this.deps;
    const trace = await storage.chatTurnTraces.get(step.childTurnId);
    if (trace.status === "waiting_for_approval") return { ...base, status: "needs_approval" };
    const tools = await storage.chatToolRuns.listByTurn(step.childTurnId);
    const pagesRead = tools.filter((tool) => PAGE_TOOLS.has(tool.toolName) && tool.status === "executed").length;
    return { ...base, status: "working", pagesRead };
  }

  /** Chat's narrow stop for a whole group, waited for or not; it never retries or rewires child work. */
  public async stopGroup(sessionId: string, invocationId: string): Promise<ChatFanoutInvocationRecord> {
    const invocation = await this.deps.storage.chatFanoutInvocations.get(invocationId);
    if (invocation.sessionId !== sessionId) {
      throw new NotFoundError({ entity: "Chat fan-out invocation", id: invocationId });
    }
    return await this.deps.fanout.cancel(invocationId, "operator_stop");
  }

  /** Stops one helper of a group in this chat; the others go on. */
  public async stop(sessionId: string, invocationId: string, index: number): Promise<ChatHelpersResponse> {
    const { storage } = this.deps;
    const invocation = await storage.chatFanoutInvocations.get(invocationId);
    const steps = invocation.delegationRunId
      ? await storage.chatDelegationSteps.listByRun(invocation.delegationRunId)
      : [];
    const step = steps.find((candidate) => candidate.index === index);
    if (invocation.sessionId !== sessionId || !invocation.background || !step?.durableRunId) {
      throw new NotFoundError({ entity: "Background helper", id: `${invocationId}/${index}` });
    }
    const run = await storage.durableRuns.getRun(step.durableRunId);
    if (!isDurableRunTerminal(run.status)) await this.deps.cancelRun(run.runId, "operator");
    await this.settle(invocationId);
    return await this.list(sessionId);
  }

  private now(): string {
    return this.deps.now?.() ?? new Date().toISOString();
  }
}

export function createChatBackgroundHelpersForGateway(gateway: {
  storage: ChatBackgroundHelpersDependencies["storage"];
  durableFanout: ChatBackgroundHelpersDependencies["fanout"];
  cancelDurableRun: ChatBackgroundHelpersDependencies["cancelRun"];
  publishRealtime: (
    eventType: "chat_thread_updated",
    source: "chat",
    payload: Record<string, unknown>,
    options: { links: { workspaceId: string; sessionId: string } },
  ) => Promise<unknown>;
}): ChatBackgroundHelpersService {
  return new ChatBackgroundHelpersService({
    storage: gateway.storage,
    fanout: gateway.durableFanout,
    cancelRun: (runId, actorId) => gateway.cancelDurableRun(runId, actorId),
    publishThreadUpdated: (sessionId, workspaceId, messageId) =>
      gateway.publishRealtime(
        "chat_thread_updated",
        "chat",
        { type: "chat_helpers_finished", sessionId, messageId },
        { links: { workspaceId, sessionId } },
      ),
  });
}
