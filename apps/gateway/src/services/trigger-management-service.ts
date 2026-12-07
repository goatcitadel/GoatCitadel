import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  GOOGLE_WORKSPACE_CATALOG_ID,
  ConflictError,
  NotFoundError,
  TRIGGER_REVISION_CONFLICT,
  hasCurrentCronCreatorAuthority,
  triggerEventType,
  type CronJobRecord,
  type TriggerCreateInput,
  type TriggerDeliveryRecord,
  type TriggerGmailRebindInput,
  type TriggerRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  GmailTriggerLabelUnavailableError,
  gmailTriggerSettingKey,
  prepareGmailTriggerBinding,
  type GmailPollState,
} from "./gmail-trigger-poller.js";
import { triggerFailureDiagnostic } from "./trigger-failure-diagnostic.js";
import type { CronConfigGenerationOwner } from "./cron-config-generation-owner.js";
import type { GoogleWorkspaceOAuthService } from "./google-workspace-oauth-service.js";
import type { SecretStoreService } from "./secret-store-service.js";
import type { TriggerDeliveryAcceptor } from "./trigger-dispatch-service.js";
import { TRIGGER_SECRET_PREFIX, triggerSecretAccount } from "./trigger-webhook-service.js";

const log = logger.child("trigger-management");

type Dependencies = {
  storage: Pick<
    AsyncStorage,
    "triggers" | "cronJobs" | "integrationConnections" | "systemSettings" | "runImmediateTransaction"
  >;
  cronConfigGenerationOwner: Pick<CronConfigGenerationOwner, "updateSpec" | "isTriggerCreationPending">;
  googleWorkspaceOAuth: Pick<GoogleWorkspaceOAuthService, "resolveGmailTriggerAccess" | "getGmailTriggerReview">;
  secretStore: Pick<SecretStoreService, "setSecret" | "deleteSecret">;
};

type Scope = { workspaceId: string; actorId: string };

export class TriggerManagementError extends Error {
  constructor(
    public readonly status: 404 | 409 | 422,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

export type TriggerManagementService = ReturnType<typeof createTriggerManagementService>;

export function createTriggerManagementService(deps: Dependencies, accept: TriggerDeliveryAcceptor) {
  const { storage, cronConfigGenerationOwner, googleWorkspaceOAuth, secretStore } = deps;
  const { triggers, cronJobs, integrationConnections, systemSettings } = storage;

  async function requireTrigger(scope: Scope, triggerId: string) {
    const trigger = await triggers.get({ workspaceId: scope.workspaceId, triggerId });
    if (!trigger || trigger.createdBy !== scope.actorId) throw new TriggerManagementError(404, "Trigger not found.");
    return trigger;
  }

  async function list(scope: Scope, filters: { triggerSearch?: string; jobSearch?: string } = {}) {
    const limit = 40;
    const [records, jobs, connections, deliveries] = await Promise.all([
      triggers.listByActor(scope, limit + 1, filters.triggerSearch),
      cronJobs.listTriggerCandidates(scope, limit + 1, filters.jobSearch),
      integrationConnections.list("productivity"),
      triggers.listLatestDeliveriesByActor(scope, 60),
    ]);
    const owned = records.slice(0, limit);
    const summaries = await Promise.all(
      owned.map(async (item) => {
        const job = await cronJobs.get(item.jobId);
        const jobName = job?.actionConfig?.agentTurn?.workspaceId === scope.workspaceId ? job.name : undefined;
        const summary = publicTrigger(item, jobName);
        if (item.kind !== "gmail") return summary;
        const gmail = (await systemSettings.get<GmailPollState>(gmailTriggerSettingKey(item.triggerId)))?.value;
        return gmail ? { ...summary, gmail: publicGmail(gmail) } : summary;
      }),
    );
    const gmailConnections = await Promise.all(
      connections
        .filter(
          (connection) =>
            connection.catalogId === GOOGLE_WORKSPACE_CATALOG_ID &&
            connection.enabled &&
            connection.status === "connected" &&
            (!connection.workspaceId || connection.workspaceId === scope.workspaceId),
        )
        .slice(0, 20)
        .map(async ({ connectionId, label, revision }) => {
          try {
            const review = await googleWorkspaceOAuth.getGmailTriggerReview(connectionId, revision);
            return review && { connectionId, label, revision, accountLabel: review.accountLabel };
          } catch (error) {
            log.warn("Could not review a Gmail trigger connection", triggerFailureDiagnostic(error));
            return undefined;
          }
        }),
    );
    return {
      triggers: summaries,
      jobs: jobs
        .slice(0, limit)
        .filter((job) => eligibleTriggerJob(job, scope.workspaceId, scope.actorId))
        .map(({ jobId, name, revision }) => ({ jobId, name, revision })),
      hasMoreTriggers: records.length > limit,
      hasMoreJobs: jobs.length > limit,
      gmailConnections: gmailConnections.filter((connection) => connection !== undefined),
      deliveries: deliveries.map(publicTriggerDelivery),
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
      throw revisionConflict("The reviewed job changed or is no longer available. Refresh and choose it again.");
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
    const record = {
      triggerId,
      workspaceId: scope.workspaceId,
      kind: input.kind,
      enabled: true as const,
      jobId: job.jobId,
      dailyRunCap: input.dailyRunCap,
      maxPerMinute: 30,
      includeFields: input.includeFields,
      secretRef: credential?.ref ?? null,
      createdBy: scope.actorId,
      createdAt,
    };
    try {
      await cronConfigGenerationOwner.updateSpec(
        { ...job, actionConfig: { ...job.actionConfig, agentTurn: { ...config, eventWake } } },
        job.revision,
        { nextRunAt: null },
        { actorId: scope.actorId, source: "authenticated_operator" },
        { record, expectedJobRevision: job.revision, gmail: gmail && { ...gmail, notBefore: createdAt } },
      );
    } catch (error) {
      // The durable forward marker still needs its staged key after a process exit.
      if (credential && !cronConfigGenerationOwner.isTriggerCreationPending(triggerId)) forget(credential.account);
      if (error instanceof ConflictError || error instanceof NotFoundError) {
        throw revisionConflict("The reviewed job changed. Refresh and choose it again.");
      }
      throw error;
    }
    const trigger = publicTrigger({ ...record, revision: 1 }, job.name);
    return {
      trigger: gmail ? { ...trigger, gmail: publicGmail(gmail) } : trigger,
      ...(credential && { signingSecret: credential.secret }),
    };
  }

  async function setEnabled(scope: Scope, triggerId: string, revision: number, enabled: boolean) {
    const trigger = await requireTrigger(scope, triggerId);
    const updated = await triggers.update(trigger, revision, { ...trigger, enabled });
    if (!updated) throw revisionConflict();
    return publicTrigger(updated);
  }

  async function rotate(scope: Scope, triggerId: string, revision: number) {
    const trigger = await requireTrigger(scope, triggerId);
    if (trigger.kind !== "webhook") throw new TriggerManagementError(422, "Only webhooks have signing secrets.");
    if (revision !== trigger.revision) throw revisionConflict();
    const credential = stageCredential(triggerId);
    const updated = await triggers.update(trigger, revision, { ...trigger, secretRef: credential.ref });
    if (!updated) {
      forget(credential.account);
      throw revisionConflict();
    }
    const previousAccount = triggerSecretAccount(trigger);
    if (previousAccount) forget(previousAccount);
    return { trigger: publicTrigger(updated), signingSecret: credential.secret };
  }

  async function test(scope: Scope, triggerId: string, revision: number, requestKey: string) {
    const trigger = await requireTrigger(scope, triggerId);
    const eventId = operatorTestEventId(scope.actorId, requestKey);
    const replay = await triggers.getDelivery(trigger, eventId);
    if (replay) return publicTriggerDelivery(replay);
    if (!trigger.enabled || trigger.kind !== "webhook" || trigger.revision !== revision) {
      throw revisionConflict("The webhook is disabled or changed. Refresh and try again.");
    }
    const result = await accept(trigger, eventId, { test: true, ticket: { id: "sample-01" } }, Date.now());
    if (result.outcome === "not_found") throw revisionConflict();
    return publicTriggerDelivery(result.delivery);
  }

  async function readTestReceipt(scope: Scope, triggerId: string, requestKey: string) {
    const trigger = await requireTrigger(scope, triggerId);
    const receipt = await triggers.getDelivery(trigger, operatorTestEventId(scope.actorId, requestKey));
    if (!receipt) throw new TriggerManagementError(404, "No receipt exists for this test attempt.");
    return publicTriggerDelivery(receipt);
  }

  function stageCredential(triggerId: string) {
    const suffix = triggerId + ":" + randomUUID();
    const account = "trigger:" + suffix;
    const secret = randomBytes(32).toString("base64url");
    secretStore.setSecret(account, secret);
    return { account, secret, ref: TRIGGER_SECRET_PREFIX + suffix };
  }

  function forget(account: string) {
    try {
      secretStore.deleteSecret(account);
    } catch {
      // The retired key is no longer referenced by the trigger.
      log.warn("Could not remove a retired trigger credential from secure storage");
    }
  }

  async function rebindGmail(scope: Scope, triggerId: string, input: TriggerGmailRebindInput) {
    const trigger = await requireTrigger(scope, triggerId);
    if (trigger.kind !== "gmail") throw new TriggerManagementError(422, "Only Gmail triggers can be rebound.");
    if (input.revision !== trigger.revision) throw revisionConflict();
    const key = gmailTriggerSettingKey(triggerId);
    const before = await systemSettings.get<GmailPollState>(key);
    if (!before) throw new TriggerManagementError(422, "The Gmail trigger has no saved label.");
    const gmail = await gmailBinding(scope, {
      connectionId: input.connectionId,
      expectedConnectionRevision: input.expectedConnectionRevision,
      labelId: before.value.labelId,
      includeFullContent: before.value.includeFullContent === true,
    });
    return await storage.runImmediateTransaction(async () => {
      await assertConnectionRevision(input.connectionId, input.expectedConnectionRevision);
      const updated = await triggers.update(trigger, input.revision, trigger);
      if (!updated) throw revisionConflict();
      const binding = {
        ...gmail,
        notBefore: new Date().toISOString(),
        lastDeliveryGapAt: before.value.lastDeliveryGapAt,
      };
      if (!(await systemSettings.compareAndSet(key, before, binding))) {
        throw revisionConflict("The Gmail cursor changed. Refresh and try again.");
      }
      return { ...publicTrigger(updated), gmail: publicGmail(binding) };
    });
  }

  async function assertConnectionRevision(connectionId: string, expected: string) {
    try {
      if ((await integrationConnections.get(connectionId)).revision === expected) return;
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    throw revisionConflict("The reviewed Gmail connection changed. Refresh and choose it again.");
  }

  async function gmailBinding(scope: Scope, gmail: NonNullable<TriggerCreateInput["gmail"]>) {
    await assertConnectionRevision(gmail.connectionId, gmail.expectedConnectionRevision);
    try {
      const binding = await prepareGmailTriggerBinding(
        googleWorkspaceOAuth,
        scope.workspaceId,
        gmail,
        fetch,
        gmail.expectedConnectionRevision,
      );
      await assertConnectionRevision(gmail.connectionId, gmail.expectedConnectionRevision);
      return binding;
    } catch (error) {
      if (error instanceof TriggerManagementError) throw error;
      await assertConnectionRevision(gmail.connectionId, gmail.expectedConnectionRevision);
      if (error instanceof GmailTriggerLabelUnavailableError) {
        throw new TriggerManagementError(
          422,
          "This Gmail label is unavailable on the reviewed account. Choose a connection that has the label.",
        );
      }
      log.warn("Could not prepare Gmail trigger binding", triggerFailureDiagnostic(error));
      throw new TriggerManagementError(
        422,
        "Gmail access is unavailable. Check your saved Gmail connection and permissions.",
      );
    }
  }

  return { list, create, setEnabled, rotate, test, readTestReceipt, rebindGmail };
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

function operatorTestEventId(actorId: string, requestKey: string) {
  // The space reserves this namespace from externally signed event IDs.
  return (
    "operator test " +
    createHash("sha256")
      .update(JSON.stringify([actorId, requestKey]))
      .digest("hex")
  );
}

function revisionConflict(message = "The trigger changed. Refresh and try again.") {
  return new TriggerManagementError(409, message, TRIGGER_REVISION_CONFLICT);
}

function publicGmail({ labelId, includeFullContent, lastDeliveryGapAt }: GmailPollState) {
  return { labelId, includeFullContent: includeFullContent === true, lastDeliveryGapAt };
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
