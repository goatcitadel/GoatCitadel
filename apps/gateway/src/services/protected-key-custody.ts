import type { ProtectedKeyName } from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import { ProtectedKeyError } from "./protected-key-error.js";

const log = logger.child("protected-key-custody");

/** The key store calls a protected key needs. `SecretStoreService` satisfies it. */
export interface ProtectedKeyStore {
  isAvailable(): boolean;
  isWriteCustodySafe(): boolean;
  /** The entry, or undefined only when the store confirms there is none. Any other outcome throws. */
  lookupSecret(account: string): Promise<string | undefined>;
  /** Writes an entry that must not exist yet. Throws when it exists or the write was not acknowledged. */
  createSecret(account: string, secret: string): void;
}

export interface ProtectedKeySpec<K extends { keyId: string }> {
  name: ProtectedKeyName;
  account: string;
  /** A new key in its stored form. */
  generate(): string;
  /** Throws when the stored value is not a usable key. */
  parse(stored: string): K;
  /** Whether saved data depends on a key other than `key`, or on any key when `key` is undefined. */
  hasDataUnderAnotherKey(key: K | undefined): Promise<boolean>;
}

export interface ProtectedKeyCustodian<K> {
  /**
   * The key for protecting new data. Creates one only when nothing saved depends on a key, and never while
   * saved data needs a different key: a later restore of that key would strand whatever the other one sealed.
   */
  forProtecting(): Promise<K | undefined>;
  /** The key for opening saved data. Never creates one. */
  forOpening(): Promise<K | undefined>;
  /** What stops the key from protecting new data, if anything. Never creates a key. */
  inspect(): Promise<{ keyId?: string; error?: ProtectedKeyError }>;
}

/** Whether this computer can hold protected keys at all: a store is there and can take a new key safely. */
export function canKeepProtectedKeys(store: ProtectedKeyStore | undefined): boolean {
  return Boolean(store?.isAvailable() && store.isWriteCustodySafe());
}

const flights = new WeakMap<object, Map<string, Promise<unknown>>>();

/** One key creation at a time per store entry, whichever caller asks. */
async function shareFlight<T>(store: object, account: string, run: () => Promise<T>): Promise<T> {
  const byAccount = flights.get(store) ?? new Map<string, Promise<unknown>>();
  flights.set(store, byAccount);
  const active = byAccount.get(account);
  if (active) return (await active) as T;
  const flight = run().finally(() => byAccount.delete(account));
  byAccount.set(account, flight);
  return await flight;
}

/**
 * Custody of one key that saved data depends on. Both methods resolve to undefined when this computer has no
 * key store for it (none at all, or one that cannot take a new key without exposing it), and throw
 * `ProtectedKeyError` for every other failure. The key is read on each use: a copy kept in memory would keep
 * sealing data after its entry is gone, and that data could not be opened after a restart.
 */
export function createProtectedKeyCustodian<K extends { keyId: string }>(
  store: ProtectedKeyStore | undefined,
  spec: ProtectedKeySpec<K>,
): ProtectedKeyCustodian<K> {
  const fail = (problem: ConstructorParameters<typeof ProtectedKeyError>[1]) =>
    new ProtectedKeyError(spec.name, problem, spec.account);

  const read = async (from: ProtectedKeyStore): Promise<K | undefined> => {
    let stored: string | undefined;
    try {
      stored = await from.lookupSecret(spec.account);
    } catch {
      throw fail("unreadable");
    }
    if (stored === undefined) return undefined;
    try {
      return spec.parse(stored);
    } catch {
      throw fail("damaged");
    }
  };

  const create = async (to: ProtectedKeyStore): Promise<K> => {
    const stored = spec.generate();
    const created = spec.parse(stored);
    try {
      to.createSecret(spec.account, stored);
    } catch {
      // The entry may hold another process's key, or this one may have been written unacknowledged.
      // The read below decides which key is in force. The error text could quote the key, so it is not logged.
      log.warn("The key store did not acknowledge a new key; reading it back", { key: spec.name });
    }
    const saved = await read(to);
    if (!saved) throw fail("not_saved");
    if (saved.keyId !== created.keyId && (await spec.hasDataUnderAnotherKey(saved))) throw fail("changed");
    return saved;
  };

  const usable = () => (store?.isAvailable() ? store : undefined);

  return {
    inspect: async () => {
      const from = usable();
      if (!from) return {};
      try {
        const key = await read(from);
        const needsAnother = await spec.hasDataUnderAnotherKey(key);
        return { keyId: key?.keyId, ...(needsAnother ? { error: fail(key ? "changed" : "missing") } : {}) };
      } catch (error) {
        if (!(error instanceof ProtectedKeyError)) throw error;
        // A store that cannot be read is only a problem for a key something saved depends on.
        const matters = error.problem === "damaged" || (await spec.hasDataUnderAnotherKey(undefined));
        return matters ? { error } : {};
      }
    },
    forOpening: async () => {
      const from = usable();
      if (!from) return undefined;
      const key = await read(from);
      if (!key) throw fail("missing");
      return key;
    },
    forProtecting: async () => {
      const from = usable();
      if (!from) return undefined;
      return await shareFlight(from, spec.account, async () => {
        const key = await read(from);
        if (await spec.hasDataUnderAnotherKey(key)) throw fail(key ? "changed" : "missing");
        if (key) return key;
        return from.isWriteCustodySafe() ? await create(from) : undefined;
      });
    },
  };
}
