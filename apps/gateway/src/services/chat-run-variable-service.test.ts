import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { RUN_VARIABLE_SCHEMA_VERSION, hashRunVariableSchema } from "@goatcitadel/contracts";
import { persistChatRunVariableEvidence, resolveChatRunVariableRequest } from "./chat-run-variable-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

function createFixture() {
  const storage = storages.open({ transcriptsDir: "data/transcripts", auditDir: "data/audit" });
  storage.chatSessionMeta.ensure("session-1", undefined, "workspace-1");
  const schema = {
    version: RUN_VARIABLE_SCHEMA_VERSION,
    fields: [{ id: "topic", label: "Topic", type: "text" as const, required: true }],
  };
  const replaced = storage.promptPacks.replacePackTests({
    packId: "pack-1",
    name: "Typed pack",
    runVariableSchema: schema,
    tests: [{ code: "TEST-1", title: "Typed", prompt: "Explain {{topic}}.", orderIndex: 0 }],
  });
  return { storage, schema, pack: replaced.pack, test: replaced.tests[0]! };
}

describe("resolveChatRunVariableRequest", () => {
  it("revalidates and freezes a prompt-pack invocation with session-scoped evidence", async () => {
    const fixture = createFixture();
    const invocation = {
      ownerKind: "prompt_pack" as const,
      ownerId: fixture.pack.packId,
      ownerRevision: fixture.pack.updatedAt,
      templateId: fixture.test.testId,
      schemaHash: hashRunVariableSchema(fixture.schema),
      values: { topic: "durable leases" },
    };
    const resolved = await resolveChatRunVariableRequest(fixture.storage, "session-1", {
      content: "Explain durable leases.",
      templateInvocation: invocation,
    });
    expect(resolved.runVariableEvidence).toMatchObject({
      ownerId: "pack-1",
      templateId: fixture.test.testId,
      bindings: { topic: "durable leases" },
    });
    expect(fixture.storage.chatSessionRunVariables.get("session-1", "prompt_pack", "pack-1")?.bindings).toEqual({
      topic: "durable leases",
    });
    fixture.storage.close();
  });

  it("rejects forged previews, stale schemas, and cross-owner test injection", async () => {
    const fixture = createFixture();
    const base = {
      ownerKind: "prompt_pack" as const,
      ownerId: fixture.pack.packId,
      ownerRevision: fixture.pack.updatedAt,
      templateId: fixture.test.testId,
      schemaHash: hashRunVariableSchema(fixture.schema),
      values: { topic: "leases" },
    };
    await expect(
      resolveChatRunVariableRequest(fixture.storage, "session-1", {
        content: "Forged content",
        templateInvocation: base,
      }),
    ).rejects.toThrow(/stale or forged/u);
    await expect(
      resolveChatRunVariableRequest(fixture.storage, "session-1", {
        content: "Explain leases.",
        templateInvocation: { ...base, schemaHash: "0".repeat(64) },
      }),
    ).rejects.toThrow(/schema changed/u);
    const other = fixture.storage.promptPacks.replacePackTests({
      packId: "pack-2",
      name: "Other",
      runVariableSchema: fixture.schema,
      tests: [{ code: "OTHER", title: "Other", prompt: "Other {{topic}}", orderIndex: 0 }],
    });
    await expect(
      resolveChatRunVariableRequest(fixture.storage, "session-1", {
        content: "Other leases",
        templateInvocation: { ...base, templateId: other.tests[0]!.testId },
      }),
    ).rejects.toThrow(/does not belong/u);
    fixture.storage.close();
  });

  it("prepares a conditional send without saving its bindings before admission", async () => {
    const fixture = createFixture();
    try {
      const resolved = await resolveChatRunVariableRequest(fixture.storage, "session-1", {
        content: "Explain leases.",
        expectedChatApprovalModeRevision: "a".repeat(64),
        templateInvocation: {
          ownerKind: "prompt_pack",
          ownerId: fixture.pack.packId,
          ownerRevision: fixture.pack.updatedAt,
          templateId: fixture.test.testId,
          schemaHash: hashRunVariableSchema(fixture.schema),
          values: { topic: "leases" },
        },
      });
      const readSavedBindings = () => fixture.storage.chatSessionRunVariables.get("session-1", "prompt_pack", "pack-1");
      expect(readSavedBindings()).toBeFalsy();
      await persistChatRunVariableEvidence(fixture.storage, "session-1", resolved.runVariableEvidence!);
      expect(readSavedBindings()?.bindings).toEqual({ topic: "leases" });
    } finally {
      fixture.storage.close();
    }
  });
});
