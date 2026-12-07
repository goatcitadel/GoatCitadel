// Adapted from OpenClaw src/hooks/gmail.ts at 0b53e1442b4 (MIT, Copyright (c) 2026 OpenClaw Foundation). See THIRD_PARTY_NOTICES.md.
import { createHash } from "node:crypto";
import type { TriggerDeliveryAcceptor } from "./trigger-dispatch-service.js";
import {
  GMAIL_SUMMARY_HEADERS,
  summarizeGmailMessage,
  type GmailMessageSummary,
  type TriggerRecord,
} from "@goatcitadel/contracts";
import { projectGoogleMessage } from "@goatcitadel/policy-engine";
import type { AsyncStorage, SystemSettingRecord } from "@goatcitadel/storage";
import { logger } from "@goatcitadel/gateway-core";
import { z } from "zod";
import { BoundedResponseReadError } from "./bounded-response-reader.js";
import { startBackgroundInterval, trackBackgroundTask, type BackgroundIntervalHandle } from "./background-scheduler.js";
import {
  GMAIL_TRIGGER_API,
  gmailHistoryIdSchema,
  gmailPollStateSchema,
  readGmailHistoryHead,
  readGmailTriggerJson,
  type GmailPollState,
} from "./gmail-trigger-binding.js";
import type { GoogleWorkspaceOAuthService } from "./google-workspace-oauth-service.js";

const log = logger.child("gmail-trigger-poller");
const intervalMs = 60_000;
const batchSize = 20;
const oversizeMessage = Symbol("oversized Gmail message");
const resourceId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);

const historyPageSchema = z.object({
  historyId: gmailHistoryIdSchema,
  history: z
    .array(
      z.object({
        id: gmailHistoryIdSchema,
        messagesAdded: z.array(z.object({ message: z.object({ id: resourceId }) })).optional(),
      }),
    )
    .max(batchSize)
    .optional(),
  nextPageToken: z.string().min(1).max(8192).optional(),
});

type Dependencies = {
  storage: Pick<AsyncStorage, "triggers" | "systemSettings">;
  googleWorkspaceOAuth: Pick<GoogleWorkspaceOAuthService, "resolveGmailTriggerAccess">;
};
type MailCandidate = {
  triggerId: string;
  workspaceId: string;
  deliveryId: string;
  contentTrust: "untrusted_external";
  message: GmailMessageSummary & { bodyText?: string };
};

export function createGmailTriggerPoller(
  { storage, googleWorkspaceOAuth }: Dependencies,
  accept: TriggerDeliveryAcceptor,
  fetchFn: typeof fetch = fetch,
) {
  const { triggers, systemSettings } = storage;
  let after = "";

  return { poll };

  async function poll(shutdown?: AbortSignal): Promise<MailCandidate[]> {
    const candidates: MailCandidate[] = [];
    if (shutdown?.aborted) return candidates;
    const deadline = AbortSignal.timeout(45_000);
    const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline;
    const enabled = await triggers.listEnabledGmailTriggers(after, batchSize);
    if (!enabled.length) {
      after = "";
      return candidates;
    }
    for (const trigger of enabled) {
      if (signal.aborted) break;
      try {
        await pollTrigger(trigger, candidates, signal);
      } catch {
        // Provider responses and OAuth exceptions can contain credentials or private mailbox data.
        if (!shutdown?.aborted)
          log.warn("Gmail trigger poll failed; its cursor was retained", { triggerId: trigger.triggerId });
      }
      after = trigger.triggerId;
    }
    if (!signal.aborted && enabled.length < batchSize) after = "";
    return candidates;
  }

  async function pollTrigger(trigger: TriggerRecord, candidates: MailCandidate[], signal: AbortSignal): Promise<void> {
    const key = gmailTriggerSettingKey(trigger.triggerId);
    const stored = await systemSettings.get(key);
    if (!stored) return;
    const state = gmailPollStateSchema.parse(stored.value);
    const auth = { connectionId: state.connectionId, workspaceId: trigger.workspaceId, signInId: state.signInId };
    const { accessToken } = await googleWorkspaceOAuth.resolveGmailTriggerAccess(auth);
    signal.throwIfAborted();
    if (!state.historyId) {
      await resetHistory(trigger.triggerId, stored, state, accessToken, signal);
      return;
    }

    const url = new URL(GMAIL_TRIGGER_API + "/history");
    url.searchParams.set("startHistoryId", state.historyId);
    url.searchParams.set("labelId", state.labelId);
    url.searchParams.set("historyTypes", "messageAdded");
    url.searchParams.set("maxResults", String(batchSize));
    if (state.pageToken) url.searchParams.set("pageToken", state.pageToken);
    url.searchParams.set("fields", "history(id,messagesAdded(message(id))),historyId,nextPageToken");
    const result = await readGmailTriggerJson(fetchFn, url, accessToken, signal, true);
    if (result === undefined) {
      if (state.pageToken) {
        // Retry from the original watermark before treating a failed page as a lost history range.
        const { pageToken: _stalePage, ...binding } = state;
        await systemSettings.compareAndSet(key, stored, binding);
      } else {
        await resetHistory(trigger.triggerId, stored, state, accessToken, signal);
      }
      return;
    }
    const page = historyPageSchema.parse(result);
    const mailbox = createHash("sha256")
      .update(JSON.stringify([state.connectionId, state.signInId]))
      .digest("hex");
    const notBefore = Date.parse(state.notBefore ?? trigger.createdAt);
    let previousChangeId = state.historyId;
    let remaining = Math.min(trigger.maxPerMinute, batchSize);
    let capped = false;
    changes: for (const change of page.history ?? []) {
      if (BigInt(change.id) <= BigInt(previousChangeId) || BigInt(change.id) > BigInt(page.historyId)) {
        throw new Error("Gmail history page is out of order");
      }
      for (const {
        message: { id },
      } of change.messagesAdded ?? []) {
        signal.throwIfAborted();
        const eventId = ["gmail", mailbox, id].join(":");
        if (await triggers.getDelivery(trigger, eventId)) continue;
        if (remaining === 0) {
          capped = true;
          break changes;
        }
        if ((await triggers.get(trigger))?.revision !== trigger.revision) return;
        let message: MailCandidate["message"] | typeof oversizeMessage | undefined = await classifyMessageRead(
          readMetadata(id, state.labelId, accessToken, signal),
        );
        if (!message) continue;
        if (message !== oversizeMessage) {
          if (!message.receivedAt) throw new Error("Gmail message is missing its arrival time");
          if (Date.parse(message.receivedAt) < notBefore) continue;
          const contentGrant =
            state.includeFullContent === false
              ? undefined
              : await googleWorkspaceOAuth.resolveGmailTriggerAccess({ ...auth, requestContent: true });
          if (contentGrant?.fullContent) {
            const bodyText = await classifyMessageRead(readBody(id, contentGrant.accessToken, signal));
            message = bodyText === oversizeMessage ? oversizeMessage : { ...message, bodyText };
          }
        }
        signal.throwIfAborted();
        const receipt = await accept(
          trigger,
          eventId,
          message === oversizeMessage ? {} : message,
          Date.now(),
          message === oversizeMessage ? "gmail_message_too_large" : undefined,
        );
        if (receipt.outcome === "not_found") return;
        if (receipt.outcome === "inserted") remaining -= 1;
        if (message !== oversizeMessage && receipt.outcome === "inserted" && receipt.delivery.outcome === "accepted") {
          candidates.push({
            triggerId: trigger.triggerId,
            workspaceId: trigger.workspaceId,
            deliveryId: receipt.delivery.deliveryId,
            contentTrust: "untrusted_external",
            message,
          });
        }
      }
      previousChangeId = change.id;
    }
    // Keep the original watermark until all pages commit. If a pass reached
    // its cap mid-page, replay the same page and skip its durable receipts.
    if (capped) return;
    if (page.nextPageToken === state.pageToken && page.nextPageToken) {
      throw new Error("Gmail repeated its history page token");
    }
    if (BigInt(page.historyId) < BigInt(state.historyId)) throw new Error("Gmail history watermark regressed");
    const { pageToken: _completedPage, ...binding } = state;
    if (page.nextPageToken) {
      await systemSettings.compareAndSet(key, stored, { ...binding, pageToken: page.nextPageToken });
    } else if (state.pageToken || BigInt(page.historyId) > BigInt(state.historyId)) {
      await systemSettings.compareAndSet(key, stored, { ...binding, historyId: page.historyId });
    }
  }

  async function readMetadata(id: string, requiredLabel: string, accessToken: string, signal: AbortSignal) {
    const url = new URL(GMAIL_TRIGGER_API + "/messages/" + id);
    url.searchParams.set("format", "metadata");
    url.searchParams.set("fields", "id,threadId,labelIds,internalDate,snippet,payload(headers)");
    for (const header of GMAIL_SUMMARY_HEADERS) url.searchParams.append("metadataHeaders", header);
    const raw = await readGmailTriggerJson(fetchFn, url, accessToken, signal, true);
    if (raw === undefined) return undefined;
    const source = z.object({ id: resourceId, labelIds: z.array(z.string()).optional() }).parse(raw);
    if (source.id !== id) throw new Error("Gmail returned a different message");
    if (!source.labelIds?.includes(requiredLabel)) return undefined;
    return summarizeGmailMessage(raw);
  }

  async function readBody(id: string, accessToken: string, signal: AbortSignal) {
    const url = new URL(GMAIL_TRIGGER_API + "/messages/" + id);
    url.searchParams.set("format", "full");
    const projected = projectGoogleMessage(await readGmailTriggerJson(fetchFn, url, accessToken, signal));
    if (projected.id !== id) throw new Error("Gmail returned a different message");
    return projected.bodyText;
  }

  async function resetHistory(
    triggerId: string,
    stored: SystemSettingRecord,
    state: GmailPollState,
    accessToken: string,
    signal: AbortSignal,
  ) {
    const historyId = await readGmailHistoryHead(fetchFn, accessToken, signal);
    if (state.historyId && BigInt(historyId) <= BigInt(state.historyId)) {
      throw new Error("Gmail recovery watermark did not advance");
    }
    signal.throwIfAborted();
    const { pageToken: _oldPage, ...binding } = state;
    const reset = await systemSettings.compareAndSet(gmailTriggerSettingKey(triggerId), stored, {
      ...binding,
      historyId,
      lastDeliveryGapAt: new Date().toISOString(),
    });
    if (reset) log.warn("Gmail trigger resumed from a new watermark after a delivery gap", { triggerId });
  }
}

async function classifyMessageRead<T>(request: Promise<T>): Promise<T | typeof oversizeMessage> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof BoundedResponseReadError && error.code === "body_limit") return oversizeMessage;
    throw error;
  }
}

export {
  GmailTriggerLabelUnavailableError,
  gmailPollStateSchema,
  prepareGmailTriggerBinding,
  type GmailPollState,
} from "./gmail-trigger-binding.js";

export function gmailTriggerSettingKey(triggerId: string): string {
  return "gmail-trigger:" + triggerId;
}

export function createGmailTriggerScheduler(
  deps: Dependencies,
  accept: TriggerDeliveryAcceptor,
  fetchFn: typeof fetch = fetch,
  enabled: () => Promise<boolean> = async () => true,
) {
  const poller = createGmailTriggerPoller(deps, accept, fetchFn);
  const shutdown = new AbortController();
  const tasks = new Set<Promise<void>>();
  let timer: BackgroundIntervalHandle | undefined;
  return {
    start() {
      if (timer || shutdown.signal.aborted) return;
      timer = startBackgroundInterval({
        label: "Gmail triggers",
        intervalMs,
        bootDelayMs: 10_000,
        isClosing: () => shutdown.signal.aborted,
        registerInflight: (task) => trackBackgroundTask(tasks, task),
        task: async () => {
          if (await enabled()) await poller.poll(shutdown.signal);
        },
        onError: () => log.warn("Gmail trigger scheduler failed"),
      });
    },
    async close() {
      shutdown.abort();
      timer?.stop();
      await Promise.allSettled(tasks);
    },
  };
}
