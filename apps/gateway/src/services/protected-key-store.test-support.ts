import { vi, type Mock } from "vitest";
import type { ProtectedKeyStore } from "./protected-key-custody.js";

type Mocked<T> = { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? Mock<(...args: A) => R> : T[K] };

export interface FakeKeyStore extends Mocked<ProtectedKeyStore> {
  entries: Map<string, string>;
  getSecret: Mock<(account: string) => string | undefined>;
  setSecret: Mock<(account: string, secret: string) => void>;
  deleteSecret: Mock<(account: string) => void>;
}

/** An in-memory key store: create-only writes and confirmed misses, like the Windows adapter. */
export function createFakeKeyStore(initial: Record<string, string> = {}): FakeKeyStore {
  const entries = new Map(Object.entries(initial));
  return {
    entries,
    isAvailable: vi.fn(() => true),
    isWriteCustodySafe: vi.fn(() => true),
    lookupSecret: vi.fn(async (account: string): Promise<string | undefined> => entries.get(account)),
    createSecret: vi.fn((account: string, secret: string): void => {
      if (entries.has(account)) throw new Error("occupied");
      entries.set(account, secret);
    }),
    getSecret: vi.fn((account: string): string | undefined => entries.get(account)),
    setSecret: vi.fn(),
    deleteSecret: vi.fn(),
  };
}
