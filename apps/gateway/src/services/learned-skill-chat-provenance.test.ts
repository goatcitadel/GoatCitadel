import { describe, expect, it } from "vitest";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  LEARNED_SKILL_MAX_CHAT_TURNS,
  readLearnedSkillChatProvenance,
  type LearnedSkillChatStorage,
} from "./learned-skill-chat-provenance.js";

type Trace = Awaited<ReturnType<AsyncStorage["chatTurnTraces"]["listLineageFrom"]>>[number];
type Message = Awaited<ReturnType<AsyncStorage["chatMessages"]["list"]>>[number];
type ToolRun = NonNullable<Awaited<ReturnType<AsyncStorage["chatToolRuns"]["readCompleteByTurn"]>>>[number];

interface Chat {
  kind: string;
  origin: string;
  workspaceId: string;
  lifecycleStatus: string;
  traces: Trace[];
  messages: Message[];
  messageCount?: number;
  toolRuns: Record<string, ToolRun[] | undefined>;
  citations: Record<string, Array<{ sourceType: string; sourceRef: string }>>;
  citationsCount?: number;
  admittedSkills: string[];
  withoutManifest: string[];
  runMetadata: Record<string, unknown>;
  knowledge: unknown[];
  externalSessions: unknown[];
}

const at = (turn: number, second = 0) => new Date(Date.UTC(2026, 11, 8, 12, turn, second)).toISOString();

/** Three talk-only turns; the last is the source. */
function talkOnlyChat(): Chat {
  const turns = [1, 2, 3];
  return {
    kind: "dm",
    origin: "operator",
    workspaceId: "default",
    lifecycleStatus: "active",
    traces: turns.map(
      (turn) =>
        ({
          turnId: `turn-${turn}`,
          sessionId: "chat",
          userMessageId: `u${turn}`,
          assistantMessageId: `a${turn}`,
          ...(turn > 1 ? { parentTurnId: `turn-${turn - 1}` } : {}),
          status: "completed",
          memoryMode: "auto",
          startedAt: at(turn),
          finishedAt: at(turn, 30),
          completion: { status: "complete", providerCallCount: 1, repaired: false },
          citations: [],
          toolRuns: [],
          routing: { effectiveProviderId: "anthropic", effectiveModel: "claude-opus-5-5" },
          durable: { runId: `run-${turn}` },
        }) as unknown as Trace,
    ),
    messages: turns.flatMap((turn) => [
      {
        messageId: `u${turn}`,
        sessionId: "chat",
        role: "user",
        actorType: "user",
        actorId: "operator",
        sourceAuthority: "operator",
        content: "Write the weekly report from these notes.",
        timestamp: at(turn),
      } as Message,
      {
        messageId: `a${turn}`,
        sessionId: "chat",
        role: "assistant",
        actorType: "agent",
        actorId: "agent",
        sourceAuthority: "agent_proposed",
        content: "Here it is.",
        timestamp: at(turn, 30),
      } as Message,
    ]),
    toolRuns: { "turn-1": [], "turn-2": [], "turn-3": [] },
    citations: {},
    admittedSkills: [],
    withoutManifest: [],
    runMetadata: {},
    knowledge: [],
    externalSessions: [],
  };
}

function storageFor(chat: Chat): LearnedSkillChatStorage {
  const fake = {
    sessions: { listBySessionIds: async () => new Map([["chat", { sessionId: "chat", kind: chat.kind }]]) },
    chatSessionMeta: {
      get: async () => ({
        sessionId: "chat",
        workspaceId: chat.workspaceId,
        origin: chat.origin,
        lifecycleStatus: chat.lifecycleStatus,
      }),
    },
    chatTurnTraces: {
      listLineageFrom: async (_session: string, start: string, limit: number) => {
        const lineage: Trace[] = [];
        let next = chat.traces.find((trace) => trace.turnId === start);
        while (next && lineage.length < limit) {
          lineage.push(next);
          const parent: string | undefined = next.parentTurnId;
          next = chat.traces.find((trace) => trace.turnId === parent);
        }
        return lineage;
      },
    },
    chatMessages: {
      countBySession: async () => chat.messageCount ?? chat.messages.length,
      list: async () => chat.messages,
      listByMessageIds: async (ids: string[]) =>
        new Map(chat.messages.filter((item) => ids.includes(item.messageId)).map((item) => [item.messageId, item])),
    },
    chatToolRuns: { readCompleteByTurn: async (turnId: string) => chat.toolRuns[turnId] },
    contextManifests: {
      maybeGetDetailByTurn: async (turnId: string) =>
        chat.withoutManifest.includes(turnId)
          ? undefined
          : {
              manifest: { turnId, sessionId: "chat" },
              entries: [
                {
                  kind: "system_message",
                  metadata: { admittedSkills: chat.admittedSkills.map((skillId) => ({ skillId })) },
                },
                {
                  kind: "memory_context",
                  metadata: {
                    citationsCount: chat.citationsCount ?? chat.citations[turnId]?.length ?? 0,
                    sourceCitations: chat.citations[turnId] ?? [],
                  },
                },
              ],
            },
    },
    durableRuns: {
      getRunsByIds: async (ids: string[]) =>
        new Map(ids.map((runId) => [runId, { runId, metadata: chat.runMetadata[runId] ?? {} }])),
    },
    chatThreadKnowledgeAttachments: { listBySession: async () => chat.knowledge },
    externalSessionAttachments: { listBySession: async () => chat.externalSessions },
  };
  return fake as unknown as LearnedSkillChatStorage;
}

const read = (chat: Chat, turnId = "turn-3") =>
  readLearnedSkillChatProvenance(storageFor(chat), { workspaceId: "default", sessionId: "chat", turnId });

function withTrace(chat: Chat, turn: number, patch: Partial<Trace>): Chat {
  return {
    ...chat,
    traces: chat.traces.map((trace) => (trace.turnId === `turn-${turn}` ? { ...trace, ...patch } : trace)),
  };
}

function withMessage(chat: Chat, messageId: string, patch: Partial<Message>): Chat {
  return {
    ...chat,
    messages: chat.messages.map((item) => (item.messageId === messageId ? { ...item, ...patch } : item)),
  };
}

function withTool(chat: Chat, turn: number, toolName: string, result: Record<string, unknown> = {}): Chat {
  const run = {
    toolRunId: `tool-${turn}`,
    turnId: `turn-${turn}`,
    sessionId: "chat",
    toolName,
    status: "executed",
    result,
  };
  return { ...chat, toolRuns: { ...chat.toolRuns, [`turn-${turn}`]: [run as unknown as ToolRun] } };
}

describe("learned skill chat provenance", () => {
  it("accepts a talk-only private chat", async () => {
    expect(await read(talkOnlyChat())).toEqual({
      privateOperatorChat: true,
      unattendedSource: false,
      outsideContent: false,
    });
  });

  it.each([
    "time.now",
    "session.status",
    "fs.write",
    "artifacts.create",
    "documents.create",
    "presentations.create",
    "project.files.save",
    "capabilities.search",
    "capabilities.describe",
  ])("accepts a chat that only used %s", async (toolName) => {
    expect((await read(withTool(talkOnlyChat(), 3, toolName))).outsideContent).toBe(false);
  });

  it("accepts memory and this chat's own transcript as context", async () => {
    const chat = talkOnlyChat();
    chat.citations["turn-3"] = [
      { sourceType: "memory_item", sourceRef: "memory-1" },
      { sourceType: "memory_learning", sourceRef: "learning-1" },
      { sourceType: "transcript", sourceRef: "u2" },
    ];
    expect((await read(chat)).outsideContent).toBe(false);
  });

  it("accepts built-in skills and the workspace's own", async () => {
    const chat = { ...talkOnlyChat(), admittedSkills: ["bundled:documents", "extra:reviewed-0123456789ab"] };
    expect((await read(chat)).outsideContent).toBe(false);
  });

  it("reports outside content when an answer from a retried branch was recalled", async () => {
    const chat = talkOnlyChat();
    const sibling = { ...chat.traces[1]!, turnId: "turn-2b", userMessageId: "u2b", assistantMessageId: "a2b" };
    const branched = {
      ...chat,
      traces: [...chat.traces, sibling],
      messages: [
        ...chat.messages,
        { ...chat.messages[2]!, messageId: "u2b" },
        { ...chat.messages[3]!, messageId: "a2b", content: "From a web page." },
      ],
      citations: { "turn-3": [{ sourceType: "transcript", sourceRef: "a2b" }] },
    };
    expect((await read(branched)).outsideContent).toBe(true);
    expect((await read({ ...branched, citations: {} })).outsideContent).toBe(false);
  });

  it.each<[string, Trace["routing"]]>([
    ["a Perplexity model", { effectiveProviderId: "perplexity", effectiveModel: "r1-1776" }],
    ["a search model through another provider", { effectiveModel: "perplexity/sonar-pro" }],
    ["a search preview model", { effectiveModel: "gpt-4o-search-preview" }],
    ["a model with web access added", { effectiveModel: "openai/gpt-4o:online" }],
    ["a fallback that searches", { effectiveModel: "claude-opus-5-5", fallbackModel: "sonar" }],
    ["a model that isn't recorded", {}],
  ])("reports outside content for %s", async (_name, routing) => {
    expect((await read(withTrace(talkOnlyChat(), 2, { routing }))).outsideContent).toBe(true);
  });

  const outside: Array<[string, (chat: Chat) => Chat]> = [
    ["a web page in the source turn", (chat) => withTool(chat, 3, "http.get")],
    ["a web page two turns before the source", (chat) => withTool(chat, 1, "browser.navigate")],
    ["a file it read", (chat) => withTool(chat, 2, "fs.read")],
    ["a tool this list has never heard of", (chat) => withTool(chat, 2, "mcp.invoke")],
    [
      "an allowed tool whose result says it carries outside content",
      (chat) => withTool(chat, 2, "artifacts.create", { output: { contentTrust: "untrusted_external" } }),
    ],
    [
      "an allowed tool attributed to a mixed source",
      (chat) => withTool(chat, 2, "artifacts.create", { sourceAttribution: [{ trustLevel: "mixed_untrusted" }] }),
    ],
    [
      "an attachment",
      (chat) =>
        withMessage(chat, "u1", {
          attachments: [{ attachmentId: "file", fileName: "notes.pdf", mimeType: "application/pdf", sizeBytes: 1 }],
        }),
    ],
    [
      "an image part",
      (chat) => withMessage(chat, "u2", { parts: [{ type: "image_ref", attachmentId: "image" }] as Message["parts"] }),
    ],
    [
      "a web citation",
      (chat) => withTrace(chat, 2, { citations: [{ citationId: "c", url: "https://example.com", sourceType: "web" }] }),
    ],
    ["an unlabelled citation", (chat) => withTrace(chat, 2, { citations: [{ citationId: "c", url: "x" }] })],
    ["a Code Mode run", (chat) => withTrace(chat, 2, { codeModeRunId: "code" })],
    [
      "delegated work",
      (chat) =>
        withTrace(chat, 2, { routing: { confirmedDelegation: { runId: "r", proposalId: "p", waiting: false } } }),
    ],
    ["orchestrated work", (chat) => withTrace(chat, 2, { orchestration: { runId: "r" } as Trace["orchestration"] })],
    [
      "routed context",
      (chat) => withTrace(chat, 2, { routing: { routedContext: {} as Trace["routing"]["routedContext"] } }),
    ],
    [
      "a turn copied from another chat",
      (chat) => withTrace(chat, 1, { routing: { forkImport: {} as Trace["routing"]["forkImport"] } }),
    ],
    ["recalled file text", (chat) => ({ ...chat, citations: { "turn-1": [{ sourceType: "file", sourceRef: "f" }] } })],
    [
      "a recalled knowledge chunk",
      (chat) => ({ ...chat, citations: { "turn-1": [{ sourceType: "knowledge_chunk", sourceRef: "k" }] } }),
    ],
    [
      "another chat's transcript",
      (chat) => ({ ...chat, citations: { "turn-1": [{ sourceType: "transcript", sourceRef: "other-chat" }] } }),
    ],
    ["more recalled sources than were recorded", (chat) => ({ ...chat, citationsCount: 41 })],
    ["instructions from an installed skill", (chat) => ({ ...chat, admittedSkills: ["extra:someone-elses"] })],
    ["knowledge attached to the chat", (chat) => ({ ...chat, knowledge: [{}] })],
    ["an imported session attached to the chat", (chat) => ({ ...chat, externalSessions: [{}] })],
    ["a tool record it can't read", (chat) => ({ ...chat, toolRuns: { ...chat.toolRuns, "turn-2": undefined } })],
    ["no record of what the model was given", (chat) => ({ ...chat, withoutManifest: ["turn-2"] })],
    ["an earlier turn that is gone", (chat) => ({ ...chat, traces: chat.traces.filter((t) => t.turnId !== "turn-1") })],
    ["more messages than it reads", (chat) => ({ ...chat, messageCount: 100_000 })],
  ];
  it.each(outside)("reports outside content for %s", async (_name, change) => {
    expect((await read(change(talkOnlyChat()))).outsideContent).toBe(true);
  });

  it("reports outside content for a chat longer than it reads", async () => {
    const chat = talkOnlyChat();
    const template = chat.traces[0]!;
    const traces = Array.from({ length: LEARNED_SKILL_MAX_CHAT_TURNS + 1 }, (_, index) => ({
      ...template,
      turnId: `long-${index}`,
      ...(index > 0 ? { parentTurnId: `long-${index - 1}` } : {}),
    }));
    const toolRuns = Object.fromEntries(traces.map((trace) => [trace.turnId, []]));
    const facts = await read({ ...chat, traces, toolRuns }, `long-${LEARNED_SKILL_MAX_CHAT_TURNS}`);
    expect(facts.outsideContent).toBe(true);
  });

  it("ignores what reached the chat after the source turn", async () => {
    const chat = withTool(talkOnlyChat(), 3, "http.get");
    const later = withMessage(chat, "u3", {
      attachments: [{ attachmentId: "file", fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 1 }],
    });
    expect((await read(later, "turn-2")).outsideContent).toBe(false);
  });

  it.each<[string, (chat: Chat) => Chat]>([
    ["a scheduled message", (chat) => withMessage(chat, "u1", { sourceAuthority: "trusted_lifecycle" })],
    ["a channel message", (chat) => withMessage(chat, "u2", { sourceAuthority: "external_channel" })],
    ["a missing message", (chat) => ({ ...chat, messages: chat.messages.filter((m) => m.messageId !== "u1") })],
    ["an autonomous run", (chat) => ({ ...chat, runMetadata: { "run-1": { autonomousAdmission: {} } } })],
    ["a proactive run", (chat) => withTrace(chat, 2, { proactive: { runId: "proactive" } })],
  ])("reports an unattended source for %s", async (_name, change) => {
    expect((await read(change(talkOnlyChat()))).unattendedSource).toBe(true);
  });

  it.each<[string, Partial<Chat>]>([
    ["a group", { kind: "group" }],
    ["a chat another system started", { origin: "system" }],
    ["another workspace's chat", { workspaceId: "other" }],
    ["an archived chat", { lifecycleStatus: "archived" }],
  ])("does not treat %s as the operator's private chat", async (_name, change) => {
    expect((await read({ ...talkOnlyChat(), ...change })).privateOperatorChat).toBe(false);
  });

  it("does not treat a turn with memory off as a private source to learn from", async () => {
    expect((await read(withTrace(talkOnlyChat(), 3, { memoryMode: "off" }))).privateOperatorChat).toBe(false);
  });

  it("reports every unsafe value when the source turn is gone", async () => {
    expect(await read(talkOnlyChat(), "missing")).toEqual({
      privateOperatorChat: false,
      unattendedSource: true,
      outsideContent: true,
    });
  });
});
