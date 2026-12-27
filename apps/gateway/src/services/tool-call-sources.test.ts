import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildToolEffectEvidence,
  type ChatMessageRecord,
  type ChatToolRunRecord,
  type ChatTurnTraceRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage, Storage } from "@goatcitadel/storage";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";
import { readCallSources } from "./tool-call-sources.js";

const NOW = "2026-12-26T10:00:00.000Z";
const storages = new TempMigratedStorages();

beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

function call(toolName: string, status: ChatToolRunRecord["status"] = "executed", sessionId = "chat") {
  return { toolRunId: randomUUID(), turnId: "earlier", sessionId, toolName, status, startedAt: NOW };
}

function message(role: ChatMessageRecord["role"], rest: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    messageId: randomUUID(),
    sessionId: "chat",
    role,
    actorType: role === "assistant" ? "agent" : "user",
    actorId: role,
    sourceAuthority: role === "assistant" ? "agent_proposed" : "operator",
    content: "Here it is.",
    timestamp: NOW,
    ...rest,
  };
}

const withFile = (fileName: string): Partial<ChatMessageRecord> => ({
  attachments: [{ attachmentId: "file", fileName, mimeType: "application/pdf", sizeBytes: 9 }],
});

function addTurn(
  storage: Storage,
  routing: ChatTurnTraceRecord["routing"] = {},
  citations: ChatTurnTraceRecord["citations"] = [],
) {
  return storage.chatTurnTraces.create({
    turnId: randomUUID(),
    sessionId: "chat",
    userMessageId: randomUUID(),
    status: "completed",
    mode: "chat",
    model: "claude-opus-5-5",
    webMode: "auto",
    memoryMode: "auto",
    thinkingLevel: "standard",
    routing: { effectiveProviderId: "anthropic", effectiveModel: "claude-opus-5-5", ...routing },
    citations,
    startedAt: NOW,
  });
}

async function sourcesIn(
  fill: (storage: Storage) => unknown,
  { toolName = "obsidian.append", turn = {}, calls = [] as ChatToolRunRecord[] } = {},
) {
  const storage = storages.open();
  fill(storage);
  const deps = { storage: storage as unknown as AsyncStorage };
  return readCallSources(deps, toolName, { sessionId: "chat", ...turn }, calls);
}

const outside = (sourceRef: string) => [{ sourceType: "text", sourceRef, trustLevel: "untrusted_external" }];

describe("where the text for an addition to a note came from", () => {
  it("counts what this reply and earlier replies of the chat read", async () => {
    await expect(sourcesIn(() => undefined, { calls: [call("http.get")] })).resolves.toEqual(outside("http.get"));
    for (const status of ["executed", "failed"] as const) {
      await expect(
        sourcesIn((storage) => storage.chatToolRuns.create(call("browser.navigate", status))),
      ).resolves.toEqual(outside("browser.navigate"));
    }
  });

  it("counts a helper's reply from the start, and the chat that helpers worked for", async () => {
    const helper = { turn: { parentDelegationStepId: "step" } };
    await expect(sourcesIn(() => undefined, helper)).resolves.toEqual(outside("helper task"));
    await expect(
      sourcesIn((storage) =>
        storage.chatDelegationRuns.create({
          runId: "run",
          sessionId: "chat",
          taskId: "task",
          objective: "Research tulips",
          roles: ["researcher"],
          mode: "sequential",
          startedAt: NOW,
        }),
      ),
    ).resolves.toEqual(outside("helper task"));
  });

  it("counts a file the person attached and a source they pinned to the chat", async () => {
    await expect(
      sourcesIn((storage) => storage.chatMessages.upsert(message("user", withFile("offer.pdf")))),
    ).resolves.toEqual(outside("attached file"));
    await expect(
      sourcesIn((storage) =>
        storage.chatThreadKnowledgeAttachments.create({
          attachmentId: "pinned",
          sessionId: "chat",
          sourceType: "url",
          sourceRef: "https://example.com",
          title: "Example",
          retrievalMode: "full_text",
          ingestStatus: "ready",
          createdAt: NOW,
          updatedAt: NOW,
        }),
      ),
    ).resolves.toEqual(outside("attached file"));
  });

  it("counts what somebody else wrote in a channel", async () => {
    await expect(
      sourcesIn((storage) =>
        storage.chatMessages.upsert(message("user", { actorId: "tom", sourceAuthority: "external_channel" })),
      ),
    ).resolves.toEqual(outside("message from a channel"));
  });

  it("counts what another agent asked for in its chat, also when the person goes on with that chat", async () => {
    await expect(
      sourcesIn((storage) => {
        storage.chatSessionMeta.ensure("chat", NOW, "default");
        storage.chatSessionMeta.patch("chat", { origin: "system", tags: ["a2a", "a2a:partner"] });
        storage.chatMessages.upsert(message("user"));
      }),
    ).resolves.toEqual(outside("another agent"));
  });

  it("counts earlier replies that were copied from another chat, given sources, or looked things up themselves", async () => {
    const forkImport = {
      sourceSessionId: "first",
      sourceTurnId: "turn",
      sourceTraceHash: "hash",
      importedAt: NOW,
      toolRunHashes: [],
      approvalHashes: [],
    };
    for (const fill of [
      (storage: Storage) => addTurn(storage, { forkImport }),
      (storage: Storage) => addTurn(storage, { effectiveProviderId: "perplexity", effectiveModel: "sonar-pro" }),
      (storage: Storage) =>
        addTurn(storage, {}, [{ citationId: "one", url: "https://example.com", sourceType: "web" as const }]),
    ]) {
      await expect(sourcesIn(fill)).resolves.toEqual(outside("earlier reply"));
    }
  });

  it("looks at the main chat too in a side chat, which is given its latest messages", async () => {
    const aside = (storage: Storage) => {
      for (const sessionId of ["main", "chat"]) {
        const session = { sessionId, sessionKey: sessionId, kind: "dm", channel: "mission", account: "operator" };
        storage.sessions.upsert({ ...session, kind: "dm", timestamp: NOW });
      }
      storage.chatSideChats.upsert({
        sideChatId: "side",
        parentSessionId: "main",
        childSessionId: "chat",
        createdFromSurface: "chat",
      });
    };
    await expect(sourcesIn(aside)).resolves.toBeUndefined();
    await expect(
      sourcesIn((storage) => {
        aside(storage);
        storage.chatToolRuns.create(call("browser.navigate", "executed", "main"));
      }),
    ).resolves.toEqual(outside("browser.navigate"));
  });

  it("has nothing to say about text that was only written here", async () => {
    await expect(
      sourcesIn(
        (storage) => {
          storage.chatMessages.upsertMany([message("user"), message("assistant", withFile("drawing.png"))]);
          addTurn(storage, {}, [{ citationId: "own", url: "memory:one", sourceType: "memory" }]);
          for (const run of [
            { ...call("obsidian.append"), result: { note: "Shopping.md", title: "Shopping", created: false } },
            call("time.now"),
            // These never ran, so they brought nothing.
            call("browser.navigate", "blocked"),
            call("browser.navigate", "approval_required"),
            call("browser.navigate", "started"),
            call("browser.navigate", "executed", "another-chat"),
          ]) {
            storage.chatToolRuns.create(run);
          }
        },
        { calls: [{ ...call("obsidian.append"), result: { note: "Tasks.md", title: "Tasks", created: true } }] },
      ),
    ).resolves.toBeUndefined();
  });

  it("counts an addition that may already be in the note, so the model can't repeat it by itself", async () => {
    const failed = (phase: "dispatch_failed" | "pre_dispatch_blocked") => {
      const { disposition, outcomeKind, evidence } = buildToolEffectEvidence({ potential: "unknown", phase });
      return {
        ...call("obsidian.append", "failed"),
        effectPotential: "unknown" as const,
        effectDisposition: disposition,
        effectOutcomeKind: outcomeKind,
        effectEvidence: evidence,
        finishedAt: NOW,
      };
    };
    const inThisReply = (run: ChatToolRunRecord) => sourcesIn(() => undefined, { calls: [run] });
    const earlier = (run: ChatToolRunRecord) => sourcesIn((storage) => storage.chatToolRuns.create(run));
    for (const ask of [inThisReply, earlier]) {
      await expect(ask(failed("dispatch_failed"))).resolves.toEqual(outside("obsidian.append"));
      // Refused before anything could be written, such as for a name that two notes have.
      await expect(ask(failed("pre_dispatch_blocked"))).resolves.toBeUndefined();
    }
  });

  it("counts a chat that is too long to look through", async () => {
    await expect(
      sourcesIn((storage) => {
        for (let index = 0; index < 200; index += 1) storage.chatToolRuns.create(call("time.now"));
      }),
    ).resolves.toEqual(outside("earlier reply"));
  });

  it("only passes on what earlier results say about themselves for other tools", async () => {
    const mail = { sourceType: "text", sourceRef: "gmail:1", trustLevel: "untrusted_external" } as const;
    const fill = (storage: Storage) => storage.chatToolRuns.create(call("browser.navigate"));
    const turn = { parentDelegationStepId: "step" };
    await expect(
      sourcesIn(fill, { toolName: "docs.search", turn, calls: [call("http.get")] }),
    ).resolves.toBeUndefined();
    const calls = [{ ...call("gmail.read"), result: { sourceAttribution: [mail] } }];
    for (const toolName of ["docs.search", "obsidian.append"]) {
      await expect(sourcesIn(fill, { toolName, turn, calls })).resolves.toEqual([mail]);
    }
  });
});
