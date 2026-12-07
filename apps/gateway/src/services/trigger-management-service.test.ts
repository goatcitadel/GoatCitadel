import { describe, expect, it } from "vitest";
import { buildCronCreatorAuthority, type CronJobRecord } from "@goatcitadel/contracts";
import { eligibleTriggerJob, publicTriggerDelivery } from "./trigger-management-service.js";

describe("trigger management", () => {
  it("offers only reviewed recurring jobs owned by the authenticated actor in this workspace", () => {
    const job = {
      jobId: "reviewed",
      name: "Intake",
      revision: 7,
      enabled: true,
      action: "agent_turn",
      schedule: "0 9 * * *",
      actionConfig: {
        agentTurn: {
          sessionId: "session",
          workspaceId: "workspace",
          prompt: "Review intake",
          createdBy: { operatorId: "owner", permissionProfileId: "restricted" },
        },
      },
    } satisfies CronJobRecord;
    const reviewed = {
      ...job,
      creatorAuthority: buildCronCreatorAuthority(job, { actorId: "owner", source: "authenticated_operator" }),
    };
    expect(eligibleTriggerJob(reviewed, "workspace", "owner")).toBe(true);
    expect(eligibleTriggerJob(reviewed, "other", "owner")).toBe(false);
    expect(eligibleTriggerJob(reviewed, "workspace", "other")).toBe(false);
    expect(eligibleTriggerJob(job, "workspace", "owner")).toBe(false);
  });

  it("projects a receipt without exposing sender-supplied keys or evidence IDs", () => {
    expect(
      publicTriggerDelivery({
        deliveryId: "delivery",
        triggerId: "trigger",
        eventId: "unsafe-sender-key",
        receivedAt: "2026-12-06T00:00:00.000Z",
        outcome: "accepted",
        reason: "dispatch_pending",
        evidenceArtifactId: "private",
      }),
    ).toEqual({
      deliveryId: "delivery",
      triggerId: "trigger",
      receivedAt: "2026-12-06T00:00:00.000Z",
      outcome: "accepted",
      reason: "dispatch_pending",
    });
  });
});
