import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ExternalSideEffectRunRecord } from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { ProtectedKeyCustodian } from "./protected-key-custody.js";
import { ProtectedKeyError } from "./protected-key-error.js";
import { sealingKeyId, type SealingKey } from "./sealing-key.js";

const log = logger.child("external-side-effect-replay-record");

/** The key store entry shared by sealed replay records and sealed Citadel Ward requests. */
export const SAVED_REQUEST_KEY_ACCOUNT = "external-side-effect-replay:master_key";
const AAD_PREFIX = "goatcitadel:external-side-effect-replay:v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface ExternalSideEffectReplayRecords {
  /** False when no record was saved. The write it belongs to still goes ahead, without a later replay. */
  seal(input: { runId: string; payloadHash: string; payload: unknown }): Promise<boolean>;
  /** Undefined when there is nothing usable to open. Throws `ProtectedKeyError` when a record exists but its key is the problem. */
  open(run: Pick<ExternalSideEffectRunRecord, "runId" | "payloadHash">): Promise<{ payload: unknown } | undefined>;
}

export interface ExternalSideEffectReplayRecordDeps {
  keys: ProtectedKeyCustodian<SealingKey>;
  runs: {
    attachReplayRecord(runId: string, json: string): boolean | Promise<boolean>;
    getReplayRecord(runId: string): string | undefined | Promise<string | undefined>;
  };
}

function buildAad(runId: string, payloadHash: string): string {
  return `${AAD_PREFIX}\0${runId}\0${payloadHash}`;
}

/** The sealed form of a replay payload: AES-256-GCM over `{"payload": …}` JSON, base64 fields. */
export interface ReplayEnvelope {
  v: 1;
  alg: "aes-256-gcm";
  iv: string;
  ciphertext: string;
  tag: string;
  /** Fingerprint of the sealing key, so a replaced key is told apart from a damaged record. */
  keyId?: string;
}

/** Seals `payload` under `key`, bound to `aad`. Throws only on a malformed key. */
export function sealReplayEnvelope(key: Buffer, aad: string, payload: unknown): ReplayEnvelope {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ payload }), "utf8"), cipher.final()]);
  return {
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    keyId: sealingKeyId(key),
  };
}

/** Throws the "changed key" problem for an envelope that names a key other than `key`. */
export function assertSealedUnderKey(key: SealingKey, envelope: unknown): void {
  const keyId = (envelope as { keyId?: unknown } | null | undefined)?.keyId;
  if (typeof keyId === "string" && keyId !== key.keyId) {
    throw new ProtectedKeyError("saved_requests", "changed", SAVED_REQUEST_KEY_ACCOUNT);
  }
}

/**
 * Opens an envelope sealed by `sealReplayEnvelope` under the same key and AAD. Returns
 * undefined (never throws) for a malformed, tampered, mis-bound or wrong-key envelope.
 */
export function openReplayEnvelope(key: Buffer, aad: string, envelope: unknown): { payload: unknown } | undefined {
  try {
    if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
      return undefined;
    }
    const record = envelope as Record<string, unknown>;
    if (
      record.v !== 1 ||
      record.alg !== "aes-256-gcm" ||
      typeof record.iv !== "string" ||
      typeof record.ciphertext !== "string" ||
      typeof record.tag !== "string"
    ) {
      return undefined;
    }
    const iv = Buffer.from(record.iv, "base64");
    const tag = Buffer.from(record.tag, "base64");
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      return undefined;
    }
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
    const parsed: unknown = JSON.parse(plaintext);
    if (typeof parsed !== "object" || parsed === null || !Object.hasOwn(parsed, "payload")) {
      return undefined;
    }
    return { payload: (parsed as { payload: unknown }).payload };
  } catch {
    return undefined;
  }
}

export function createExternalSideEffectReplayRecords(
  deps: ExternalSideEffectReplayRecordDeps,
): ExternalSideEffectReplayRecords {
  return {
    async seal(input) {
      try {
        const key = await deps.keys.forProtecting();
        if (!key) {
          return false;
        }
        const envelope = sealReplayEnvelope(key.key, buildAad(input.runId, input.payloadHash), input.payload);
        return await deps.runs.attachReplayRecord(input.runId, JSON.stringify(envelope));
      } catch (error) {
        log.warn("External side-effect replay record could not be sealed", {
          runId: input.runId,
          error: error instanceof Error ? error.message : "unknown error",
        });
        return false;
      }
    },
    async open(run) {
      try {
        const json = await deps.runs.getReplayRecord(run.runId);
        if (!json) {
          return undefined;
        }
        const key = await deps.keys.forOpening();
        if (!key) {
          return undefined;
        }
        const envelope: unknown = JSON.parse(json);
        assertSealedUnderKey(key, envelope);
        return openReplayEnvelope(key.key, buildAad(run.runId, run.payloadHash), envelope);
      } catch (error) {
        if (error instanceof ProtectedKeyError) {
          throw error;
        }
        return undefined;
      }
    },
  };
}
