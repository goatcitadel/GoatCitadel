import { describe, expect, it, vi } from "vitest";
import {
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  renderTriggeredCronPrompt,
  type ChatCompletionResponse,
  type ChatWebMode,
  type ToolInvokeResult,
} from "@goatcitadel/contracts";
import { ChatTurnAgentRunner } from "./chat-turn-agent-runner.js";
import { createMockStorage, createToolCatalog } from "./chat-turn-agent-runner-test-fixtures.js";
import { resolveChatNormalizationProfile } from "./chat-turn-execution-profile.js";

const DAILY_REPORT =
  "Build my daily operations report: unread email, today's calendar, what you remember about my weekly goals, the project workspace's git status, and the files in the project's reports folder";

const PRIVATE_REQUESTS = [
  DAILY_REPORT,
  "Summarize today's unread email.",
  "What's on my calendar today?",
  "Do I have any meetings today?",
  "Show me the latest emails from Dana about the stock price dispute",
  "Check my inbox for price changes, shipping news, and refunds today",
  "Check my inbox for messages about:\n- the latest news about Project Falcon",
  "What do you remember about my goals for today?",
  "List the latest files in my reports folder",
  "Summarize today's commits in the repo",
  "Which files changed today?",
  "Open README.md and tell me the latest version listed",
  "Rewrite this email to be friendlier: Hi Dana, today the price of the contract went up.",
];

interface SeedCase {
  content: string;
  webMode?: ChatWebMode;
  scheduled?: boolean;
  history?: string[];
  explicitQuickWeb?: boolean;
  /** Collects any Amazon search and listing plan the runner sends for approval. */
  amazonPlans?: unknown[];
}

/** Runs one turn whose model never asks for a tool, so every browser.search is the runner's own. */
async function runTurn({
  content,
  webMode = "auto",
  scheduled,
  history = [],
  explicitQuickWeb,
  amazonPlans,
}: SeedCase) {
  const createChatCompletion = vi.fn(
    async (): Promise<ChatCompletionResponse> => ({
      model: "glm-5",
      choices: [{ index: 0, message: { role: "assistant", content: "Here is the answer you asked for." } }],
    }),
  );
  const queries: string[] = [];
  const invokeTool = vi.fn(async (request: { toolName: string; args: Record<string, unknown> }) => {
    if (request.toolName === "browser.search") queries.push(String(request.args.query));
    // One result, because an empty list makes the runner retry the same query on other engines.
    const results = [{ title: "Result", url: "https://example.test/result", snippet: "A useful public result." }];
    return { outcome: "executed", result: { results } } as unknown as ToolInvokeResult;
  });
  const runner = new ChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () =>
      createToolCatalog(["browser.search", "memory.search", "fs.list", ...(amazonPlans ? ["browser.navigate"] : [])]),
    createChatCompletion,
    invokeTool: invokeTool as never,
    ...(amazonPlans
      ? {
          inspectToolAccess: async () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
          requestChatToolBatchApproval: (async (request: { args: unknown }) => {
            amazonPlans.push(request.args);
            return { approvalId: "amazon-plan", status: "pending" };
          }) as never,
        }
      : {}),
  });
  await runner.run({
    sessionId: "session-search-privacy",
    turnId: "turn-search-privacy",
    userMessageId: "msg-search-privacy",
    ...(amazonPlans ? { canonicalDurableRunId: "durable-search-privacy", workspaceId: "default" } : {}),
    content,
    mode: "chat",
    providerId: "glm",
    model: "glm-5",
    webMode,
    memoryMode: "off",
    thinkingLevel: "standard",
    speedMode: "standard",
    subagentPolicy: "off",
    toolAutonomy: "safe_auto",
    normalizationProfile: explicitQuickWeb
      ? "quick_web"
      : resolveChatNormalizationProfile({ request: { content, webMode } }),
    ...(scheduled ? { permissionProfileId: SCHEDULED_TURN_PERMISSION_PROFILE_ID } : {}),
    historyMessages: [...history, content].map((text) => ({ role: "user" as const, content: text })),
  });
  return { queries, createChatCompletion };
}

describe("automatic web search privacy", () => {
  describe.each([
    { turn: "ordinary", scheduled: false },
    { turn: "scheduled", scheduled: true },
  ])("$turn turns", ({ scheduled }) => {
    it.each(PRIVATE_REQUESTS)("leaves a private request to the model: %s", async (content) => {
      const { queries, createChatCompletion } = await runTurn({ content, scheduled });

      expect(queries).toEqual([]);
      expect(createChatCompletion).toHaveBeenCalled();
    });

    it.each([
      ["What are the latest news headlines today?", /news headlines/i],
      ["What's the weather in Denver today?", /weather in Denver/i],
      ["What's the current price of bitcoin?", /price of bitcoin/i],
      ["What is the latest version of Node.js?", /latest version of Node\.js/i],
    ])("still searches first for a public request: %s", async (content, expected) => {
      const { queries } = await runTurn({ content, scheduled });

      expect(queries).toHaveLength(1);
      expect(queries[0]).toMatch(expected);
    });

    it.each([
      ["Summarize my unread email and get today's weather in Denver.", /weather in Denver/i, /email|unread/i],
      [
        "Morning brief: today's calendar, what you remember about Project Falcon, and the latest AI news",
        /latest AI news/i,
        /calendar|remember|falcon/i,
      ],
      [
        "Check my inbox for anything from Dana. Then tell me the latest version of Node.js.",
        /latest version of Node\.js/i,
        /inbox|dana/i,
      ],
      ["Send the top AI news today to my inbox", /top AI news/i, /inbox/i],
    ])("searches only the public part of a mixed request: %s", async (content, expected, forbidden) => {
      const { queries } = await runTurn({ content, scheduled });

      expect(queries).toHaveLength(1);
      expect(queries[0]).toMatch(expected);
      expect(queries[0]).not.toMatch(forbidden);
    });
  });

  it.each(["Summarize my unread email from Dana.", DAILY_REPORT])(
    "does not open a Deep turn with a private search: %s",
    async (content) => {
      expect((await runTurn({ content, webMode: "deep" })).queries).toEqual([]);
    },
  );

  it("does not prefetch private text when the client chose the quick web profile", async () => {
    const content = "Summarize today's unread email from Dana";

    expect((await runTurn({ content, webMode: "quick", explicitQuickWeb: true })).queries).toEqual([]);
  });

  it("keeps inbound trigger data out of automatic searches", async () => {
    const source = {
      eventType: "trigger.mail",
      quotedFields: JSON.stringify({ subject: "Acme merger", body: "The latest news today: the price of Acme is 12." }),
    } as Parameters<typeof renderTriggeredCronPrompt>[1];
    const triage = renderTriggeredCronPrompt("Decide whether this needs a reply.", source);
    const weather = renderTriggeredCronPrompt("Get today's weather in Denver.", source);
    expect(triage).toContain("Acme merger");

    expect((await runTurn({ content: triage, scheduled: true })).queries).toEqual([]);
    const { queries } = await runTurn({ content: weather, scheduled: true });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/weather in Denver/i);
    expect(queries[0]).not.toMatch(/acme/i);
  });

  it("does not start an Amazon lookup from the private part of a mixed request", async () => {
    const amazonPlans: unknown[] = [];
    const { queries } = await runTurn({
      content: "Check my inbox for the toy Dana asked me to find on Amazon, then get today's weather in Denver.",
      amazonPlans,
    });

    expect(amazonPlans).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/weather in Denver/i);
    expect(queries[0]).not.toMatch(/amazon|dana|toy/i);
  });

  it("does not reuse an earlier private request as the query for a vague follow-up", async () => {
    const { queries } = await runTurn({
      content: "Search online again",
      webMode: "deep",
      history: ["Summarize today's unread email from Dana"],
    });

    expect(queries.join(" ")).not.toMatch(/dana|email/i);
  });
});
