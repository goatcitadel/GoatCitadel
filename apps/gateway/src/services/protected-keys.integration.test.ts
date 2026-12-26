import { createSqliteAsyncStorage, type AsyncStorage, type Storage } from "@goatcitadel/storage";
import type { ApprovalCreateInput } from "@goatcitadel/contracts";
import { sealValue } from "@goatcitadel/contracts/citadel-vault-node";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  buildCitadelWardApprovalEffectDeps,
  buildCitadelWardApprovalEffectUpsert,
} from "./citadel-ward-approval-effect-service.js";
import { createCitadelWardRequestVault } from "./citadel-ward-approval.js";
import { createCitadelVaultKeys } from "./citadel-vault-keys.js";
import { CitadelsRouteService } from "./citadels-route-service.js";
import {
  EvidenceReceiptSigningKeyUnavailableError,
  KeychainEvidenceReceiptSigningKeyProvider,
} from "./evidence-receipt-signing-key.js";
import { createExternalSideEffectReplayRecords } from "./external-side-effect-replay-record.js";
import { InboxProjectionService } from "./inbox-projection-service.js";
import { invokeIntegrationConnectionAction, type IntegrationActionHost } from "./integration-action-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";
import { createProtectedKeyIssuesService } from "./protected-key-issues-service.js";
import { createFakeKeyStore } from "./protected-key-store.test-support.js";
import { createSavedRequestKeys } from "./saved-request-keys.js";
import { generateSealingKey } from "./sealing-key.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);

const VAULT_ACCOUNT = "citadel:personal:vault_master_key";
const REQUEST_ACCOUNT = "external-side-effect-replay:master_key";
const SIGNING_ACCOUNT = "evidence-receipt:signing-key:v1";

let raw: Storage;
let storage: AsyncStorage;
let store: ReturnType<typeof createFakeKeyStore>;
let audited: MockInstance<Storage["audit"]["append"]>;

beforeEach(() => {
  raw = storages.open();
  storage = createSqliteAsyncStorage(raw);
  store = createFakeKeyStore();
  audited = vi.spyOn(raw.audit, "append").mockResolvedValue(undefined);
});
afterEach(() => storages.cleanup());

describe("Citadel Vault keys", () => {
  const vault = () =>
    new CitadelsRouteService(storage.citadels, undefined, {
      keys: createCitadelVaultKeys(store, storage.citadels),
      audit: storage.audit,
    });
  const save = async (name: string, value: string) =>
    await vault().storeVaultSecret(
      "personal",
      name,
      value,
      (await storage.citadels.getVaultSnapshot("personal")).revision,
    );
  const secretId = async (name: string) =>
    (await vault().listVaultSecrets("personal")).find((item) => item.secretName === name)!.secretId;

  it("stores and reveals a secret with a key kept only in the key store", async () => {
    expect(await save("token", "value-one")).toMatchObject({ ok: true });
    expect(await vault().revealVaultSecret("personal", await secretId("token"))).toEqual({
      ok: true,
      value: "value-one",
    });
    expect([...store.entries.keys()]).toEqual([VAULT_ACCOUNT]);
    const sealed = JSON.stringify(raw.citadels.listVaultSecrets("personal"));
    expect(sealed).not.toContain("value-one");
    expect(sealed).not.toContain(store.entries.get(VAULT_ACCOUNT));
  });

  it("opens a sealed value only in the place it was saved", async () => {
    await save("token", "value-one");
    await save("note", "value-two");
    const { sealedValue } = raw.citadels.getVaultSecret("personal", await secretId("token"))!;
    raw.citadels.storeVaultSecret({ citadelId: "personal", secretName: "note", sealedValue });
    expect(await vault().revealVaultSecret("personal", await secretId("note"))).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(await vault().revealVaultSecret("personal", await secretId("token"))).toMatchObject({ value: "value-one" });
  });

  it("still opens a value saved before sealed values named their key", async () => {
    await save("token", "value-one");
    const key = Buffer.from(store.entries.get(VAULT_ACCOUNT)!, "base64");
    raw.citadels.storeVaultSecret({
      citadelId: "personal",
      secretName: "older",
      sealedValue: sealValue("value-old", key),
    });
    expect(await vault().revealVaultSecret("personal", await secretId("older"))).toMatchObject({ value: "value-old" });
  });

  it("records who opened which secret, never its value, and opens nothing it cannot record", async () => {
    await save("token", "value-one");
    const id = await secretId("token");
    expect(audited).not.toHaveBeenCalled();
    await vault().revealVaultSecret("personal", id);
    expect(audited).toHaveBeenCalledExactlyOnceWith("approvals", {
      event: "citadel_vault.secret.revealed",
      citadelId: "personal",
      secretId: id,
      secretName: "token",
    });

    audited.mockRejectedValueOnce(new Error("disk full"));
    await expect(vault().revealVaultSecret("personal", id)).rejects.toThrow("disk full");
  });

  it("refuses to store or reveal when the key is gone, then starts over once the secrets are deleted", async () => {
    await save("token", "value-one");
    const id = await secretId("token");
    store.entries.clear();
    for (const run of [save("second", "value-two"), vault().revealVaultSecret("personal", id)]) {
      await expect(run).rejects.toMatchObject({ code: "PROTECTED_KEY_UNUSABLE", details: { problem: "missing" } });
    }
    expect(store.entries.size).toBe(0);

    const { revision } = await storage.citadels.getVaultSnapshot("personal");
    await vault().deleteVaultSecret("personal", id, revision);
    expect(await save("second", "value-two")).toMatchObject({ ok: true });
    expect(await vault().revealVaultSecret("personal", await secretId("second"))).toMatchObject({ value: "value-two" });
  });

  it("refuses a replaced key, and works again when the original returns", async () => {
    await save("token", "value-one");
    const id = await secretId("token");
    const original = store.entries.get(VAULT_ACCOUNT)!;
    store.entries.set(VAULT_ACCOUNT, generateSealingKey());
    for (const run of [save("second", "value-two"), vault().revealVaultSecret("personal", id)]) {
      await expect(run).rejects.toMatchObject({ details: { problem: "changed" } });
    }
    store.entries.set(VAULT_ACCOUNT, original);
    expect(await vault().revealVaultSecret("personal", id)).toMatchObject({ value: "value-one" });
  });

  it("refuses when the key store cannot be read, and never replaces the key", async () => {
    await save("token", "value-one");
    store.lookupSecret.mockRejectedValue(new Error("store said value-one"));
    const error = await vault()
      .revealVaultSecret("personal", await secretId("token"))
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ details: { problem: "unreadable" } });
    expect(JSON.stringify(error)).not.toContain("value-one");
    expect(store.createSecret).toHaveBeenCalledTimes(1);
  });
});

describe("run receipt signing key", () => {
  const provider = () => new KeychainEvidenceReceiptSigningKeyProvider(store, storage.systemSettings);
  const issues = () => createProtectedKeyIssuesService({ store, storage });

  it("signs with one key across restarts and simultaneous first receipts", async () => {
    const pairs = await Promise.all([1, 2, 3].map(() => provider().getSigningKeyPair()));
    pairs.push(await provider().getSigningKeyPair());
    expect(new Set(pairs.map((pair) => pair.publicKeySpkiBase64)).size).toBe(1);
    expect([...store.entries.keys()]).toEqual([SIGNING_ACCOUNT]);
    expect(await issues().list()).toEqual({ items: [] });
  });

  it("never becomes a new signer by itself, only when an operator starts over", async () => {
    const first = await provider().getSigningKeyPair();
    store.entries.clear();
    await expect(provider().getSigningKeyPair()).rejects.toMatchObject({ details: { problem: "missing" } });
    expect(store.entries.size).toBe(0);
    expect((await issues().list()).items).toEqual([
      expect.objectContaining({ key: "evidence_signing", problem: "missing", canStartOver: true }),
    ]);

    expect(await issues().startOver("evidence_signing")).toEqual({ items: [] });
    expect(audited).toHaveBeenCalledExactlyOnceWith("approvals", {
      event: "protected_key.start_over",
      key: "evidence_signing",
      problem: "missing",
    });
    const second = await provider().getSigningKeyPair();
    expect(second.publicKeySpkiBase64).not.toBe(first.publicKeySpkiBase64);
    await expect(issues().startOver("evidence_signing")).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("reports a damaged key without offering to start over", async () => {
    await provider().getSigningKeyPair();
    store.entries.set(SIGNING_ACCOUNT, "not a key");
    await expect(provider().getSigningKeyPair()).rejects.toMatchObject({ details: { problem: "damaged" } });
    expect((await issues().list()).items).toEqual([expect.objectContaining({ canStartOver: false })]);
    await expect(issues().startOver("evidence_signing")).rejects.toMatchObject({ details: { problem: "damaged" } });
  });

  it("is unavailable without a key store", async () => {
    store.isAvailable.mockReturnValue(false);
    await expect(provider().getSigningKeyPair()).rejects.toBeInstanceOf(EvidenceReceiptSigningKeyUnavailableError);
    expect(await issues().list()).toEqual({ items: [] });
  });
});

describe("saved request key", () => {
  const WARD = { citadelId: "personal", name: "Ask first", actionPattern: "integration.*" };
  const WEBHOOK = { webhookUrl: "https://flows.example.test/hook" };
  const keys = () => createSavedRequestKeys(store, storage);
  const issues = () => createProtectedKeyIssuesService({ store, storage });

  async function wardedAction() {
    const connection = {
      connectionId: "11111111-1111-1111-1111-111111111111",
      catalogId: "automation.activepieces",
      kind: "automation",
      key: "activepieces",
      label: "Activepieces",
      enabled: true,
      status: "connected",
      config: WEBHOOK,
    };
    const send = vi.fn(async () => new Response(JSON.stringify({ id: "run-1" }), { status: 200 }));
    const host = {
      storage: {
        integrationConnections: { get: async () => connection },
        runImmediateTransaction: storage.runImmediateTransaction.bind(storage),
        workspaces: { find: async () => undefined },
        citadels: storage.citadels,
      },
      fetchWithDiagnosticsTimeout: send,
      readConnectionConfigValue: (config: Record<string, unknown>, key: string) => config[key],
      resolveConnectionSecret: () => undefined,
      publishRealtime: async () => undefined,
      mutationStore: storage.mutationIdempotency,
      sideEffectRunStore: storage.externalSideEffectRuns,
      createApproval: (input: ApprovalCreateInput) => storage.approvals.create(input),
      citadelWardRequests: createCitadelWardRequestVault(keys()),
    } as unknown as IntegrationActionHost;
    const ask = () =>
      invokeIntegrationConnectionAction(host, connection.connectionId, "trigger_webhook", {
        input: { apiToken: "secret-xyz" },
      });
    const executors = buildCitadelWardApprovalEffectDeps({
      storage: storage as never,
      integrationHost: () => host,
      a2a: () => ({}) as never,
      requestVault: () => createCitadelWardRequestVault(keys()),
    });
    const decide = async (approvalId: string, decision: "approve" | "reject") => {
      const approval = await storage.approvals.resolve(approvalId, { decision, resolvedBy: "operator" });
      expect(buildCitadelWardApprovalEffectUpsert(approval, decision)).toBeDefined();
      return decision === "approve"
        ? await executors.executeApprovedCitadelWardAction({ approvalId })
        : await executors.recordCitadelWardApprovalRefused({ approvalId, expired: false });
    };
    return { ask, decide, send, execute: executors.executeApprovedCitadelWardAction };
  }

  it("asks for approval, then runs the approved request exactly once", async () => {
    raw.citadels.addWard({ ...WARD, effect: "require_approval" });
    const { ask, decide, send, execute } = await wardedAction();
    const asked = await ask();
    expect(asked.status).toBe("approval_required");
    expect(send).not.toHaveBeenCalled();
    const approvalId = asked.output!.approvalId as string;
    expect(JSON.stringify(raw.approvals.get(approvalId))).not.toContain("secret-xyz");

    expect(await decide(approvalId, "approve")).toMatchObject({ disposition: "executed" });
    expect(await execute({ approvalId })).toMatchObject({ disposition: "replayed" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("shows a Ward's request in the Inbox of every workspace when it belongs to none", async () => {
    raw.citadels.addWard({ ...WARD, effect: "require_approval" });
    const { ask } = await wardedAction();
    const approvalId = (await ask()).output!.approvalId as string;
    // The approval owner adds its own run ids to every approval's linkage.
    const { linkage } = raw.approvals.get(approvalId);
    expect(linkage?.workspaceId).toBeUndefined();
    for (const workspaceId of ["default", "another-workspace"]) {
      const { items } = await new InboxProjectionService({ storage } as never).getProjection(workspaceId);
      expect(items).toEqual([
        expect.objectContaining({
          id: `approval:${approvalId}`,
          title: "Trigger Flow — Citadel Ward approval",
          summary: "A Citadel Ward asks you to approve this request first.",
          source: expect.objectContaining({ installWide: true }),
        }),
      ]);
    }
  });

  it("runs nothing when the approval is rejected", async () => {
    raw.citadels.addWard({ ...WARD, effect: "require_approval" });
    const { ask, decide, send, execute } = await wardedAction();
    const approvalId = (await ask()).output!.approvalId as string;
    expect(await decide(approvalId, "reject")).toMatchObject({ disposition: "rejected" });
    await expect(execute({ approvalId })).rejects.toMatchObject({ code: "approval_not_approved" });
    expect(send).not.toHaveBeenCalled();
  });

  it("still blocks an approved request when the Ward was tightened to deny", async () => {
    raw.citadels.addWard({ ...WARD, effect: "require_approval" });
    const { ask, decide, send } = await wardedAction();
    const approvalId = (await ask()).output!.approvalId as string;
    raw.citadels.addWard({ ...WARD, name: "Never", effect: "deny" });
    await expect(decide(approvalId, "approve")).rejects.toMatchObject({ code: "ward_denied" });
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a pending Ward approval's key: a missing one blocks new requests instead of being replaced", async () => {
    raw.citadels.addWard({ ...WARD, effect: "require_approval" });
    const { ask, decide, send } = await wardedAction();
    const approvalId = (await ask()).output!.approvalId as string;
    store.entries.clear();

    expect(await ask()).toMatchObject({
      status: "blocked",
      message: expect.stringMatching(/key for saved action requests is missing/u),
    });
    expect(store.entries.size).toBe(0);
    await expect(issues().startOver("saved_requests")).rejects.toThrow(/Reject it there/u);
    expect(audited).not.toHaveBeenCalled();

    await decide(approvalId, "reject");
    expect(await issues().list()).toEqual({ items: [] });
    expect((await ask()).status).toBe("approval_required");
    expect(send).not.toHaveBeenCalled();
  });

  it("gives up only replay records the present key cannot open when an operator starts over", async () => {
    const records = createExternalSideEffectReplayRecords({ keys: keys(), runs: storage.externalSideEffectRuns });
    const seed = (idempotencyKey: string) =>
      raw.externalSideEffectRuns.createOrGet({
        workspaceId: "default",
        boundary: "integration_operator_action",
        routePath: "integration:test",
        actorScope: "operator",
        idempotencyKey,
        payloadHash: "hash",
      });
    const old = seed("old");
    expect(await records.seal({ runId: old.runId, payloadHash: "hash", payload: { a: 1 } })).toBe(true);
    expect([...store.entries.keys()]).toEqual([REQUEST_ACCOUNT]);

    store.entries.set(REQUEST_ACCOUNT, generateSealingKey());
    await expect(records.open(old)).rejects.toMatchObject({ details: { problem: "changed" } });
    const next = seed("next");
    expect(await records.seal({ runId: next.runId, payloadHash: "hash", payload: { a: 2 } })).toBe(false);

    expect(await issues().startOver("saved_requests")).toEqual({ items: [] });
    expect(raw.externalSideEffectRuns.getReplayRecord(old.runId)).toBeUndefined();
    expect(await records.seal({ runId: next.runId, payloadHash: "hash", payload: { a: 2 } })).toBe(true);
    expect(await records.open(next)).toEqual({ payload: { a: 2 } });
  });
});
