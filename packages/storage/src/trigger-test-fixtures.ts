import type { TriggerRecord } from "@goatcitadel/contracts";
import type { RecordTriggerDeliveryInput } from "./trigger-repo.js";

export const trigger: Omit<TriggerRecord, "revision"> = {
  triggerId: "trigger-a",
  workspaceId: "workspace-a",
  kind: "webhook",
  enabled: true,
  secretRef: "keychain:goatcitadel:trigger:trigger-a",
  jobId: "job-a",
  maxPerMinute: 5,
  dailyRunCap: 20,
  includeFields: [],
  createdBy: "operator",
  createdAt: "2026-12-06T19:00:00.000Z",
};

export const delivery: RecordTriggerDeliveryInput = {
  triggerId: trigger.triggerId,
  workspaceId: trigger.workspaceId,
  deliveryId: "delivery-a",
  eventId: "event-17",
  receivedAt: trigger.createdAt,
  outcome: "rejected",
  reason: "policy",
  evidenceArtifactId: "artifact-a",
};
