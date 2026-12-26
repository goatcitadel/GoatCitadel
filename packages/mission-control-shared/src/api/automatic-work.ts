import type { AutonomyControlStatus, AutonomyRevertPreview, AutonomyRevertSummary } from "@goatcitadel/contracts";
import { request } from "./client-core.js";
import { withFreshReads } from "./fresh-reads.js";
import { isApiRequestError } from "./http-internal.js";

const AUTONOMY = "/api/v1/admin/autonomy";

/**
 * Pauses or resumes the work GoatCitadel does by itself. The Gateway refuses an outdated settings version, and saving
 * any other setting makes one outdated, so a refused switch is sent once more with the version it has now.
 */
export async function setAutomaticWorkPaused(paused: boolean): Promise<AutonomyControlStatus> {
  try {
    return await sendSwitch(paused);
  } catch (error) {
    if (!isApiRequestError(error) || error.status !== 409) throw error;
    return await sendSwitch(paused);
  }
}

async function sendSwitch(paused: boolean): Promise<AutonomyControlStatus> {
  const { revision } = await withFreshReads(() => request<AutonomyControlStatus>(`${AUTONOMY}/status?recentLimit=1`));
  return request<AutonomyControlStatus>(`${AUTONOMY}/kill-switch`, {
    method: "POST",
    body: JSON.stringify({ disabled: paused, expectedRevision: revision }),
  });
}

/** What an undo since that moment would undo now. Reads only. */
export async function previewAutomaticChanges(since: string): Promise<AutonomyRevertPreview> {
  return request<AutonomyRevertPreview>(`${AUTONOMY}/revert-preview?since=${encodeURIComponent(since)}`);
}

/** Undoes exactly the changes that were shown. The Gateway refuses (409) when there are others by now. */
export async function undoAutomaticChanges({ since, changes }: AutonomyRevertPreview): Promise<AutonomyRevertSummary> {
  return request<AutonomyRevertSummary>(`${AUTONOMY}/revert`, {
    method: "POST",
    body: JSON.stringify({ since, expectedAuditIds: changes.map((change) => change.auditId) }),
  });
}
