import { describe, expect, it, vi } from "vitest";
import type { NotificationEventRecord, NotificationTarget } from "@goatcitadel/contracts";
import {
  createGatewayRouteCompositionPort,
  type GatewayRouteCompositionPort,
} from "./gateway-route-composition-port.js";
import {
  buildCitadelWardRequestVaultForGateway,
  buildIntegrationActionHostForGateway,
  deliverNotificationToWebhook,
} from "./gateway-route-composition-integrations.js";
import { composeMemoryKnowledgeRouteDependencies } from "./gateway-route-composition-memory.js";
import { EvidenceReceiptSigningKeyUnavailableError } from "./evidence-receipt-signing-key.js";
import { createFakeKeyStore } from "./protected-key-store.test-support.js";

/**
 * Every route-side reader of the OS key store, composed through the port exactly as GatewayService
 * builds it. Each reader must reach the gateway's store and touch only its own entries.
 */
describe("OS key store readers through the real route port", () => {
  it("delivers notification webhooks from notification keychain entries only", async () => {
    const { port, store } = realRoutePort();

    await expect(deliverNotificationToWebhook(port, webhookTarget(), notificationEvent(), "notify:1")).resolves.toEqual(
      {
        status: "failed",
        lastError: "Webhook destination secret is unavailable.",
      },
    );
    expect(store.getSecret).toHaveBeenCalledWith("notification-webhook:ops");
  });

  it("never reads a keychain entry a notification target does not own", async () => {
    const { port, store } = realRoutePort();
    const target = webhookTarget({ credentialSecretRef: "keychain:goatcitadel:provider:anthropic" });

    await expect(deliverNotificationToWebhook(port, target, notificationEvent(), "notify:2")).rejects.toThrow(
      /notification keychain entry/i,
    );
    expect(store.getSecret).not.toHaveBeenCalled();
  });

  it("seals integration replays and Ward requests under their one shared entry", async () => {
    const { port, store, externalSideEffectRuns } = realRoutePort();
    const host = buildIntegrationActionHostForGateway(port);
    await expect(host.replayRecords!.seal({ runId: "run-1", payloadHash: "hash-1", payload: { a: 1 } })).resolves.toBe(
      true,
    );
    expect(externalSideEffectRuns.attachReplayRecord).toHaveBeenCalledTimes(1);
    await expect(
      buildCitadelWardRequestVaultForGateway(port).seal("citadel_ward.integration_action", {
        wardAction: "integration.action",
        citadelId: "citadel-1",
        workspaceId: "workspace-1",
        request: { connectionId: "connection-1" },
      }),
    ).resolves.toMatchObject({ sealedRequest: { v: 1 } });
    expectOnlyEntry(store, "external-side-effect-replay:master_key");
  });

  it("signs receipts and compliance exports with the signing entry", async () => {
    const { port, store } = realRoutePort();
    const deps = composeMemoryKnowledgeRouteDependencies(port);
    const receipt = await deps.evidenceReceipts!.signingKeys.getSigningKeyPair();
    const bundle = await deps.compliance!.signingKeys.getSigningKeyPair();
    expect(bundle.publicKeySpkiBase64).toBe(receipt.publicKeySpkiBase64);
    expectOnlyEntry(store, "evidence-receipt:signing-key:v1");
  });

  it("refuses to sign where there is no key store", async () => {
    const { port, store } = realRoutePort();
    store.isAvailable.mockReturnValue(false);
    const deps = composeMemoryKnowledgeRouteDependencies(port);
    await expect(deps.evidenceReceipts!.signingKeys.getSigningKeyPair()).rejects.toBeInstanceOf(
      EvidenceReceiptSigningKeyUnavailableError,
    );
    expect(store.createSecret).not.toHaveBeenCalled();
  });
});

function realRoutePort(): {
  port: GatewayRouteCompositionPort;
  store: ReturnType<typeof createFakeKeyStore>;
  externalSideEffectRuns: { hasReplayRecords: ReturnType<typeof vi.fn>; attachReplayRecord: ReturnType<typeof vi.fn> };
} {
  const store = createFakeKeyStore();
  const externalSideEffectRuns = {
    hasReplayRecords: vi.fn(() => false),
    attachReplayRecord: vi.fn(() => true),
    getReplayRecord: vi.fn(() => undefined),
  };
  const settings = new Map<string, unknown>();
  const systemSettings = {
    get: async (key: string) => (settings.has(key) ? { key, value: settings.get(key), updatedAt: "t" } : undefined),
    compareAndSet: async (key: string, _expected: unknown, value: unknown) => {
      settings.set(key, value);
      return { key, value, updatedAt: "t" };
    },
  };
  const approvals = { hasUnsettledSealedRequest: vi.fn(async () => false) };
  const host = { secretStore: store, storage: { externalSideEffectRuns, approvals, systemSettings } };
  const fallback = new Map<PropertyKey, unknown>();
  const gateway = new Proxy(host, {
    get: (target, key) => {
      if (key in target) return Reflect.get(target, key);
      if (!fallback.has(key)) fallback.set(key, vi.fn());
      return fallback.get(key);
    },
  });
  return {
    port: createGatewayRouteCompositionPort(gateway as never, gateway as never),
    store,
    externalSideEffectRuns,
  };
}

function expectOnlyEntry(store: ReturnType<typeof createFakeKeyStore>, account: string): void {
  expect([...store.entries.keys()]).toEqual([account]);
  expect(new Set(store.lookupSecret.mock.calls.map(([asked]) => asked))).toEqual(new Set([account]));
  expect(store.getSecret).not.toHaveBeenCalled();
  expect(store.deleteSecret).not.toHaveBeenCalled();
}

function webhookTarget(overrides: Partial<NotificationTarget> = {}): NotificationTarget {
  return {
    targetId: "target-1",
    workspaceId: "workspace-1",
    revision: 1,
    label: "Ops webhook",
    kind: "https_webhook",
    webhookUrlSecretRef: "keychain:goatcitadel:notification-webhook:ops",
    lifecycleState: "active",
    createdAt: "2026-10-29T00:00:00.000Z",
    updatedAt: "2026-10-29T00:00:00.000Z",
    ...overrides,
  } as NotificationTarget;
}

function notificationEvent(): NotificationEventRecord {
  return {
    eventId: "event-1",
    workspaceId: "workspace-1",
    eventType: "turn.failed",
    title: "Failure",
    message: "A turn failed.",
    createdAt: "2026-10-29T00:00:00.000Z",
  } as NotificationEventRecord;
}
