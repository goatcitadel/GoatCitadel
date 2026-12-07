import { z } from "zod";
import type { AsyncStorage, CronJobSpecInput } from "@goatcitadel/storage";
import type { ConfigGenerationService } from "./config-generation-service.js";
import { gmailPollStateSchema } from "./gmail-trigger-binding.js";
import { gmailTriggerSettingKey } from "./gmail-trigger-poller.js";

export const triggerCreationRecoverySchema = z
  .object({
    record: z.object({
      triggerId: z.string().uuid(),
      workspaceId: z.string().min(1).max(200),
      jobId: z.string().min(1).max(200),
      kind: z.enum(["webhook", "gmail"]),
      enabled: z.literal(true),
      secretRef: z.string().max(200).nullable(),
      maxPerMinute: z.number().int().positive(),
      dailyRunCap: z.number().int().positive(),
      includeFields: z.array(z.string().max(200)).max(20).optional(),
      createdBy: z.string().min(1),
      createdAt: z.iso.datetime(),
    }),
    expectedJobRevision: z.number().int().positive(),
    gmail: gmailPollStateSchema.optional(),
  })
  .refine(({ record, gmail }) =>
    record.kind === "gmail"
      ? Boolean(gmail?.historyId) && record.secretRef === null
      : !gmail && record.secretRef?.startsWith("keychain:goatcitadel:trigger:" + record.triggerId + ":"),
  );

export type TriggerCreationRecovery = z.infer<typeof triggerCreationRecoverySchema>;

export function readPendingTriggerCreation(config: Pick<ConfigGenerationService, "getRuntimeOwnerRecoveryIntent">) {
  return config.getRuntimeOwnerRecoveryIntent()?.triggerCreation;
}

export async function pendingTriggerJobSpec(
  storage: Pick<AsyncStorage, "triggers">,
  specs: readonly CronJobSpecInput[],
  { record }: TriggerCreationRecovery,
) {
  const spec = specs.find(({ jobId }) => jobId === record.jobId);
  const wake = spec?.actionConfig?.agentTurn?.eventWake;
  if (!spec || wake?.hookId !== record.triggerId || wake.workspaceId !== record.workspaceId) {
    throw new Error("Trigger recovery does not match the committed job binding.");
  }
  return (await storage.triggers.get(record)) ? undefined : spec;
}

export async function persistTriggerCreation(
  storage: Pick<AsyncStorage, "triggers" | "systemSettings">,
  { record, gmail }: TriggerCreationRecovery,
) {
  await storage.triggers.create(record);
  if (
    gmail &&
    !(await storage.systemSettings.compareAndSet(gmailTriggerSettingKey(record.triggerId), undefined, gmail))
  ) {
    throw new Error("The Gmail trigger binding already exists.");
  }
}
