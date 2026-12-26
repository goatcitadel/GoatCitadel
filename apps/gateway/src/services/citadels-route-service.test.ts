import { describe, it, expect, vi } from "vitest";
import type { CitadelVaultSecretRecord } from "@goatcitadel/contracts";
import { generateVaultKey } from "@goatcitadel/contracts/citadel-vault-node";
import { CitadelsRouteService, type CitadelsRoutePort } from "./citadels-route-service.js";
import { fixedSealingKeys } from "./sealing-key.js";

const audit = { append: vi.fn(async () => undefined) };

function repoStub(overrides: Partial<CitadelsRoutePort>): CitadelsRoutePort {
  return overrides as CitadelsRoutePort;
}

describe("CitadelsRouteService.interpretSessionMessage", () => {
  it("builds a prompt, strictly parses model output, and merges only valid fields", async () => {
    const session = { sessionId: "s1", answers: {}, status: "collecting" as const, createdAt: "t", updatedAt: "t" };
    const merged: Array<Record<string, unknown>> = [];
    const repo = repoStub({
      getMasonSession: vi.fn(() => session),
      updateMasonSessionAnswers: vi.fn((_id, patch) => {
        merged.push(patch as Record<string, unknown>);
        return { ...session, answers: patch };
      }),
    });
    const interpret = vi.fn(async (prompt: string) => {
      // The prompt carries the user's message.
      expect(prompt).toMatch(/I run a startup/);
      // Model output mixes valid fields with junk; the strict parser drops the junk.
      return 'Sure: {"kind":"company","purpose":"Run it","junk":"x","riskPosture":"bogus"}';
    });
    const service = new CitadelsRouteService(repo, interpret);

    const result = await service.interpretSessionMessage("s1", "I run a startup");

    expect(result.ok).toBe(true);
    expect(interpret).toHaveBeenCalledOnce();
    expect(merged[0]).toEqual({ kind: "company", purpose: "Run it" });
  });

  it("returns no_interpreter when no model is configured", async () => {
    const repo = repoStub({
      getMasonSession: vi.fn(() => ({
        sessionId: "s1",
        answers: {},
        status: "collecting",
        createdAt: "t",
        updatedAt: "t",
      })),
    });
    const service = new CitadelsRouteService(repo);

    expect(await service.interpretSessionMessage("s1", "hi")).toEqual({ ok: false, reason: "no_interpreter" });
  });

  it("returns not_found for a missing session", async () => {
    const repo = repoStub({ getMasonSession: vi.fn(() => undefined) });
    const service = new CitadelsRouteService(repo, async () => "{}");

    expect(await service.interpretSessionMessage("nope", "hi")).toEqual({ ok: false, reason: "not_found" });
  });
});

describe("CitadelsRouteService vault", () => {
  it.each(["unavailable", "available", undefined] as const)(
    "reports %s availability without resolving a key or changing stored metadata",
    async (cryptoAvailability) => {
      const snapshot = {
        citadelId: "c1",
        revision: "a".repeat(64),
        items: [],
        keys: { kekVersion: null, scopes: [], legacySecretCount: 0 },
      };
      const vaultKeys = vi.fn();
      const repo = repoStub({ getVaultSnapshot: vi.fn(async () => snapshot) });
      const service = new CitadelsRouteService(repo, undefined, {
        keys: vaultKeys,
        audit,
        availability: cryptoAvailability,
      });

      await expect(service.getVaultSnapshot("c1")).resolves.toEqual(
        cryptoAvailability ? { ...snapshot, keys: { ...snapshot.keys, cryptoAvailability } } : snapshot,
      );
      expect(vaultKeys).not.toHaveBeenCalled();
      expect(snapshot.keys).not.toHaveProperty("cryptoAvailability");
    },
  );

  it("seals on store and opens on reveal, never exposing the value on store or list", async () => {
    const key = generateVaultKey();
    const store = new Map<string, CitadelVaultSecretRecord>();
    let lastSealed: unknown;
    const repo = repoStub({
      mutateVault: vi.fn((input) => {
        if (input.change.type !== "store") throw new Error("Expected a sealed store");
        expect(input.expectedRevision).toBe("a".repeat(64));
        lastSealed = input.change.sealedValue;
        const record: CitadelVaultSecretRecord = {
          secretId: "s1",
          citadelId: input.citadelId,
          secretName: input.change.secretName,
          sealedValue: input.change.sealedValue,
          createdAt: "t",
          updatedAt: "t",
        };
        store.set("s1", record);
        return {
          citadelId: "c1",
          revision: "b".repeat(64),
          items: [{ secretId: "s1", secretName: "stripe", createdAt: "t", updatedAt: "t" }],
        };
      }),
      getVaultSecret: vi.fn((_cid: string, sid: string) => store.get(sid)),
      getVaultSnapshot: vi.fn(() => ({
        citadelId: "c1",
        revision: "b".repeat(64),
        items: [{ secretId: "s1", secretName: "stripe", createdAt: "t", updatedAt: "t" }],
      })),
    });
    const service = new CitadelsRouteService(repo, undefined, { keys: () => fixedSealingKeys(key), audit });

    const stored = await service.storeVaultSecret("c1", "stripe", "sk-live-SECRET-123", "a".repeat(64));
    expect(stored).toEqual({
      ok: true,
      snapshot: {
        citadelId: "c1",
        revision: "b".repeat(64),
        items: [{ secretId: "s1", secretName: "stripe", createdAt: "t", updatedAt: "t" }],
      },
    });
    // The persisted envelope is ciphertext, not the plaintext.
    expect(JSON.stringify(lastSealed)).not.toContain("sk-live-SECRET-123");

    await expect(service.revealVaultSecret("c1", "s1")).resolves.toEqual({ ok: true, value: "sk-live-SECRET-123" });

    // The list view carries names + provenance only — never the sealed or opened value.
    await expect(service.listVaultSecrets("c1")).resolves.toEqual([
      { secretId: "s1", secretName: "stripe", createdAt: "t", updatedAt: "t" },
    ]);
  });

  it("fails closed (unavailable) when no vault key is configured", async () => {
    const service = new CitadelsRouteService(repoStub({ getVaultSecret: vi.fn(async () => ({ sealedValue: {} })) }));
    await expect(service.storeVaultSecret("c1", "k", "v", "a".repeat(64))).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    await expect(service.revealVaultSecret("c1", "s1")).resolves.toEqual({ ok: false, reason: "unavailable" });
  });

  it("returns not_found when revealing a missing secret", async () => {
    const key = generateVaultKey();
    const repo = repoStub({ getVaultSecret: vi.fn(() => undefined) });
    const service = new CitadelsRouteService(repo, undefined, { keys: () => fixedSealingKeys(key), audit });
    await expect(service.revealVaultSecret("c1", "nope")).resolves.toEqual({ ok: false, reason: "not_found" });
  });
});
