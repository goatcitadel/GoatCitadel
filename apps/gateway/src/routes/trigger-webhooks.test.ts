import rateLimit from "@fastify/rate-limit";
import { createSqliteAsyncStorage, Storage } from "@goatcitadel/storage";
import Fastify, { type InjectOptions } from "fastify";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authPlugin } from "../plugins/auth.js";
import { idempotencyHeaderPlugin } from "../plugins/idempotency.js";
import { createTriggerWebhookService } from "../services/trigger-webhook-service.js";
import { installRouteAccessTracking } from "./route-access.js";
import { triggerWebhookRoutes } from "./trigger-webhooks.js";

const NOW = 1_800_000_000_000;
const SECRET = "fixture-signing-key";
const TRIGGER = "trigger-a";
const scope = { triggerId: TRIGGER, workspaceId: "fixture-workspace" };
const route = (triggerId = TRIGGER) => `/api/v1/triggers/${triggerId}/fire`;
const body = '{ "payload": "π", "workspaceId": "not-authority", "jobId": "not-authority" }';
const MAX_BYTES = 256 * 1024;

function signature(triggerId: string, eventId: string, timestamp: string, raw: string | Buffer) {
  return `v1=${createHmac("sha256", SECRET)
    .update(`v1:${timestamp}:${JSON.stringify([triggerId, eventId])}\n`)
    .update(raw)
    .digest("hex")}`;
}

describe("F9 signed trigger fire route", () => {
  let dir: string;
  let now: number;
  let enabled: boolean;
  let current: Awaited<ReturnType<typeof start>>;
  let secretRead: ReturnType<typeof vi.fn<(account: string) => Promise<string | undefined>>>;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "gc-trigger-http-"));
    now = NOW;
    enabled = true;
    secretRead = vi.fn(async (account: string) => {
      return account === "trigger:trigger-a" || account === "trigger:trigger-b" ? SECRET : undefined;
    });
    current = await start();
    await seed(TRIGGER, 20);
  });

  afterEach(async () => {
    try {
      await current?.app.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function start() {
    const storage = createSqliteAsyncStorage(
      new Storage({
        dbPath: path.join(dir, "trigger.db"),
        transcriptsDir: dir,
        auditDir: dir,
      }),
    );
    const app = Fastify();
    app.addHook("onClose", async () => storage.close());
    installRouteAccessTracking(app);
    app.decorate("gatewayConfig", {
      assistant: {
        auth: {
          mode: "token",
          token: { value: "fixture-operator-token", queryParam: "gateway_secret" },
        },
      },
    } as never);
    app.decorate("gatewayAuth", { getOnboardingStartupState: () => ({ completed: true }) } as never);
    await app.register(rateLimit, { global: false });
    await app.register(authPlugin);
    await app.register(idempotencyHeaderPlugin, {});
    await app.register(triggerWebhookRoutes, {
      service: createTriggerWebhookService(
        { storage, secretStore: { getSecretAsync: secretRead } },
        (trigger, eventId, _payload, seenAt) =>
          storage.triggers.recordDelivery(
            {
              workspaceId: trigger.workspaceId,
              triggerId: trigger.triggerId,
              eventId,
              deliveryId: randomUUID(),
              receivedAt: new Date(seenAt).toISOString(),
              outcome: "accepted",
            },
            trigger.revision,
          ),
      ),
      now: () => now,
      enabled: async () => enabled,
    });
    app.get("/api/v1/triggers/:triggerId", async () => ({ reached: true }));
    return { app, storage };
  }

  it("refuses a valid signed delivery without reading its secret while inbound triggers are disabled", async () => {
    enabled = false;
    expect((await fire()).statusCode).toBe(404);
    expect(secretRead).not.toHaveBeenCalled();
    expect(await current.storage.triggers.listRecentDeliveries(scope, 10)).toEqual([]);
    enabled = true;
    expect((await fire()).statusCode).toBe(202);
  });

  async function seed(triggerId: string, maxPerMinute: number) {
    await current.storage.triggers.create({
      ...scope,
      triggerId,
      kind: "webhook",
      enabled: true,
      secretRef: `keychain:goatcitadel:trigger:${triggerId}`,
      jobId: "reviewed-job",
      maxPerMinute,
      dailyRunCap: 50,
      createdBy: "operator",
      createdAt: new Date(NOW).toISOString(),
    });
  }

  function fire(
    options: {
      eventId?: string;
      signedEventId?: string;
      triggerId?: string;
      signedTriggerId?: string;
      time?: string;
      raw?: string | Buffer;
      payload?: InjectOptions["payload"];
      headers?: Record<string, string | undefined>;
      query?: string;
      ip?: string;
    } = {},
  ) {
    const eventId = options.eventId ?? "event-1";
    const triggerId = options.triggerId ?? TRIGGER;
    const timestamp = options.time ?? String(now);
    const raw = options.raw ?? body;
    const headers = {
      "content-type": "application/json",
      "x-goatcitadel-event-id": eventId,
      "x-goatcitadel-timestamp": timestamp,
      "x-goatcitadel-signature": signature(
        options.signedTriggerId ?? triggerId,
        options.signedEventId ?? eventId,
        timestamp,
        raw,
      ),
      ...options.headers,
    };
    return current.app.inject({
      method: "POST",
      url: route(triggerId) + (options.query ?? ""),
      remoteAddress: options.ip ?? "192.0.2.10",
      payload: options.payload ?? raw,
      headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)),
    });
  }

  it("commits one receipt across parallel deliveries and Gateway reopen, with no operator credentials", async () => {
    const responses = await Promise.all([fire(), fire()]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 202]);
    const first = responses.find((response) => response.statusCode === 202)!.json();
    expect(first).toEqual({ outcome: "accepted", deliveryId: expect.any(String) });
    expect(responses.find((response) => response.statusCode === 200)!.json()).toEqual({
      ...first,
      outcome: "duplicate",
    });
    expect(await current.storage.triggers.listRecentDeliveries(scope, 10)).toStrictEqual([
      {
        deliveryId: first.deliveryId,
        triggerId: TRIGGER,
        eventId: "event-1",
        outcome: "accepted",
        receivedAt: new Date(NOW).toISOString(),
      },
    ]);
    expect((await current.app.inject({ url: `/api/v1/triggers/${TRIGGER}` })).statusCode).toBe(401);

    await current.app.close();
    current = await start();
    expect((await fire()).json()).toEqual({ ...first, outcome: "duplicate" });
  });

  it.each([-300_001, -300_000, 0, 300_000, 300_001])(
    "applies the five-minute timestamp window (%i ms)",
    async (offset) => {
      const result = await fire({ time: String(NOW + offset) });
      expect(result.statusCode).toBe(Math.abs(offset) > 300_000 ? 401 : 202);
    },
  );

  it("rejects malformed credentials, changed bytes, and relabeled events or targets without reserving an event ID", async () => {
    await seed("trigger-b", 20);
    for (const options of [
      { time: "invalid" },
      { headers: { "x-goatcitadel-signature": "v1=invalid" } },
      { headers: { "x-goatcitadel-signature": undefined } },
      { headers: { "x-goatcitadel-event-id": undefined } },
      { signedEventId: "another-event" },
      { triggerId: "trigger-b", signedTriggerId: TRIGGER },
      { payload: body.replace("π", "x") },
    ]) {
      const result = await fire(options);
      expect(result.statusCode).toBe(
        options.headers && Object.hasOwn(options.headers, "x-goatcitadel-event-id") ? 400 : 401,
      );
    }
    expect(await current.storage.triggers.listRecentDeliveries(scope, 10)).toEqual([]);
    expect((await fire()).statusCode).toBe(202);
  });

  it("rejects query credentials before reading the keychain", async () => {
    for (const query of ["?token=where-it-should-not-be", "?%67ateway_secret=where-it-should-not-be"]) {
      const result = await fire({ query });
      expect(result.statusCode).toBe(400);
      expect(result.body).not.toContain("where-it-should-not-be");
    }
    expect(secretRead).not.toHaveBeenCalled();
  });

  it("limits declared and streamed body bytes before authentication or JSON parsing", async () => {
    const oversized = Buffer.alloc(MAX_BYTES + 1, 0x78);
    expect((await fire({ raw: oversized })).statusCode).toBe(413);
    expect(
      (await fire({ payload: Readable.from([oversized.subarray(0, 10), oversized.subarray(10)]) })).statusCode,
    ).toBe(413);
    expect(secretRead).not.toHaveBeenCalled();
    const exact = JSON.stringify("x".repeat(MAX_BYTES - 2));
    expect((await fire({ raw: exact })).statusCode).toBe(202);
  });

  it("validates JSON after the signature and leaves invalid input retryable", async () => {
    expect((await fire({ raw: "{" })).statusCode).toBe(400);
    expect((await fire({ raw: "{", headers: { "x-goatcitadel-signature": "invalid" } })).statusCode).toBe(401);
    expect((await fire()).statusCode).toBe(202);
  });

  it("throttles repeated signature failures before new keychain reads and recovers after Retry-After", async () => {
    const options = { headers: { "x-goatcitadel-signature": `v1=${"0".repeat(64)}` } };
    for (let i = 0; i < 8; i += 1) expect((await fire(options)).statusCode).toBe(401);
    const blocked = await fire();
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBe("60");
    expect(secretRead).toHaveBeenCalledTimes(8);
    expect((await fire({ ip: "192.0.2.11" })).statusCode).toBe(202);
    now += 60_000;
    expect((await fire({ eventId: "event-2" })).statusCode).toBe(202);
  });

  it("shares one accepted limit per trigger across source IPs", async () => {
    await seed("trigger-b", 1);
    expect((await fire({ triggerId: "trigger-b" })).statusCode).toBe(202);
    const blocked = await fire({ triggerId: "trigger-b", eventId: "event-2", ip: "192.0.2.11" });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect((await fire()).statusCode).toBe(202);
    expect(await current.storage.triggers.listRecentDeliveries({ ...scope, triggerId: "trigger-b" }, 10)).toHaveLength(
      1,
    );
  });

  it("keeps keychain failure details private and leaves the delivery key retryable", async () => {
    secretRead.mockRejectedValueOnce(new Error("fixture-sensitive-keychain-diagnostic"));
    const unavailable = await fire();
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.body).not.toContain("fixture-sensitive-keychain-diagnostic");
    expect((await fire()).statusCode).toBe(202);
  });

  it("refuses a trigger disabled while its key was being read", async () => {
    secretRead.mockImplementationOnce(async () => {
      const trigger = await current.storage.triggers.get(scope);
      expect(trigger).toBeDefined();
      await current.storage.triggers.update(scope, trigger!.revision, { ...trigger!, enabled: false });
      return SECRET;
    });
    expect((await fire()).statusCode).toBe(401);
    expect((await fire()).statusCode).toBe(401);
    expect(await current.storage.triggers.listRecentDeliveries(scope, 10)).toEqual([]);
  });

  it("cannot read another trigger's key or look up a Gmail trigger as a webhook", async () => {
    const record = await current.storage.triggers.get(scope);
    await current.storage.triggers.update(scope, record!.revision, {
      ...record!,
      secretRef: "keychain:goatcitadel:trigger:trigger-b",
    });
    await current.storage.triggers.create({
      ...record!,
      triggerId: "gmail",
      kind: "gmail",
      secretRef: null,
    });
    expect((await fire()).statusCode).toBe(401);
    expect((await fire({ triggerId: "gmail" })).statusCode).toBe(401);
    expect((await fire({ triggerId: "unknown" })).statusCode).toBe(401);
    expect(secretRead).not.toHaveBeenCalled();
  });
});
