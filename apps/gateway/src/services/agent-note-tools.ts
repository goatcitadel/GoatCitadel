import { agentMemoryAccess, agentNoteAccess, ConflictError } from "@goatcitadel/contracts";
import type { AgentNoteRecord, MemoryToolWriteBinding, ToolInvokeRequest } from "@goatcitadel/contracts";
import { prepareMemoryToolWrite } from "@goatcitadel/policy-engine";
import type { AsyncStorage } from "@goatcitadel/storage";
import { MemoryWriteGateService } from "./memory-write-gate-service.js";

export interface AgentNoteDependencies {
  readonly agentNotes?: Pick<
    AsyncStorage["agentNotes"],
    "prepareWrite" | "write" | "search" | "hasUsedNotes" | "holdsOthersNotes"
  >;
  readonly writeGate?: MemoryWriteGateService;
  isMemoryRecallEnabled?: () => boolean;
  resolveLearnedMemoryPolicy(sessionId: string): Promise<{ allowWrite: boolean }>;
}

type PrepareTarget = Omit<Parameters<NonNullable<AgentNoteDependencies["agentNotes"]>["prepareWrite"]>[0], "agentId">;

/** The memory tools of an agent that keeps its own notes, and the rule that keeps those notes out of shared memory. */
export class AgentNoteTools {
  private readonly writeGate: MemoryWriteGateService;

  public constructor(private readonly deps: AgentNoteDependencies) {
    this.writeGate = deps.writeGate ?? new MemoryWriteGateService();
  }

  /** Fixes the owner before anyone is asked to approve. */
  public async prepareWrite(agentId: string, target: PrepareTarget): Promise<MemoryToolWriteBinding> {
    await this.assertOnlyOwnNotes(target.sessionId, agentId);
    return this.store().prepareWrite({ ...target, agentId });
  }

  /** Saves to the notes of the agent that answers this turn. The owner was fixed before anyone approved it. */
  public async write(request: ToolInvokeRequest): Promise<AgentNoteRecord> {
    const binding = request.memoryWriteBinding;
    const agentId = noteOwner(request, "write");
    if (
      !agentId ||
      binding?.agentNote?.agentId !== agentId ||
      this.deps.isMemoryRecallEnabled?.() === false ||
      !(await this.deps.resolveLearnedMemoryPolicy(request.sessionId)).allowWrite
    )
      throw new ConflictError({ message: "This agent can't save to its own notes here." });
    await this.assertOnlyOwnNotes(request.sessionId, agentId);
    const { namespace, title, content } = prepareMemoryToolWrite(request);
    return this.store().write({ binding, namespace, title, content, upsert: request.toolName === "memory.upsert" });
  }

  public async read(
    request: ToolInvokeRequest,
    agentId: string,
    query: string | undefined,
    limit: number,
  ): Promise<Record<string, unknown>> {
    if (this.deps.isMemoryRecallEnabled?.() === false) {
      return { items: [], unavailable: true, reason: "Memory is turned off." };
    }
    const { namespace } = request.args;
    const notes = await this.store().search({
      agentId,
      sessionId: request.sessionId,
      ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }),
      ...(query?.trim() ? { query: query.slice(0, 8000) } : {}),
      ...(typeof namespace === "string" ? { namespace } : {}),
      limit,
    });
    return {
      namespace: namespace ?? "all",
      query: query ?? "",
      searched: "own_notes",
      items: notes
        .filter(
          ({ title, content }) =>
            this.writeGate.evaluate({ authority: "trusted_lifecycle", content: `${title}\n${content}` }).decision !==
            "blocked",
        )
        .map(({ noteId, sourceHash, namespace: savedIn, title, content, trustLevel, updatedAt }) => ({
          sourceType: "agent_note",
          sourceRef: noteId,
          itemId: noteId,
          sourceHash,
          namespace: savedIn,
          title,
          snippet: content,
          updatedAt,
          attribution: { sourceType: "memory", sourceRef: noteId, title, trustLevel },
        })),
    };
  }

  /** Shared memory is for every agent, so nothing from a chat where an agent used its own notes may go there. */
  public async assertSharedSaveAllowed(sessionId: string): Promise<void> {
    if (await this.deps.agentNotes?.hasUsedNotes(sessionId))
      throw new ConflictError({
        message: "An agent used its own notes in this chat, so it can't save to shared memory. Use a new chat.",
      });
  }

  private async assertOnlyOwnNotes(sessionId: string, agentId: string): Promise<void> {
    if (await this.store().holdsOthersNotes(sessionId, agentId))
      throw new ConflictError({
        message:
          "This chat holds notes from another agent or project, so this agent can't save from it. Use a new chat.",
      });
  }

  private store(): NonNullable<AgentNoteDependencies["agentNotes"]> {
    if (!this.deps.agentNotes) throw new ConflictError({ message: "Agents' own notes are unavailable." });
    return this.deps.agentNotes;
  }
}

/** The agent whose own notes this call uses, or undefined when it uses shared memory. Policy decides if it may run. */
export function noteOwner({ policyContext }: ToolInvokeRequest, use: "read" | "write"): string | undefined {
  const agentId = policyContext?.memoryOwnerAgentId;
  return !agentMemoryAccess(policyContext?.agentCeiling)[use] &&
    agentNoteAccess(policyContext?.agentCeiling, agentId)[use]
    ? agentId
    : undefined;
}
