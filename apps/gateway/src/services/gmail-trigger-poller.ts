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
import type { AsyncStorage, TriggerScope } from "@goatcitadel/storage";
import { logger } from "@goatcitadel/gateway-core";
import { z } from "zod";
import { startBackgroundInterval, trackBackgroundTask, type BackgroundIntervalHandle } from "./background-scheduler.js";
import { readBoundedResponseJson } from "./bounded-response-reader.js";
import type { GoogleWorkspaceOAuthService } from "./google-workspace-oauth-service.js";

const log = logger.child("gmail-trigger-poller");
const base = "https://gmail.googleapis.com/gmail/v1/users/me";
const intervalMs = 60_000;
const batchSize = 20;
const historyId = z.string().regex(/^[1-9]\d{0,31}$/u);
const labelId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const resourceId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);

const bindingSchema = z.object({
  connectionId: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u),
  labelId,
  includeFullContent: z.boolean().optional(),
});
const stateSchema = bindingSchema.extend({
  signInId: z.string().min(1).max(256),
  historyId: historyId.optional(),
  pageToken: z.string().min(1).max(8192).optional(),
});
const historyPageSchema = z.object({
  historyId,
  history: z
    .array(
      z.object({
        id: historyId,
        messagesAdded: z.array(z.object({ message: z.object({ id: resourceId }) })).optional(),
      }),
    )
    .max(batchSize)
    .optional(),
  nextPageToken: z.string().min(1).max(8192).optional(),
});

type GmailBinding = z.input<typeof bindingSchema>;
type PollState = z.output<typeof stateSchema>;
type Dependencies = {
  storage: Pick<AsyncStorage, "triggers" | "systemSettings" | "runImmediateTransaction">;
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

  return { bind, poll };

  async function bind(scope: TriggerScope, input: GmailBinding): Promise<void> {
    const binding = bindingSchema.parse(input);
    const trigger = await triggers.get(scope);
    if (trigger?.kind !== "gmail") throw new Error("Gmail trigger not found in this workspace");
    const { signInId } = await googleWorkspaceOAuth.resolveGmailTriggerAccess({ ...scope, ...binding });
    const key = gmailTriggerSettingKey(trigger.triggerId);
    await storage.runImmediateTransaction(async () => {
      const stored = await systemSettings.get<PollState>(key);
      if (
        stored?.value.connectionId === binding.connectionId &&
        stored.value.labelId === binding.labelId &&
        stored.value.includeFullContent === binding.includeFullContent &&
        stored.value.signInId === signInId
      )
        return;
      // Lock the trigger and invalidate reads authorized under the old mailbox or label.
      const updated = await triggers.update(scope, trigger.revision, trigger);
      if (!updated || !(await systemSettings.compareAndSet(key, stored, { ...binding, signInId }))) {
        throw new Error("Gmail trigger changed while binding its mailbox");
      }
    });
  }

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
    const state = stateSchema.parse(stored.value);
    const auth = { connectionId: state.connectionId, workspaceId: trigger.workspaceId, signInId: state.signInId };
    const { accessToken } = await googleWorkspaceOAuth.resolveGmailTriggerAccess(auth);
    signal.throwIfAborted();
    if (!state.historyId) {
      const profile = await getJson(new URL(base + "/profile?fields=historyId"), accessToken, signal);
      const initialized = z.object({ historyId }).parse(profile).historyId;
      await systemSettings.compareAndSet(key, stored, { ...state, historyId: initialized });
      return;
    }

    const url = new URL(base + "/history");
    url.searchParams.set("startHistoryId", state.historyId);
    url.searchParams.set("labelId", state.labelId);
    url.searchParams.set("historyTypes", "messageAdded");
    url.searchParams.set("maxResults", String(batchSize));
    if (state.pageToken) url.searchParams.set("pageToken", state.pageToken);
    url.searchParams.set("fields", "history(id,messagesAdded(message(id))),historyId,nextPageToken");
    const result = await getJson(url, accessToken, signal);
    const page = historyPageSchema.parse(result);
    const mailbox = createHash("sha256")
      .update(JSON.stringify([state.connectionId, state.signInId]))
      .digest("hex");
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
        const metadata = await readMetadata(id, state.labelId, accessToken, signal);
        if (!metadata) continue;
        const contentGrant =
          state.includeFullContent === false
            ? undefined
            : await googleWorkspaceOAuth.resolveGmailTriggerAccess({ ...auth, requestContent: true });
        const message = contentGrant?.fullContent
          ? { ...metadata, bodyText: await readBody(id, contentGrant.accessToken, signal) }
          : metadata;
        signal.throwIfAborted();
        const receipt = await accept(trigger, eventId, message, Date.now());
        if (receipt.outcome === "not_found") return;
        if (receipt.outcome === "inserted") remaining -= 1;
        if (receipt.outcome === "inserted" && receipt.delivery.outcome === "accepted") {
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
    const url = new URL(base + "/messages/" + id);
    url.searchParams.set("format", "metadata");
    url.searchParams.set("fields", "id,threadId,labelIds,internalDate,snippet,payload(headers)");
    for (const header of GMAIL_SUMMARY_HEADERS) url.searchParams.append("metadataHeaders", header);
    const raw = await getJson(url, accessToken, signal, true);
    if (raw === undefined) return undefined;
    const source = z.object({ id: resourceId, labelIds: z.array(z.string()).optional() }).parse(raw);
    if (source.id !== id) throw new Error("Gmail returned a different message");
    if (!source.labelIds?.includes(requiredLabel)) return undefined;
    return summarizeGmailMessage(raw);
  }

  async function readBody(id: string, accessToken: string, signal: AbortSignal) {
    const url = new URL(base + "/messages/" + id);
    url.searchParams.set("format", "full");
    const projected = projectGoogleMessage(await getJson(url, accessToken, signal));
    if (projected.id !== id) throw new Error("Gmail returned a different message");
    return projected.bodyText;
  }

  async function getJson(url: URL, accessToken: string, signal: AbortSignal, allowMissing = false): Promise<unknown> {
    const response = await fetchFn(url, {
      headers: { authorization: "Bearer " + accessToken },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (allowMissing && response.status === 404) return undefined;
      throw new Error("Gmail polling request failed");
    }
    return await readBoundedResponseJson(response, { maxBytes: 512 * 1024, timeoutMs: 8_000, label: "Gmail poll" });
  }
}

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
