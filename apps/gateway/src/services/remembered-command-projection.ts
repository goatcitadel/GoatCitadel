import type { ApprovalRequest, ToolGrantRecord } from "@goatcitadel/contracts";

/**
 * Adds the command each remembered shell grant covers. The grant holds only a fingerprint of it, so the words come
 * from the approval it was made from, whose preview already has secrets hidden. A grant whose approval is gone is
 * listed without them, so it can still be ended.
 */
export async function withRememberedCommands(
  approvals: { get(approvalId: string): Promise<ApprovalRequest> },
  grants: readonly ToolGrantRecord[],
): Promise<ToolGrantRecord[]> {
  return await Promise.all(
    grants.map(async (grant) => {
      if (grant.toolPattern !== "shell.exec" || !grant.sourceApprovalId || !grant.argsSha256) return grant;
      const approval = await approvals.get(grant.sourceApprovalId).catch(() => undefined);
      const { command, workingPath } = approval?.preview ?? {};
      if (approval?.kind !== "shell.exec" || typeof command !== "string" || !command) return grant;
      return {
        ...grant,
        rememberedCommand: { command, ...(typeof workingPath === "string" ? { cwd: workingPath } : {}) },
      };
    }),
  );
}
