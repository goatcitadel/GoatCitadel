import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSqliteAsyncStorage, Storage } from "@goatcitadel/storage";
import { seedLocalDelegationAuthority } from "../../test/fixtures/local-delegation.js";
import { resolveOperatorDelegationParent } from "./chat-delegation-parent.js";
import { CHAT_TURN_CONTROL_KEY } from "./chat-turn-control.js";
import { MIGRATED_DATABASE_WARMUP_TIMEOUT_MS, warmMigratedDatabase } from "./migrated-database.test-support.js";
import { openOnMigratedFile } from "./migrated-snapshot.test-support.js";

beforeAll(warmMigratedDatabase, MIGRATED_DATABASE_WARMUP_TIMEOUT_MS);

const NO_PARENT = "Send a message in this chat first";

describe("finding the turn an operator-started delegation runs under", () => {
  let root: string;
  let raw: Storage;
  let storage: ReturnType<typeof createSqliteAsyncStorage>;
  const request = {
    sessionId: "local-parent-session",
    operatorId: "operator",
    authActorId: "operator",
    authActorSource: "token" as const,
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-delegation-parent-"));
    const options = {
      dbPath: path.join(root, "gateway.db"),
      transcriptsDir: path.join(root, "transcripts"),
      auditDir: path.join(root, "audit"),
    };
    raw = openOnMigratedFile(options.dbPath, () => new Storage(options));
    storage = createSqliteAsyncStorage(raw);
    await seedLocalDelegationAuthority(storage);
    await addTurn("local-parent-turn", "local-parent-run");
  });
  afterEach(() => {
    raw.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function addTurn(turnId: string, durableRunId?: string, parentTurnId?: string): Promise<void> {
    await storage.chatMessages.upsert({
      messageId: `${turnId}-user`,
      sessionId: request.sessionId,
      role: "user",
      sourceAuthority: "operator",
      actorType: "user",
      actorId: "operator",
      content: "Parent",
      timestamp: new Date().toISOString(),
    });
    await storage.chatTurnTraces.create({
      turnId,
      sessionId: request.sessionId,
      userMessageId: `${turnId}-user`,
      parentTurnId,
      status: "completed",
      mode: "chat",
      webMode: "off",
      memoryMode: "off",
      thinkingLevel: "standard",
      startedAt: new Date().toISOString(),
      ...(durableRunId ? { durable: { runId: durableRunId, status: "completed" as const } } : {}),
    });
    await storage.chatSessionBranchState.setActiveLeaf(request.sessionId, turnId);
  }

  it.each([undefined, "local-delegation"])(
    "uses the chat's own turn when the request names %s",
    async (policyRunId) => {
      await expect(resolveOperatorDelegationParent(storage, { ...request, policyRunId })).resolves.toBe(
        "local-parent-run",
      );
    },
  );

  it("leaves a request that names a durable run alone", async () => {
    await expect(
      resolveOperatorDelegationParent(storage, { ...request, policyRunId: "local-parent-run" }),
    ).resolves.toBeUndefined();
  });

  it("looks past a newer turn that cannot parent a delegation", async () => {
    await addTurn("later-turn", undefined, "local-parent-turn");
    await expect(resolveOperatorDelegationParent(storage, request)).resolves.toBe("local-parent-run");
  });

  it.each<[string, () => Promise<unknown>]>([
    ["was cancelled", () => storage.durableRuns.updateRun({ runId: "local-parent-run", status: "cancelled" })],
    ["is on another branch", () => storage.chatSessionBranchState.setActiveLeaf(request.sessionId, "missing")],
  ])("does not use a turn that %s", async (_case, change) => {
    await change();
    await expect(resolveOperatorDelegationParent(storage, request)).rejects.toThrow(NO_PARENT);
  });

  it("does not fall back to an older turn once the operator has denied work on the newest one", async () => {
    const parent = await storage.durableRuns.getRun("local-parent-run");
    const control = { toolClosure: { outcome: "denied", actorId: "operator", closedAt: "now" } };
    await storage.durableRuns.updateRun({
      runId: parent.runId,
      status: parent.status,
      metadata: { [CHAT_TURN_CONTROL_KEY]: control },
    });
    await expect(resolveOperatorDelegationParent(storage, request)).rejects.toThrow("You denied work");
  });

  it("does not use another operator's turn", async () => {
    await expect(
      resolveOperatorDelegationParent(storage, { ...request, operatorId: "other", authActorId: "other" }),
    ).rejects.toThrow(NO_PARENT);
  });
});
