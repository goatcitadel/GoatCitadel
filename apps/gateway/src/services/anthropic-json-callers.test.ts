import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest, ChatCompletionRequest, ModelUsageAttributionContext } from "@goatcitadel/contracts";
import { FAKE_ANTHROPIC_MODEL, startFakeAnthropicApi, type FakeAnthropicApi } from "../test/fake-anthropic-api.js";
import { ApprovalExplainerService } from "./approval-explainer-service.js";
import { ProviderAdapterRegistry } from "./assembly-service.js";
import { BackgroundReviewService } from "./background-review-service.js";
import { runChatAnswerReview } from "./chat-answer-review.js";
import { planDeNovoActions } from "./chat-proactive-denovo-planner.js";
import { CommitmentClassifierService } from "./gateway/commitment-classifier-service.js";
import { ImprovementService } from "./improvement-service.js";
import type { LlmService } from "./llm-service.js";
import { MemoryConsolidationService } from "./memory-consolidation-service.js";

const ROUTE = { providerId: "anthropic", model: FAKE_ANTHROPIC_MODEL };
const NOW = "2026-06-22T09:00:00.000Z";
const APPROVAL: ApprovalRequest = {
  approvalId: "ap-1",
  kind: "shell.exec",
  riskLevel: "danger",
  status: "pending",
  payload: { command: "dir" },
  preview: { command: "dir" },
  createdAt: NOW,
  explanationStatus: "not_requested",
};

interface HelperCall {
  name: string;
  /** Low for a short call with a deadline; Claude Sonnet 5.5's own high where the quality of the answer is the point. */
  effort: "low" | "high";
  json: unknown;
  /** Makes the call the way its service does and returns what the service took from the answer. */
  run(llm: LlmService): Promise<unknown>;
  read: unknown;
  unreadable: unknown;
}

function callThrough(llm: LlmService) {
  return (request: ChatCompletionRequest, attribution: ModelUsageAttributionContext) =>
    llm.chatCompletions(request, attribution);
}

function backgroundReview(llm: LlmService): BackgroundReviewService {
  return new BackgroundReviewService({
    createChatCompletion: callThrough(llm),
    resolveModelRoute: async () => ({ ...ROUTE, apiStyle: llm.resolveExecutionApiStyle(ROUTE.providerId) }),
  });
}

const HELPER_CALLS: HelperCall[] = [
  {
    name: "the explanation of an approval",
    effort: "low",
    json: { summary: "Lists a folder.", riskExplanation: "Shows file names.", saferAlternative: "Use your workspace." },
    run: async (llm) => {
      const setExplanation = vi.fn();
      const setExplanationFailed = vi.fn();
      const service = new ApprovalExplainerService(
        {
          approvals: { markExplanationPending: () => true, setExplanation, setExplanationFailed },
          approvalEvents: { append: vi.fn() },
        } as never,
        llm,
        { enabled: true, mode: "async", minRiskLevel: "caution", timeoutMs: 5_000, maxPayloadChars: 4_000 },
        vi.fn(),
      );
      await service.explainApproval(APPROVAL);
      return { summary: setExplanation.mock.calls[0]?.[1].summary, failure: setExplanationFailed.mock.calls[0]?.[1] };
    },
    read: { summary: "Lists a folder.", failure: undefined },
    unreadable: { summary: undefined, failure: "approval explainer returned non-JSON content" },
  },
  {
    name: "a structured Assembly answer",
    effort: "high",
    json: { abstract: "Split the runtime in two steps." },
    run: async (llm) => {
      const result = await new ProviderAdapterRegistry(callThrough(llm)).invokeStructured({
        participant: { participantId: "p1", ...ROUTE },
        problem: {
          runId: "run-1",
          domain: "architecture",
          title: "Runtime decomposition",
          originalPrompt: "Split the runtime.",
          normalizedStatement: "Split the runtime.",
          objectives: [],
          constraints: [],
          evaluationCriteria: [],
          contextRefs: [],
          createdAt: NOW,
        },
        stage: "A1_submit",
        instructions: "Propose a change.",
        schemaLabel: "ModelProposal",
        fallbackPayload: { abstract: "fallback" },
        attribution: {},
      });
      return result.payload;
    },
    read: { abstract: "Split the runtime in two steps." },
    unreadable: { abstract: "fallback" },
  },
  {
    name: "the facts a background review learns",
    effort: "low",
    json: { facts: [{ kind: "preference", content: "Prefers concise answers", confidence: 0.9 }] },
    run: (llm) => backgroundReview(llm).extractMemoryFacts("User: Please keep it short."),
    read: [{ kind: "preference", content: "Prefers concise answers", confidence: 0.9 }],
    unreadable: [],
  },
  {
    name: "the skill a background review suggests",
    effort: "low",
    json: { shouldAuthor: true, summary: "Summarise the weekly report." },
    run: (llm) => backgroundReview(llm).suggestSkill("User: Summarise the weekly report again."),
    read: { shouldAuthor: true, summary: "Summarise the weekly report." },
    unreadable: { shouldAuthor: false },
  },
  {
    name: "the review of a Chat answer",
    effort: "high",
    json: { verdict: "pass", issues: [] },
    run: async (llm) => {
      const review = await runChatAnswerReview(
        { createChatCompletion: callThrough(llm) },
        {
          depth: "standard",
          workspaceId: "default",
          sessionId: "session-1",
          turnId: "turn-1",
          ...ROUTE,
          userRequest: "What is the capital of France?",
          answer: "Paris.",
          toolRuns: [],
          citations: [],
        },
      );
      return review.outcome;
    },
    read: "passed",
    unreadable: "unavailable",
  },
  {
    name: "a proactive check's own plan",
    effort: "high",
    json: { confidence: 0.9, reasoning: "Check the time.", actions: [{ kind: "tool", toolName: "time.now" }] },
    run: async (llm) => {
      const plan = await planDeNovoActions(
        {
          commitments: [],
          openTask: { taskId: "task-1", title: "Prepare the report", status: "inbox" } as never,
          recentAssistantText: [],
          nowIso: NOW,
        },
        {
          createChatCompletion: callThrough(llm),
          resolveModelDefaults: () => ROUTE,
          resolveApiStyle: (providerId, model) => llm.resolveExecutionApiStyle(providerId, model),
        },
      );
      return { why: plan.reasoningSummary, tools: plan.actions.map((action) => action.toolName) };
    },
    read: { why: "Check the time.", tools: ["time.now"] },
    unreadable: { why: "De-novo planner output was not valid JSON.", tools: [] },
  },
  {
    name: "the follow-ups found in a turn",
    effort: "low",
    json: {
      commitments: [
        {
          kind: "check_in",
          dueAt: "2026-06-23T09:00:00.000Z",
          confidence: 0.9,
          dedupeKey: "acme-interview",
          suggestedText: "How did the interview go?",
        },
      ],
    },
    run: async (llm) => {
      const service = new CommitmentClassifierService({
        storage: {} as never,
        createChatCompletion: callThrough(llm),
        resolveModelDefaults: async () => ROUTE,
        resolveApiStyle: (providerId, model) => llm.resolveExecutionApiStyle(providerId, model),
        now: () => new Date(NOW),
      });
      const found = await service.classifyTurnForCommitments({
        sessionId: "session-1",
        workspaceId: "default",
        userText: "I have an interview at Acme tomorrow.",
        assistantText: "Good luck!",
      });
      return found.map((item) => item.dedupeKey);
    },
    read: ["acme-interview"],
    unreadable: [],
  },
  {
    name: "the grade of a replayed decision",
    effort: "high",
    json: { correctnessLikelihood: 0.9, missedToolProbability: 0.1, betterResponsePotential: 0.2, rationale: "Fine." },
    run: async (llm) => {
      const service = new ImprovementService(
        { storage: {} } as never,
        { createChatCompletion: callThrough(llm), getPromptRunnerModelDefaults: () => ROUTE } as never,
      ) as unknown as { judgeDecisionReplayCandidate(...input: unknown[]): Promise<unknown> };
      return service.judgeDecisionReplayCandidate(
        "run-1",
        { decisionType: "chat_turn", status: "completed", occurredAt: NOW },
        { inputExcerpt: "What time is it?", outputExcerpt: "Nine o'clock." },
        {},
      );
    },
    read: { correctnessLikelihood: 0.9, missedToolProbability: 0.1, betterResponsePotential: 0.2, rationale: "Fine." },
    unreadable: undefined,
  },
  {
    name: "the lessons kept from finished chats",
    effort: "low",
    json: [{ type: "repo_fact", insight: "Sync scripts read the bucket region from terraform.", confidence: 0.8 }],
    run: async (llm) => {
      const proposeTraceMemoryCandidate = vi.fn(async () => ({ candidateId: "c1" }) as never);
      const text =
        "The sync failed because the bucket region moved, so the script now reads it from terraform. ".repeat(4);
      const event = (role: "user" | "assistant") => ({
        eventId: `t1-${role}`,
        actionId: `a-${role}`,
        idempotencyKey: `k-${role}`,
        sessionId: "s1",
        sessionKey: "s1",
        timestamp: NOW,
        type: `message.${role}`,
        actorType: role === "user" ? "user" : "agent",
        actorId: role,
        payload: { message: { role, content: text } },
      });
      await new MemoryConsolidationService({
        isFeatureEnabled: async (flag: string) => flag !== "autonomyV1Disabled",
        listCompletedTracePage: async () => [
          {
            turnId: "t1",
            sessionId: "s1",
            userMessageId: "t1-user",
            assistantMessageId: "t1-assistant",
            status: "completed",
            memoryMode: "auto",
            completion: { status: "complete", repaired: false, providerCallCount: 1 },
            startedAt: NOW,
          },
        ],
        readTranscriptOrEmpty: async () => [event("user"), event("assistant")],
        createChatCompletion: callThrough(llm),
        resolveModelDefaults: async () => ROUTE,
        proposeTraceMemoryCandidate,
        listExistingInsightsForDedup: async () => [],
        publishRealtime: async () => undefined,
        now: () => new Date("2026-06-23T10:00:00.000Z"),
        listWorkspaceIds: async () => ["default"],
        resolveEligibleSourceSession: async () => ({ workspaceId: "default" }),
        readProgress: async () => ({ revision: 0, cursor: { finishedAt: "2026-06-20T00:00:00.000Z", turnId: "" } }),
        claimProgress: async (_workspaceId: string, revision: number, leaseOwner: string) => ({
          revision: revision + 1,
          leaseOwner,
        }),
        commitProgress: async () => undefined,
      } as never).runConsolidation();
      return proposeTraceMemoryCandidate.mock.calls.length;
    },
    read: 1,
    unreadable: 0,
  },
];

describe.each(HELPER_CALLS)(
  "$name, asked of Claude on the Anthropic API",
  ({ effort, json, run, read, unreadable }) => {
    let api: FakeAnthropicApi | undefined;

    afterEach(async () => {
      await api?.close();
      api = undefined;
    });

    it.each([
      ["on its own", JSON.stringify(json)],
      ["in a code fence", `\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\``],
      ["between two sentences", `Here is the JSON you asked for:\n\n${JSON.stringify(json)}\n\nI kept it short.`],
    ])("reads the JSON %s", async (_label, answer) => {
      api = await startFakeAnthropicApi(answer);
      expect(await run(api.llm)).toEqual(read);
      expect(api.requests).toMatchObject([{ output_config: { effort } }]);
    });

    it.each([
      ["no JSON", "I'm sorry, I can't help with that."],
      ["JSON that was cut off", JSON.stringify(json).slice(0, -6)],
    ])("still takes an answer with %s as unusable", async (_label, answer) => {
      api = await startFakeAnthropicApi(answer);
      expect(await run(api.llm)).toEqual(unreadable);
      // The answer was refused, not the request.
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]).not.toHaveProperty("temperature");
    });
  },
);
