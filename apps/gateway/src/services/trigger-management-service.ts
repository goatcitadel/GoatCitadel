import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  GOOGLE_WORKSPACE_CATALOG_ID,
  hasCurrentCronCreatorAuthority,
  triggerEventType,
  type CronJobRecord,
  type TriggerCreateInput,
  type TriggerDeliveryRecord,
  type TriggerRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import { gmailTriggerSettingKey } from "./gmail-trigger-poller.js";
import type { CronConfigGenerationOwner } from "./cron-config-generation-owner.js";
import type { GoogleWorkspaceOAuthService } from "./google-workspace-oauth-service.js";
import type { SecretStoreService } from "./secret-store-service.js";
import type { TriggerDeliveryAcceptor } from "./trigger-dispatch-service.js";
import { TRIGGER_SECRET_PREFIX, triggerSecretAccount } from "./trigger-webhook-service.js";

const log = logger.child("trigger-management");

type Dependencies = {
  storage: Pick<AsyncStorage, "triggers" | "cronJobs" | "integrationConnections" | "systemSettings">;
  cronConfigGenerationOwner: Pick<CronConfigGenerationOwner, "updateSpec">;
  googleWorkspaceOAuth: Pick<GoogleWorkspaceOAuthService, "resolveGmailTriggerAccess">;
  secretStore: Pick<SecretStoreService, "setSecret" | "deleteSecret">;
};

type Scope = { workspaceId: string; actorId: string };

export class TriggerManagementError extends Error {
  constructor(
    public readonly status: 404 | 409 | 422,
    message: string,
  ) {
    super(message);
  }
}

export type TriggerManagementService = ReturnType<typeof createTriggerManagementService>;

export function createTriggerManagementService(deps: Dependencies, accept: TriggerDeliveryAcceptor) {
  const { triggers, cronJobs, integrationConnections, systemSettings } = deps.storage;

  async function requireTrigger(scope: Scope, triggerId: string) {
    const trigger = await triggers.get({ workspaceId: scope.workspaceId, triggerId });
    if (!trigger || trigger.createdBy !== scope.actorId) throw new TriggerManagementError(404, "Trigger not found.");
    return trigger;
  }

  async function list(scope: Scope) {
    const [records, jobs, connections] = await Promise.all([
      triggers.list(scope.workspaceId),
      cronJobs.list(),
      integrationConnections.list(),
    ]);
    const owned = records.filter((item) => item.createdBy === scope.actorId);
    const byId = new Map(jobs.map((job) => [job.jobId, job]));
    const batches = await Promise.all(
      owned.map((item) =>
        triggers.listRecentDeliveries({ workspaceId: scope.workspaceId, triggerId: item.triggerId }, 20),
      ),
    );
    const summaries = await Promise.all(
      owned.map(async (item) => {
        const summary = publicTrigger(item, byId.get(item.jobId)?.name);
        if (item.kind !== "gmail") return summary;
        const gmail = (
          await systemSettings.get<NonNullable<TriggerCreateInput["gmail"]>>(gmailTriggerSettingKey(item.triggerId))
        )?.value;
        return gmail
          ? { ...summary, gmail: { labelId: gmail.labelId, includeFullContent: gmail.includeFullContent !== false } }
          : summary;
      }),
    );
    return {
      triggers: summaries,
      jobs: jobs
        .filter((job) => eligibleTriggerJob(job, scope.workspaceId, scope.actorId))
        .map(({ jobId, name, revision }) => ({ jobId, name, revision })),
      gmailConnections: connections
        .filter(
          (connection) =>
            connection.catalogId === GOOGLE_WORKSPACE_CATALOG_ID &&
            connection.enabled &&
            connection.status === "connected" &&
            (!connection.workspaceId || connection.workspaceId === scope.workspaceId),
        )
        .map(({ connectionId, label }) => ({ connectionId, label })),
      deliveries: batches
        .flat()
        .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt))
        .slice(0, 60)
        .map(publicTriggerDelivery),
    };
  }

  async function create(scope: Scope, input: TriggerCreateInput) {
    const job = await cronJobs.get(input.jobId);
    const config = job?.actionConfig?.agentTurn;
    if (
      !job ||
      !config?.sessionId ||
      !eligibleTriggerJob(job, scope.workspaceId, scope.actorId) ||
      job.revision !== input.expectedJobRevision
    ) {
      throw new TriggerManagementError(
        409,
        "The reviewed job changed or is no longer available. Refresh and choose it again.",
      );
    }
    const triggerId = randomUUID();
    if (input.kind === "gmail" && !input.gmail)
      throw new TriggerManagementError(422, "Choose a Gmail connection and label.");
    const gmail = input.kind === "gmail" && input.gmail ? await gmailBinding(scope, input.gmail) : undefined;
    const credential = input.kind === "webhook" ? stageCredential(triggerId) : undefined;
    const createdAt = new Date().toISOString();
    const eventWake = {
      version: 1 as const,
      eventType: triggerEventType(input.kind),
      hookId: triggerId,
      workspaceId: scope.workspaceId,
      sourceSessionId: config.sessionId,
      notBefore: createdAt,
      timezone: "UTC",
    };
    let record: TriggerRecord | undefined;
    try {
      await deps.cronConfigGenerationOwner.updateSpec(
        { ...job, actionConfig: { ...job.actionConfig, agentTurn: { ...config, eventWake } } },
        job.revision,
        { nextRunAt: null },
        { actorId: scope.actorId, source: "authenticated_operator" },
        async () => {
          record = await triggers.create({
            triggerId,
            workspaceId: scope.workspaceId,
            kind: input.kind,
            enabled: true,
            jobId: job.jobId,
            dailyRunCap: input.dailyRunCap,
            maxPerMinute: 30,
            includeFields: input.includeFields,
            secretRef: credential?.ref ?? null,
            createdBy: scope.actorId,
            createdAt,
          });
          if (gmail && !(await systemSettings.compareAndSet(gmailTriggerSettingKey(triggerId), undefined, gmail)))
            throw new TriggerManagementError(409, "Could not save the Gmail binding. Try again.");
        },
      );
    } catch (error) {
      // Remove a staged key only after the canonical record confirms it was never published.
      if (credential && !(await triggers.get({ workspaceId: scope.workspaceId, triggerId })))
        forget(credential.account);
      throw error;
    }
    if (!record) throw new Error("Trigger creation did not settle");
    return { trigger: publicTrigger(record, job.name), ...(credential && { signingSecret: credential.secret }) };
  }

  async function setEnabled(scope: Scope, triggerId: string, revision: number, enabled: boolean) {
    const trigger = await requireTrigger(scope, triggerId);
    const updated = await triggers.update(trigger, revision, { ...trigger, enabled });
    if (!updated) throw new TriggerManagementError(409, "The trigger changed. Refresh and try again.");
    return publicTrigger(updated);
  }

  async function rotate(scope: Scope, triggerId: string, revision: number) {
    const trigger = await requireTrigger(scope, triggerId);
    if (trigger.kind !== "webhook") throw new TriggerManagementError(422, "Only webhooks have signing secrets.");
    if (revision !== trigger.revision)
      throw new TriggerManagementError(409, "The trigger changed. Refresh and try again.");
    const credential = stageCredential(triggerId);
    const updated = await triggers.update(trigger, revision, { ...trigger, secretRef: credential.ref });
    if (!updated) {
      forget(credential.account);
      throw new TriggerManagementError(409, "The trigger changed. Refresh and try again.");
    }
    const previousAccount = triggerSecretAccount(trigger);
    if (previousAccount) forget(previousAccount);
    return { trigger: publicTrigger(updated), signingSecret: credential.secret };
  }

  async function test(scope: Scope, triggerId: string, revision: number, requestKey: string) {
    const trigger = await requireTrigger(scope, triggerId);
    if (!trigger.enabled || trigger.kind !== "webhook" || trigger.revision !== revision)
      throw new TriggerManagementError(409, "The webhook is disabled or changed. Refresh and try again.");
    const testId = createHash("sha256")
      .update(JSON.stringify([scope.actorId, requestKey]))
      .digest("hex");
    // The space reserves this namespace from externally signed event IDs.
    const result = await accept(
      trigger,
      "operator test " + testId,
      { test: true, ticket: { id: "sample-01" } },
      Date.now(),
    );
    if (result.outcome === "not_found")
      throw new TriggerManagementError(409, "The trigger changed. Refresh and try again.");
    return publicTriggerDelivery(result.delivery);
  }

  function stageCredential(triggerId: string) {
    const suffix = triggerId + ":" + randomUUID();
    const account = "trigger:" + suffix;
    const secret = randomBytes(32).toString("base64url");
    deps.secretStore.setSecret(account, secret);
    return { account, secret, ref: TRIGGER_SECRET_PREFIX + suffix };
  }

  function forget(account: string) {
    try {
      deps.secretStore.deleteSecret(account);
    } catch {
      // The retired key is no longer referenced by the trigger.
      log.warn("Could not remove a retired trigger credential from secure storage");
    }
  }

  async function gmailBinding(scope: Scope, gmail: NonNullable<TriggerCreateInput["gmail"]>) {
    try {
      const grant = await deps.googleWorkspaceOAuth.resolveGmailTriggerAccess({
        workspaceId: scope.workspaceId,
        connectionId: gmail.connectionId,
        requestContent: gmail.includeFullContent,
      });
      if (gmail.includeFullContent && !grant.fullContent) throw new Error("Gmail content grant unavailable");
      return { ...gmail, signInId: grant.signInId };
    } catch {
      throw new TriggerManagementError(
        422,
        "Gmail access is unavailable. Check your saved Gmail connection and permissions.",
      );
    }
  }

  return { list, create, setEnabled, rotate, test };
}

export function eligibleTriggerJob(job: CronJobRecord, workspaceId: string, actorId: string): boolean {
  const config = job.actionConfig?.agentTurn;
  return Boolean(
    job.action === "agent_turn" &&
    job.enabled &&
    job.creatorAuthority?.actorId === actorId &&
    hasCurrentCronCreatorAuthority(job) &&
    config?.workspaceId === workspaceId &&
    config.sessionId &&
    !config.eventWake &&
    !config.oneShot &&
    !config.commitment &&
    !config.inertInboxFallback &&
    !config.createdBy?.createdByJobId &&
    (config.createdBy?.depth ?? 0) === 0 &&
    (!job.endAt || Date.parse(job.endAt) > Date.now()),
  );
}

function publicTrigger(item: TriggerRecord, jobName?: string) {
  const { triggerId, jobId, kind, enabled, revision, dailyRunCap } = item;
  return { triggerId, jobId, jobName, kind, enabled, revision, dailyRunCap };
}

export function publicTriggerDelivery(item: TriggerDeliveryRecord) {
  const { deliveryId, triggerId, receivedAt, reason } = item;
  const outcome = reason === "duplicate_event" ? ("duplicate" as const) : item.outcome;
  return {
    deliveryId,
    triggerId,
    receivedAt,
    outcome,
    reason,
    ...(item.eventId.startsWith("operator test ") && { test: true }),
  };
}
