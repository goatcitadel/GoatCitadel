import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createExternalSideEffectReplayRecords } from "./external-side-effect-replay-record.js";
import { ProtectedKeyError } from "./protected-key-error.js";
import { fixedSealingKeys, toSealingKey } from "./sealing-key.js";

function createRuns() {
  const records = new Map<string, string>();
  return {
    records,
    attachReplayRecord(runId: string, json: string): boolean {
      if (records.has(runId)) {
        return false;
      }
      records.set(runId, json);
      return true;
    },
    getReplayRecord(runId: string): string | undefined {
      return records.get(runId);
    },
  };
}

describe("external-side-effect replay records", () => {
  const key = randomBytes(32);

  it("round-trips a sealed payload for the same run", async () => {
    const runs = createRuns();
    const records = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(key), runs });
    const payload = { to: "a@example.com", nested: { n: 1 } };
    expect(await records.seal({ runId: "run-1", payloadHash: "hash-1", payload })).toBe(true);
    expect(runs.records.get("run-1")).not.toContain("a@example.com");
    expect(await records.open({ runId: "run-1", payloadHash: "hash-1" })).toEqual({ payload });
  });

  it("refuses a tampered ciphertext", async () => {
    const runs = createRuns();
    const records = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(key), runs });
    await records.seal({ runId: "run-1", payloadHash: "hash-1", payload: { a: 1 } });
    const parsed = JSON.parse(runs.records.get("run-1") as string);
    const bytes = Buffer.from(parsed.ciphertext, "base64");
    bytes[0] = bytes[0]! ^ 0xff;
    runs.records.set("run-1", JSON.stringify({ ...parsed, ciphertext: bytes.toString("base64") }));
    expect(await records.open({ runId: "run-1", payloadHash: "hash-1" })).toBeUndefined();
  });

  it("refuses a truncated tag or wrong-size iv", async () => {
    const runs = createRuns();
    const records = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(key), runs });
    await records.seal({ runId: "run-1", payloadHash: "hash-1", payload: { a: 1 } });
    const parsed = JSON.parse(runs.records.get("run-1") as string);
    const shortTag = Buffer.from(parsed.tag, "base64").subarray(0, 4).toString("base64");
    runs.records.set("run-1", JSON.stringify({ ...parsed, tag: shortTag }));
    expect(await records.open({ runId: "run-1", payloadHash: "hash-1" })).toBeUndefined();
    const shortIv = Buffer.from(parsed.iv, "base64").subarray(0, 8).toString("base64");
    runs.records.set("run-1", JSON.stringify({ ...parsed, iv: shortIv }));
    expect(await records.open({ runId: "run-1", payloadHash: "hash-1" })).toBeUndefined();
  });

  it("refuses a record sealed for a different run", async () => {
    const runs = createRuns();
    const records = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(key), runs });
    await records.seal({ runId: "run-1", payloadHash: "hash-1", payload: { a: 1 } });
    runs.records.set("run-2", runs.records.get("run-1") as string);
    expect(await records.open({ runId: "run-2", payloadHash: "hash-1" })).toBeUndefined();
  });

  it("refuses a record sealed under a different payload hash", async () => {
    const runs = createRuns();
    const records = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(key), runs });
    await records.seal({ runId: "run-1", payloadHash: "hash-1", payload: { a: 1 } });
    expect(await records.open({ runId: "run-1", payloadHash: "hash-other" })).toBeUndefined();
  });

  it("open returns undefined for missing, malformed or keyless records", async () => {
    const runs = createRuns();
    const records = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(key), runs });
    expect(await records.open({ runId: "none", payloadHash: "h" })).toBeUndefined();
    runs.records.set("bad", "{not json");
    expect(await records.open({ runId: "bad", payloadHash: "h" })).toBeUndefined();
    await records.seal({ runId: "run-1", payloadHash: "h", payload: 1 });
    const keyless = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(undefined), runs });
    expect(await keyless.open({ runId: "run-1", payloadHash: "h" })).toBeUndefined();
  });

  it("seal reports false without a key and writes nothing", async () => {
    const runs = createRuns();
    const records = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(undefined), runs });
    expect(await records.seal({ runId: "run-1", payloadHash: "h", payload: { a: 1 } })).toBe(false);
    expect(runs.records.size).toBe(0);
  });

  it("seal reports false when the write throws", async () => {
    const records = createExternalSideEffectReplayRecords({
      keys: fixedSealingKeys(key),
      runs: {
        attachReplayRecord: () => {
          throw new Error("disk full");
        },
        getReplayRecord: () => undefined,
      },
    });
    expect(await records.seal({ runId: "r", payloadHash: "h", payload: {} })).toBe(false);
  });

  it("names the sealing key in the envelope and reports a record another key sealed", async () => {
    const runs = createRuns();
    const records = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(key), runs });
    await records.seal({ runId: "run-1", payloadHash: "h", payload: { a: 1 } });
    expect(JSON.parse(runs.records.get("run-1") as string).keyId).toBe(toSealingKey(key).keyId);
    const replaced = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(randomBytes(32)), runs });
    await expect(replaced.open({ runId: "run-1", payloadHash: "h" })).rejects.toMatchObject({
      code: "PROTECTED_KEY_UNUSABLE",
      problem: "changed",
    });
  });

  it("reports a key problem only for a run that has a record to open", async () => {
    const runs = createRuns();
    await createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(key), runs }).seal({
      runId: "run-1",
      payloadHash: "h",
      payload: 1,
    });
    const missing = new ProtectedKeyError("saved_requests", "missing", "entry");
    const refuse = async () => {
      throw missing;
    };
    const records = createExternalSideEffectReplayRecords({
      keys: { forProtecting: refuse, forOpening: refuse, inspect: refuse },
      runs,
    });
    await expect(records.open({ runId: "run-1", payloadHash: "h" })).rejects.toBe(missing);
    expect(await records.open({ runId: "run-2", payloadHash: "h" })).toBeUndefined();
    expect(await records.seal({ runId: "run-2", payloadHash: "h", payload: 1 })).toBe(false);
  });

  it("refuses a decrypted envelope without a payload field", async () => {
    const runs = createRuns();
    const records = createExternalSideEffectReplayRecords({ keys: fixedSealingKeys(key), runs });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from("goatcitadel:external-side-effect-replay:v1\0r-legacy\0h-legacy", "utf8"));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ other: 1 }), "utf8"), cipher.final()]);
    await runs.attachReplayRecord(
      "r-legacy",
      JSON.stringify({
        v: 1,
        alg: "aes-256-gcm",
        iv: iv.toString("base64"),
        ciphertext: ciphertext.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
      }),
    );
    expect(await records.open({ runId: "r-legacy", payloadHash: "h-legacy" })).toBeUndefined();
  });
});
