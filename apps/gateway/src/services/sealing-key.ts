import { createHash, randomBytes } from "node:crypto";
import type { ProtectedKeyCustodian } from "./protected-key-custody.js";

const KEY_BYTES = 32;

/** An AES-256 key with the fingerprint its envelopes carry. */
export interface SealingKey {
  key: Buffer;
  keyId: string;
}

/** 128 bits of a domain-separated digest: names a random 256-bit key without revealing it. */
export function sealingKeyId(key: Buffer): string {
  return createHash("sha256").update("goatcitadel:sealing-key-id:v1\0").update(key).digest("hex").slice(0, 32);
}

export function toSealingKey(key: Buffer): SealingKey {
  return { key, keyId: sealingKeyId(key) };
}

export function generateSealingKey(): string {
  return randomBytes(KEY_BYTES).toString("base64");
}

/** Accepts only canonical base64 of 32 bytes, so a truncated or altered entry is never used as a key. */
export function parseSealingKey(stored: string): SealingKey {
  const text = stored.trim();
  const key = Buffer.from(text, "base64");
  if (key.length !== KEY_BYTES || key.toString("base64") !== text) {
    throw new Error("The stored sealing key is not a 32-byte key.");
  }
  return toSealingKey(key);
}

/** A key that never comes from a key store: dev verification and tests. Each use gets its own copy. */
export function fixedSealingKeys(key: Buffer | undefined): ProtectedKeyCustodian<SealingKey> {
  const read = async () => (key ? toSealingKey(Buffer.from(key)) : undefined);
  return { forProtecting: read, forOpening: read, inspect: async () => ({}) };
}
