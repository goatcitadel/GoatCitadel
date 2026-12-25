import type { ApprovalReplayEvent, ToolGrantRecord } from "@goatcitadel/contracts";

/**
 * Adds the command each remembered shell grant covers. The grant holds only a fingerprint of it, so the words come
 * from the event that registered the request it was made from, with secrets hidden. Hooks can change what the approval
 * shows, but not that event. A grant whose event is gone is listed without them, so it can still be ended.
 */
export async function withRememberedCommands(
  approvalEvents: { listByApprovalId(approvalId: string): Promise<ApprovalReplayEvent[]> },
  grants: readonly ToolGrantRecord[],
): Promise<ToolGrantRecord[]> {
  return await Promise.all(
    grants.map(async (grant) => {
      if (grant.toolPattern !== "shell.exec" || !grant.sourceApprovalId || !grant.argsSha256) return grant;
      const events = await approvalEvents.listByApprovalId(grant.sourceApprovalId).catch(() => []);
      const registration = events.find((event) => event.eventType === "pending_action_registered");
      const rememberedCommand = readRememberedCommand(registration?.payload?.rememberedCommand);
      return rememberedCommand ? { ...grant, rememberedCommand } : grant;
    }),
  );
}

function readRememberedCommand(value: unknown): ToolGrantRecord["rememberedCommand"] {
  if (!value || typeof value !== "object") return undefined;
  const { command, cwd } = value as Record<string, unknown>;
  if (typeof command !== "string" || !command) return undefined;
  return { command, ...(typeof cwd === "string" ? { cwd } : {}) };
}
