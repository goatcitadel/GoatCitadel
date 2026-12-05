import { useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { ApprovalStatus, ChangePlanRecord, ChangePlanStatus } from "@goatcitadel/contracts";
import { fetchChangePlan, fetchSettings, patchSettings } from "@goatcitadel/mission-control-shared/api/client";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { presentChangeStatusLabel } from "./settings-vocabulary";

const TERMINAL = new Set<ChangePlanStatus>([
  "completed",
  "applied",
  "failed",
  "cancelled",
  "manual_required",
  "rolled_back",
  "rollback_failed",
]);
const SETTLE_ATTEMPTS = 5;
const SETTLE_DELAY_MS = 1_000;

export type AllowlistStepMessage = { tone: "info" | "error"; text: string };

/**
 * The governed "Add <host> to the outbound allowlist" step a Settings control offers before saving an address the
 * Gateway would refuse. It sends the ordinary `network_allowlist` settings change, opens its approval in place, and
 * reports the plan's canonical outcome; it never assumes an approval applied. `next` names what to do afterwards.
 */
export function useOutboundAllowlistStep({
  settings,
  next,
  onAllowlistApplied,
}: {
  settings: UseQueryResult<RuntimeSettingsResponse>;
  next: string;
  /**
   * Called only once the allowlist change has applied, with the revision the step read before saving it. The control
   * may carry a draft that started from that revision onto the newer one; any other revision change is not this step's.
   */
  onAllowlistApplied?: (previousRevision: number) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<AllowlistStepMessage>();
  const [approval, setApproval] = useState<{ approvalId: string; planId: string; host: string; revision: number }>();

  async function add(host: string): Promise<void> {
    setBusy(true);
    setMessage(undefined);
    try {
      const latest = await fetchSettings();
      const response = await patchSettings({
        expectedRevision: latest.revision,
        networkAllowlist: [...latest.networkAllowlist, host],
      });
      const receipt = response.changePlanReceipt;
      const status = receipt?.status;
      const action = receipt?.requiredAction;
      const saved = !status || status === "completed" || status === "applied";
      if (saved) onAllowlistApplied?.(latest.revision);
      setApproval(
        receipt && status === "awaiting_approval" && action?.kind === "approval" && action.approvalId
          ? { approvalId: action.approvalId, planId: receipt.planId, host, revision: latest.revision }
          : undefined,
      );
      setMessage({
        tone: "info",
        text: saved
          ? `${host} is now in the outbound allowlist.`
          : status === "awaiting_approval"
            ? `Adding ${host} needs your approval. Once approved, it is added and you can ${next}.`
            : `The allowlist change is ${presentChangeStatusLabel(status).toLowerCase()}. Finish it, then ${next}.`,
      });
      await settings.refetch();
    } catch (error) {
      setMessage({ tone: "error", text: `Could not change the allowlist. ${describeApiError(error).summary}` });
    } finally {
      setBusy(false);
    }
  }

  async function settle(decision: ApprovalStatus | undefined): Promise<void> {
    const pending = approval;
    if (!pending) return;
    setApproval(undefined);
    if (decision === "rejected") {
      setMessage({ tone: "info", text: `Denied. ${pending.host} was not added to the outbound allowlist.` });
      return;
    }
    // Approving applies the plan through Gateway reconciliation; read the plan until it settles or the wait ends.
    let plan: ChangePlanRecord | undefined;
    let readError: unknown;
    for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
      try {
        plan = await fetchChangePlan(pending.planId, { workspaceId: "default" });
        readError = undefined;
      } catch (error) {
        readError = error;
      }
      if (plan && TERMINAL.has(plan.status)) break;
      await new Promise((resolve) => setTimeout(resolve, SETTLE_DELAY_MS));
    }
    await settings.refetch();
    if (plan?.status === "completed" || plan?.status === "applied") {
      onAllowlistApplied?.(pending.revision);
      setMessage({ tone: "info", text: `${pending.host} is now in the outbound allowlist. Next, ${next}.` });
    } else if (!plan && readError !== undefined) {
      // No read succeeded, so the outcome is unknown; never report it as unfinished.
      setMessage({
        tone: "error",
        text: `Could not check whether ${pending.host} was added to the outbound allowlist. ${describeApiError(readError).summary} Check Inbox before trying again.`,
      });
    } else if (plan && TERMINAL.has(plan.status)) {
      setMessage({
        tone: "error",
        text: `The allowlist change ${presentChangeStatusLabel(plan.status).toLowerCase()}. ${pending.host} was not added.${plan.result?.summary ? ` ${plan.result.summary}` : ""}`,
      });
    } else {
      setMessage({
        tone: "info",
        text: `The allowlist change has not finished yet${plan ? ` (${presentChangeStatusLabel(plan.status).toLowerCase()})` : ""}. Check Inbox or try again shortly.`,
      });
    }
  }

  return { busy, message, approval, add, settle };
}
