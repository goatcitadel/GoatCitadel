import { describe, expect, it, vi } from "vitest";
import { createProtectedKeyCustodian } from "./protected-key-custody.js";
import { ProtectedKeyError } from "./protected-key-error.js";
import { createFakeKeyStore } from "./protected-key-store.test-support.js";
import { generateSealingKey, parseSealingKey } from "./sealing-key.js";

const ACCOUNT = "test:master_key";

function setup(options: { stored?: string; sealedUnder?: string[] } = {}) {
  const store = createFakeKeyStore(options.stored === undefined ? {} : { [ACCOUNT]: options.stored });
  const sealedUnder = [...(options.sealedUnder ?? [])];
  const custodian = () =>
    createProtectedKeyCustodian(store, {
      name: "saved_requests",
      account: ACCOUNT,
      generate: generateSealingKey,
      parse: parseSealingKey,
      hasDataUnderAnotherKey: async (key) => sealedUnder.some((id) => id !== key?.keyId),
    });
  return { store, sealedUnder, custodian };
}

async function problemOf(run: Promise<unknown>): Promise<ProtectedKeyError> {
  const error = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ProtectedKeyError);
  return error as ProtectedKeyError;
}

describe("protected key custody", () => {
  it("creates a key on first use when nothing depends on one, then reuses it", async () => {
    const { store, custodian } = setup();
    const first = await custodian().forProtecting();
    const second = await custodian().forProtecting();
    expect(first!.key).toHaveLength(32);
    expect(second!.keyId).toBe(first!.keyId);
    expect((await custodian().forOpening())!.keyId).toBe(first!.keyId);
    expect(store.createSecret).toHaveBeenCalledTimes(1);
  });

  it("refuses to replace a missing key while saved data depends on it", async () => {
    const { store, custodian } = setup({ sealedUnder: ["a".repeat(32)] });
    expect((await problemOf(custodian().forProtecting())).problem).toBe("missing");
    expect((await problemOf(custodian().forOpening())).problem).toBe("missing");
    expect(store.createSecret).not.toHaveBeenCalled();
  });

  it("never treats a failed read as a missing key, and keeps the store's own text out of the error", async () => {
    const { store, custodian } = setup();
    store.lookupSecret.mockRejectedValue(new Error("helper said hunter2-not-real"));
    for (const run of [custodian().forProtecting(), custodian().forOpening()]) {
      const error = await problemOf(run);
      expect(error.problem).toBe("unreadable");
      expect(error.retryable).toBe(true);
      expect(JSON.stringify(error.toJSON()) + String(error.cause)).not.toContain("hunter2-not-real");
    }
    expect(store.createSecret).not.toHaveBeenCalled();
  });

  it("does not create a key when it cannot tell what is saved", async () => {
    const { store } = setup();
    const custodian = createProtectedKeyCustodian(store, {
      name: "saved_requests",
      account: ACCOUNT,
      generate: generateSealingKey,
      parse: parseSealingKey,
      hasDataUnderAnotherKey: async () => {
        throw new Error("storage offline");
      },
    });
    await expect(custodian.forProtecting()).rejects.toThrow("storage offline");
    expect(store.createSecret).not.toHaveBeenCalled();
  });

  it("gives simultaneous first uses the same key", async () => {
    const { store, custodian } = setup();
    const keys = await Promise.all(Array.from({ length: 5 }, () => custodian().forProtecting()));
    expect(new Set(keys.map((key) => key!.keyId)).size).toBe(1);
    expect(store.createSecret).toHaveBeenCalledTimes(1);
  });

  it("uses the key another process created first", async () => {
    const { store, custodian } = setup();
    const winner = generateSealingKey();
    store.createSecret.mockImplementation((account) => {
      store.entries.set(account, winner);
      throw new Error("occupied");
    });
    expect((await custodian().forProtecting())!.keyId).toBe(parseSealingKey(winner).keyId);
  });

  it("refuses a new key the store did not keep", async () => {
    const { store, custodian } = setup();
    store.createSecret.mockImplementation(() => undefined);
    expect((await problemOf(custodian().forProtecting())).problem).toBe("not_saved");
  });

  it("refuses to protect new data while saved data needs a different key", async () => {
    const { store, custodian } = setup({ stored: generateSealingKey(), sealedUnder: ["a".repeat(32)] });
    expect((await problemOf(custodian().forProtecting())).problem).toBe("changed");
    expect(await custodian().forOpening()).toBeDefined();
    expect(store.createSecret).not.toHaveBeenCalled();
  });

  it("reports a damaged entry without using or replacing it, or showing its value", async () => {
    for (const stored of ["", "not-a-key", generateSealingKey().slice(0, 20)]) {
      const { store, custodian } = setup({ stored });
      const error = await problemOf(custodian().forProtecting());
      expect(error.problem).toBe("damaged");
      if (stored) expect(JSON.stringify(error.toJSON())).not.toContain(stored);
      expect(store.createSecret).not.toHaveBeenCalled();
    }
  });

  it("has no key where there is no key store, or none that takes a new key safely", async () => {
    const none = setup();
    none.store.isAvailable.mockReturnValue(false);
    expect(await none.custodian().forProtecting()).toBeUndefined();
    expect(await none.custodian().forOpening()).toBeUndefined();
    expect(none.store.lookupSecret).not.toHaveBeenCalled();

    const unsafe = setup();
    unsafe.store.isWriteCustodySafe.mockReturnValue(false);
    expect(await unsafe.custodian().forProtecting()).toBeUndefined();
    expect(unsafe.store.createSecret).not.toHaveBeenCalled();
    unsafe.sealedUnder.push("a".repeat(32));
    expect((await problemOf(unsafe.custodian().forProtecting())).problem).toBe("missing");
  });

  it("tries again after a failure instead of remembering it", async () => {
    const { store, custodian } = setup();
    store.lookupSecret.mockRejectedValueOnce(new Error("locked"));
    await problemOf(custodian().forProtecting());
    expect(await custodian().forProtecting()).toBeDefined();
    expect(vi.mocked(store.createSecret)).toHaveBeenCalledTimes(1);
  });
});
