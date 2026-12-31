import { describe, expect, it, vi } from "vitest";
import type { ChatToolRunRecord, ChatTurnFailureRecord } from "@goatcitadel/contracts";
import {
  applyPromptLabExplicitToolBudget,
  applyPromptLabHarnessBudget,
  buildTurnBudgetExceededFallbackMessage,
  buildTurnBudgetExceededReason,
  buildUserSafeFailureMessage,
  ChatTurnBudgetExceededError,
  createTurnBudgetDeadline,
  defaultThinkingTokens,
  ensureChatTurnBudgetRemaining,
  extendTurnBudgetForExecutedBrowserTool,
  isExpensiveChatTool,
  minimumRemainingBudgetForToolStart,
  resolveChatExecutionBudget,
  hasRepositoryReviewIntent,
  CHAT_COMPLETION_TIMEOUT_MS_BY_MODE,
  CHAT_TURN_BUDGET_MS_BY_MODE,
  toolRunBudgetCostForToolCall,
  type ResolveChatExecutionBudgetInput,
  shouldExtendTurnBudgetForBrowserExecution,
  shouldUseConstrainedLocalAgentProfile,
} from "./chat-agent-budget.js";
import { codexSignInProblem } from "./openai-codex-sign-in-problem.js";

describe("chat-agent-budget", () => {
  it("gives explicit repository audits bounded capacity while retaining quick, harness, and local-model limits", () => {
    expect(
      hasRepositoryReviewIntent("Read-only UI/UX audit of F:\\code\\personal-ai; inspect three user journeys."),
    ).toBe(true);
    expect(hasRepositoryReviewIntent("Review the source code in this repository.")).toBe(true);
    expect(hasRepositoryReviewIntent("Look at the response; it's not good.")).toBe(false);
    expect(hasRepositoryReviewIntent("Review nearby restaurant websites.")).toBe(false);
    expect(hasRepositoryReviewIntent("Review C:\\documents\\report.pdf.")).toBe(false);
    const input = { mode: "chat", webMode: "auto", thinkingLevel: "standard", repoReviewIntent: true } as const;
    expect(resolveChatExecutionBudget(input)).toMatchObject({
      profile: "repo_review",
      maxToolLoops: 8,
      maxToolRunsPerTurn: 20,
      turnBudgetMs: 480000,
      loopLimitBehavior: "checkpoint_continue",
    });
    expect(resolveChatExecutionBudget({ ...input, webMode: "off" })).toMatchObject({
      profile: "repo_review",
      searchMaxResults: 0,
    });
    expect(resolveChatExecutionBudget({ ...input, repoReviewIntent: false })).toMatchObject({
      profile: "default",
      maxToolRunsPerTurn: 7,
    });
    expect(resolveChatExecutionBudget({ ...input, executionProfile: "quick_web" })).toMatchObject({
      profile: "quick_web",
      maxToolRunsPerTurn: 2,
    });
    expect(resolveChatExecutionBudget({ ...input, webMode: "quick" })).toMatchObject({
      profile: "quick",
      maxToolRunsPerTurn: 3,
    });
    expect(resolveChatExecutionBudget({ ...input, promptLabHarness: true }).profile).not.toBe("repo_review");
    expect(
      resolveChatExecutionBudget({ ...input, providerId: "llamacpp", model: "qwen3:8b" }).maxToolRunsPerTurn,
    ).toBeLessThanOrEqual(5);
  });

  it("resolves mode, web, prompt-lab, and constrained local budgets", () => {
    expect(defaultThinkingTokens("off")).toBe(300);
    expect(defaultThinkingTokens("minimal")).toBe(300);
    expect(defaultThinkingTokens("standard")).toBe(900);
    expect(defaultThinkingTokens("extended")).toBe(1800);
    expect(defaultThinkingTokens("deep")).toBe(2600);

    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "deep",
        thinkingLevel: "deep",
      }),
    ).toEqual(
      expect.objectContaining({
        turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.deep,
        completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.deep,
        maxToolLoops: 12,
        loopLimitBehavior: "checkpoint_continue",
        maxToolRunsPerTurn: 24,
        searchMaxResults: 8,
      }),
    );

    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "quick",
        thinkingLevel: "extended",
        executionProfile: "quick_web",
      }),
    ).toEqual(
      expect.objectContaining({
        turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.quickWeb,
        completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.quickWeb,
        maxToolLoops: 1,
        maxToolRunsPerTurn: 2,
        searchMaxResults: 3,
      }),
    );

    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "quick",
        thinkingLevel: "extended",
      }),
    ).toEqual(expect.objectContaining({ maxToolLoops: 2, maxToolRunsPerTurn: 3, searchMaxResults: 4 }));

    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "quick",
        thinkingLevel: "standard",
        webLookupIntent: true,
        artifactIntent: true,
      }),
    ).toEqual(
      expect.objectContaining({
        profile: "research_artifact",
        promotionReason: "explicit_research_artifact",
        turnBudgetMs: 600_000,
        completionTimeoutMs: 300_000,
        maxToolLoops: 8,
        maxToolRunsPerTurn: 16,
        searchMaxResults: 8,
        minSynthesisReserveMs: 30_000,
        expensiveToolMinimumRemainingMs: 45_000,
      }),
    );

    // Deep keeps the research-artifact profile but never gets less breadth than plain Deep.
    const deepArtifact = resolveChatExecutionBudget({
      mode: "chat",
      webMode: "deep",
      thinkingLevel: "standard",
      webLookupIntent: true,
      artifactIntent: true,
    });
    const deepOnly = resolveChatExecutionBudget({ mode: "chat", webMode: "deep", thinkingLevel: "standard" });
    expect(deepArtifact).toEqual(
      expect.objectContaining({
        profile: "research_artifact",
        promotionReason: "explicit_research_artifact",
        turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.deepResearchArtifact,
        completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.deepResearchArtifact,
        maxToolLoops: 14,
        maxToolRunsPerTurn: 32,
        searchMaxResults: 10,
      }),
    );
    expect(deepArtifact.maxToolLoops).toBeGreaterThanOrEqual(deepOnly.maxToolLoops);
    expect(deepArtifact.maxToolRunsPerTurn).toBeGreaterThanOrEqual(deepOnly.maxToolRunsPerTurn);
    expect(deepArtifact.searchMaxResults).toBeGreaterThanOrEqual(deepOnly.searchMaxResults);
    expect(deepArtifact.turnBudgetMs).toBeGreaterThanOrEqual(deepOnly.turnBudgetMs);

    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "off",
        thinkingLevel: "standard",
        webLookupIntent: true,
        artifactIntent: true,
      }),
    ).toEqual(expect.objectContaining({ profile: "off", searchMaxResults: 0 }));

    expect(
      resolveChatExecutionBudget({
        mode: "code",
        webMode: "off",
        thinkingLevel: "standard",
        promptLabExplicitTools: true,
      }),
    ).toEqual(expect.objectContaining({ maxToolLoops: 6, maxToolRunsPerTurn: 12, searchMaxResults: 0 }));

    expect(
      resolveChatExecutionBudget({
        mode: "cowork",
        webMode: "auto",
        thinkingLevel: "standard",
        webLookupIntent: true,
        promptLabHarness: true,
      }),
    ).toEqual(
      expect.objectContaining({
        maxToolLoops: 6,
        loopLimitBehavior: "checkpoint_continue",
        maxToolRunsPerTurn: 8,
        searchMaxResults: 6,
        maxTokens: 2200,
        minSynthesisReserveMs: 30000,
      }),
    );

    expect(
      resolveChatExecutionBudget({
        mode: "cowork",
        webMode: "auto",
        thinkingLevel: "standard",
        webLookupIntent: true,
        researchListIntent: true,
      }),
    ).toEqual(
      expect.objectContaining({
        maxToolLoops: 6,
        loopLimitBehavior: "checkpoint_continue",
        maxToolRunsPerTurn: 48,
        searchMaxResults: 8,
        minSynthesisReserveMs: 15000,
      }),
    );
    expect(
      resolveChatExecutionBudget({
        mode: "cowork",
        webMode: "auto",
        thinkingLevel: "standard",
        webLookupIntent: true,
      }),
    ).toEqual(expect.objectContaining({ maxToolRunsPerTurn: 8, turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.liveData }));

    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "auto",
        thinkingLevel: "standard",
        webLookupIntent: true,
        researchListIntent: true,
      }),
    ).toEqual(
      expect.objectContaining({
        profile: "research_list",
        loopLimitBehavior: "checkpoint_continue",
        maxToolRunsPerTurn: 48,
        searchMaxResults: 8,
      }),
    );

    expect(
      resolveChatExecutionBudget({
        mode: "code",
        webMode: "auto",
        thinkingLevel: "standard",
        providerId: "llamacpp",
        model: "gemma-3",
        promptLabExplicitTools: true,
      }),
    ).toEqual(
      expect.objectContaining({
        maxToolLoops: 4,
        loopLimitBehavior: "terminal",
        maxToolRunsPerTurn: 6,
        maxTokens: 1400,
      }),
    );
  });

  it("uses checkpoint windows for multi-step intent on Chat while preserving compatibility inputs", () => {
    expect(
      resolveChatExecutionBudget({
        mode: "cowork",
        webMode: "quick",
        thinkingLevel: "standard",
      }),
    ).toEqual(expect.objectContaining({ maxToolLoops: 2, loopLimitBehavior: "checkpoint_continue" }));

    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "quick",
        thinkingLevel: "standard",
      }),
    ).toEqual(expect.objectContaining({ maxToolLoops: 2, loopLimitBehavior: "terminal" }));

    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "auto",
        thinkingLevel: "standard",
        artifactIntent: true,
      }),
    ).toEqual(expect.objectContaining({ loopLimitBehavior: "checkpoint_continue" }));

    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "auto",
        thinkingLevel: "standard",
        promptLabHarness: true,
      }),
    ).toEqual(expect.objectContaining({ loopLimitBehavior: "checkpoint_continue" }));

    expect(
      resolveChatExecutionBudget({
        mode: "code",
        webMode: "deep",
        thinkingLevel: "standard",
      }),
    ).toEqual(expect.objectContaining({ maxToolLoops: 12, loopLimitBehavior: "checkpoint_continue" }));
  });

  it("lets every working profile continue while it makes progress, and keeps fast and measured ones fixed", () => {
    const base = { mode: "chat", webMode: "auto", thinkingLevel: "standard" } as const;
    const replyLimits = { maxMinutes: 45, maxToolCalls: null };
    const extended: Array<Partial<ResolveChatExecutionBudgetInput>> = [
      {},
      { webMode: "off" },
      { webMode: "deep" },
      { webLookupIntent: true },
      { repoReviewIntent: true },
      { artifactIntent: true },
      { researchListIntent: true },
    ];
    for (const overrides of extended) {
      expect(resolveChatExecutionBudget({ ...base, ...overrides })).toMatchObject({
        loopLimitBehavior: "checkpoint_continue",
        extension: {},
      });
      expect(resolveChatExecutionBudget({ ...base, ...overrides, replyLimits }).extension).toEqual(replyLimits);
    }
    const fixed: Array<Partial<ResolveChatExecutionBudgetInput>> = [
      { webMode: "quick" },
      { executionProfile: "quick_web" },
      { promptLabHarness: true },
      { promptLabExplicitTools: true },
      { singleWindow: true },
      { webMode: "quick", webLookupIntent: true, artifactIntent: true },
      { providerId: "ollama", model: "qwen3" },
      { providerId: "llamacpp", model: "gemma-3" },
    ];
    for (const overrides of fixed) {
      expect(resolveChatExecutionBudget({ ...base, ...overrides, replyLimits }).extension).toBeUndefined();
    }
  });

  it("keeps the limits a reply started with when the setting changes while it runs", () => {
    const replyLimits = { maxMinutes: 45, maxToolCalls: 5 };
    const base = { mode: "chat", webMode: "auto", thinkingLevel: "standard", replyLimits } as const;
    const chat = resolveChatExecutionBudget(base);
    const coding = resolveChatExecutionBudget({ ...base, executionProfile: "sustained_local_coding" });
    // An approved Settings change updates the running configuration in place.
    Object.assign(replyLimits, { maxMinutes: null, maxToolCalls: null });
    expect(chat.extension).toEqual({ maxMinutes: 45, maxToolCalls: 5 });
    expect(coding.extension).toEqual({ maxMinutes: 45, maxToolCalls: 5 });
  });

  it("gives coding on a local model the user's limits and keeps its windows as they are", () => {
    const coding = {
      mode: "chat",
      webMode: "auto",
      thinkingLevel: "standard",
      providerId: "llamacpp",
      executionProfile: "sustained_local_coding",
    } as const;
    const windows = { turnBudgetMs: 720_000, completionTimeoutMs: 360_000, maxToolLoops: 8, maxToolRunsPerTurn: 12 };
    const replyLimits = { maxMinutes: 45, maxToolCalls: null };
    // A scheduled job can start one too, and it goes on window after window all the same.
    for (const overrides of [{}, { singleWindow: true }]) {
      expect(resolveChatExecutionBudget({ ...coding, ...overrides })).toMatchObject({ ...windows, extension: {} });
      expect(resolveChatExecutionBudget({ ...coding, ...overrides, replyLimits })).toEqual({
        ...resolveChatExecutionBudget({ ...coding, ...overrides }),
        extension: replyLimits,
      });
    }
  });

  it("continues a local model's turn only when its context window is known", () => {
    const input = {
      mode: "chat",
      webMode: "auto",
      thinkingLevel: "standard",
      providerId: "ollama",
      model: "qwen3",
    } as const;
    expect(resolveChatExecutionBudget(input)).toMatchObject({ loopLimitBehavior: "terminal" });
    expect(resolveChatExecutionBudget({ ...input, readContextWindowTokens: () => 32_768 }).extension).toEqual({});
  });

  it("lets a Chat reply run until the model ends it, on every route, mode and thinking level", () => {
    const base = { mode: "chat", webMode: "auto", thinkingLevel: "standard" } as const;
    const local = { providerId: "llamacpp", model: "Qwen4-35B-A3B" } as const;
    for (const overrides of [
      {},
      { webMode: "off" },
      { webMode: "quick" },
      { webMode: "deep" },
      { webLookupIntent: true },
      { repoReviewIntent: true },
      { executionProfile: "quick_web" },
      { executionProfile: "sustained_local_coding" },
      { thinkingLevel: "off" },
      { thinkingLevel: "ultra" },
      { modelOutputTokenLimit: 2048 },
    ] as const) {
      expect(resolveChatExecutionBudget({ ...base, ...overrides }).maxTokens).toBeUndefined();
      expect(resolveChatExecutionBudget({ ...base, ...local, ...overrides }).maxTokens).toBeUndefined();
    }
  });

  it("keeps a reply size for measured runs and for background work whose cost is checked beforehand", () => {
    const base = { mode: "chat", webMode: "auto", thinkingLevel: "standard" } as const;
    expect(resolveChatExecutionBudget({ ...base, promptLabHarness: true }).maxTokens).toBeGreaterThan(0);
    expect(resolveChatExecutionBudget({ ...base, singleWindow: true }).maxTokens).toBe(900);
  });

  it("never gives Deep fewer tool runs than Auto for the same research list", () => {
    const base = { mode: "chat", thinkingLevel: "standard", researchListIntent: true } as const;
    const auto = resolveChatExecutionBudget({ ...base, webMode: "auto" });
    const deep = resolveChatExecutionBudget({ ...base, webMode: "deep" });
    expect(auto.maxToolRunsPerTurn).toBe(48);
    expect(deep.maxToolRunsPerTurn).toBeGreaterThanOrEqual(auto.maxToolRunsPerTurn);
    expect(deep.maxToolRunsPerTurn).toBe(48);
  });

  it("relaxes the constrained-local clamp for Deep", () => {
    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "deep",
        thinkingLevel: "deep",
        providerId: "llamacpp",
      }),
    ).toEqual(expect.objectContaining({ maxToolLoops: 4, maxToolRunsPerTurn: 8 }));
    expect(
      resolveChatExecutionBudget({
        mode: "chat",
        webMode: "auto",
        thinkingLevel: "standard",
        providerId: "llamacpp",
      }),
    ).toEqual(expect.objectContaining({ maxToolLoops: 3, maxToolRunsPerTurn: 5 }));
  });

  it("uses generous-but-bounded per-web-mode turn and completion budgets", () => {
    const THIRTY_MINUTES_MS = 30 * 60 * 1000;
    const cases: { input: ResolveChatExecutionBudgetInput; turnBudgetMs: number; completionTimeoutMs: number }[] = [
      {
        input: { mode: "chat", webMode: "quick", thinkingLevel: "minimal", executionProfile: "quick_web" },
        turnBudgetMs: 20000,
        completionTimeoutMs: 12000,
      },
      {
        input: { mode: "chat", webMode: "quick", thinkingLevel: "standard" },
        turnBudgetMs: 120000,
        completionTimeoutMs: 60000,
      },
      {
        input: { mode: "chat", webMode: "off", thinkingLevel: "standard" },
        turnBudgetMs: 120000,
        completionTimeoutMs: 90000,
      },
      {
        input: { mode: "chat", webMode: "auto", thinkingLevel: "standard", webLookupIntent: true },
        turnBudgetMs: 240000,
        completionTimeoutMs: 150000,
      },
      {
        input: { mode: "chat", webMode: "auto", thinkingLevel: "standard" },
        turnBudgetMs: 240000,
        completionTimeoutMs: 150000,
      },
      {
        input: { mode: "chat", webMode: "deep", thinkingLevel: "deep" },
        turnBudgetMs: 480000,
        completionTimeoutMs: 240000,
      },
      {
        input: { mode: "cowork", webMode: "auto", thinkingLevel: "standard", researchListIntent: true },
        turnBudgetMs: 480000,
        completionTimeoutMs: 240000,
      },
    ];

    for (const testCase of cases) {
      const budget = resolveChatExecutionBudget(testCase.input);
      expect(budget.turnBudgetMs).toBe(testCase.turnBudgetMs);
      expect(budget.completionTimeoutMs).toBe(testCase.completionTimeoutMs);
      expect(Number.isFinite(budget.maxToolRunsPerTurn)).toBe(true);
      expect(budget.turnBudgetMs).toBeLessThan(THIRTY_MINUTES_MS);
      expect(budget.completionTimeoutMs).toBeLessThanOrEqual(budget.turnBudgetMs);
      expect(budget.expensiveToolMinimumRemainingMs).toBeLessThan(budget.turnBudgetMs);
      expect(budget.minSynthesisReserveMs).toBeLessThan(budget.turnBudgetMs);
    }
  });

  it("applies prompt-lab helper budgets without weakening existing larger limits", () => {
    const base = {
      turnBudgetMs: 1000,
      completionTimeoutMs: 500,
      maxToolLoops: 10,
      loopLimitBehavior: "terminal" as const,
      maxToolRunsPerTurn: 30,
      searchMaxResults: 12,
      maxTokens: 5000,
      minSynthesisReserveMs: 30000,
      expensiveToolMinimumRemainingMs: 30000,
    };

    expect(applyPromptLabHarnessBudget(base, { mode: "chat" })).toBe(base);
    expect(applyPromptLabExplicitToolBudget(base)).toBe(base);
    // Harness rows get a real-tool-work time floor (240s/150s); other limits
    // keep the larger existing values.
    expect(applyPromptLabHarnessBudget(base, { mode: "code", promptLabHarness: true })).toEqual({
      ...base,
      turnBudgetMs: 240_000,
      completionTimeoutMs: 150_000,
    });
    expect(applyPromptLabExplicitToolBudget({ ...base, maxToolLoops: 1, maxToolRunsPerTurn: 2 }, true)).toEqual(
      expect.objectContaining({ maxToolLoops: 6, maxToolRunsPerTurn: 12 }),
    );
  });

  it("never shrinks turn budgets that already exceed the harness floor", () => {
    const base = {
      turnBudgetMs: 480_000,
      completionTimeoutMs: 240_000,
      maxToolLoops: 10,
      loopLimitBehavior: "terminal" as const,
      maxToolRunsPerTurn: 30,
      searchMaxResults: 12,
      maxTokens: 5000,
      minSynthesisReserveMs: 30000,
      expensiveToolMinimumRemainingMs: 30000,
    };

    expect(applyPromptLabHarnessBudget(base, { mode: "cowork", promptLabHarness: true })).toEqual(
      expect.objectContaining({ turnBudgetMs: 480_000, completionTimeoutMs: 240_000 }),
    );
  });

  it("raises the harness synthesis reserve to the per-mode floor when the base reserve is smaller", () => {
    const base = {
      turnBudgetMs: 1000,
      completionTimeoutMs: 500,
      maxToolLoops: 10,
      loopLimitBehavior: "terminal" as const,
      maxToolRunsPerTurn: 30,
      searchMaxResults: 12,
      maxTokens: 5000,
      minSynthesisReserveMs: 10_000,
      expensiveToolMinimumRemainingMs: 10_000,
    };

    expect(applyPromptLabHarnessBudget(base, { mode: "chat", promptLabHarness: true })).toEqual(
      expect.objectContaining({ minSynthesisReserveMs: 20_000, expensiveToolMinimumRemainingMs: 20_000 }),
    );
    expect(applyPromptLabHarnessBudget(base, { mode: "cowork", promptLabHarness: true })).toEqual(
      expect.objectContaining({ minSynthesisReserveMs: 30_000, expensiveToolMinimumRemainingMs: 30_000 }),
    );
  });

  it("extends turn budgets only for executed browser tools in auto web mode", () => {
    const unchanged = extendTurnBudgetForExecutedBrowserTool({
      toolName: "browser.search",
      toolStatus: "blocked",
      webMode: "auto",
      currentTurnBudgetMs: 10000,
      currentCompletionTimeoutMs: 4000,
      turnBudgetDeadline: 50000,
    });
    expect(unchanged).toEqual({
      turnBudgetDeadline: 50000,
      effectiveTurnBudgetMs: 10000,
      effectiveCompletionTimeoutMs: 4000,
    });

    expect(
      extendTurnBudgetForExecutedBrowserTool({
        toolName: "browser.search",
        toolStatus: "executed",
        webMode: "auto",
        currentTurnBudgetMs: 10000,
        currentCompletionTimeoutMs: 4000,
        turnBudgetDeadline: 50000,
      }),
    ).toEqual({
      turnBudgetDeadline: 90000,
      effectiveTurnBudgetMs: 50000,
      effectiveCompletionTimeoutMs: 4000,
    });

    expect(
      extendTurnBudgetForExecutedBrowserTool({
        toolName: "http.get",
        toolStatus: "executed",
        webMode: "auto",
        webLookupIntent: true,
        currentTurnBudgetMs: 90000,
        currentCompletionTimeoutMs: 20000,
        turnBudgetDeadline: 100000,
      }),
    ).toEqual({
      turnBudgetDeadline: 100000,
      effectiveTurnBudgetMs: 90000,
      effectiveCompletionTimeoutMs: 40000,
    });

    expect(isExpensiveChatTool("http.post")).toBe(true);
    expect(isExpensiveChatTool("browser.search")).toBe(false);
    expect(shouldExtendTurnBudgetForBrowserExecution("browser.search")).toBe(true);
    expect(shouldExtendTurnBudgetForBrowserExecution("memory.search")).toBe(false);
    expect(
      minimumRemainingBudgetForToolStart("http.get", {
        turnBudgetMs: 1,
        completionTimeoutMs: 1,
        maxToolLoops: 1,
        loopLimitBehavior: "terminal",
        maxToolRunsPerTurn: 1,
        searchMaxResults: 1,
        minSynthesisReserveMs: 15000,
        expensiveToolMinimumRemainingMs: 30000,
      }),
    ).toBe(30000);
  });

  it("requires the expensive-tool remaining budget before starting an agent.fanout spawn (R3-8)", () => {
    const executionBudget = {
      turnBudgetMs: 1,
      completionTimeoutMs: 1,
      maxToolLoops: 1,
      loopLimitBehavior: "terminal",
      maxToolRunsPerTurn: 1,
      searchMaxResults: 1,
      minSynthesisReserveMs: 15000,
      expensiveToolMinimumRemainingMs: 30000,
    } as const;
    // agent.fanout spawns up to 3 delegated child LLM turns — the most
    // expensive single call in the catalog. A turn near its deadline must not
    // be allowed to kick one off with only the base synthesis reserve left.
    expect(minimumRemainingBudgetForToolStart("agent.fanout", executionBudget)).toBe(30000);
    // ...but it must NOT leak into the web-scoped browser budget-extension
    // path, which is keyed on the same expensive-tool classification.
    expect(shouldExtendTurnBudgetForBrowserExecution("agent.fanout")).toBe(false);
  });

  it("charges agent.fanout tool-run budget by requested subtask count (R3-8)", () => {
    expect(toolRunBudgetCostForToolCall("memory.read", {})).toBe(1);
    expect(toolRunBudgetCostForToolCall("agent.fanout", {})).toBe(1);
    expect(toolRunBudgetCostForToolCall("agent.fanout", { subtasks: [{ objective: "A" }] })).toBe(1);
    expect(
      toolRunBudgetCostForToolCall("agent.fanout", {
        subtasks: [{ objective: "A" }, { objective: "B" }, { objective: "C" }],
      }),
    ).toBe(3);
    expect(
      toolRunBudgetCostForToolCall("agent.fanout", {
        subtasks: [{}, {}, {}, {}, {}],
      }),
    ).toBe(3);
  });

  it("charges official research-mode search once per provider and quick-mode search once", () => {
    expect(toolRunBudgetCostForToolCall("browser.search", { backend: "official", mode: "research" })).toBe(2);
    expect(
      toolRunBudgetCostForToolCall("browser.search", { backend: "official", providers: ["brave", "parallel"] }),
    ).toBe(1);
    expect(
      toolRunBudgetCostForToolCall("browser.search", {
        backend: "official",
        mode: "research",
        providers: ["brave", "parallel"],
      }),
    ).toBe(2);
    expect(toolRunBudgetCostForToolCall("browser.search", { backend: "official", providers: ["brave"] })).toBe(1);
    expect(toolRunBudgetCostForToolCall("browser.search", { query: "x" })).toBe(1);
  });

  it("enforces deadlines and produces user-safe budget/failure text", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-14T00:00:00.000Z"));
    expect(createTurnBudgetDeadline(2500)).toBe(Date.now() + 2500);
    expect(ensureChatTurnBudgetRemaining(Date.now() + 50, "auto", 5000)).toBe(50);
    expect(() => ensureChatTurnBudgetRemaining(Date.now(), "deep", 90000)).toThrow(ChatTurnBudgetExceededError);
    vi.useRealTimers();

    expect(buildTurnBudgetExceededReason("deep", 90000)).toContain("deep-research response budget");
    expect(buildTurnBudgetExceededReason("auto", 30000)).toContain("keep chat responsive");

    const failureClasses: ChatTurnFailureRecord["failureClass"][] = [
      "provider_timeout",
      "network_interrupted",
      "tool_blocked",
      "tool_failed",
      "auth_required",
      "tool_loop_guard",
      "global_circuit_breaker",
      "tool_run_budget_exceeded",
      "turn_budget_exceeded",
      "approval_required",
    ];
    for (const failureClass of failureClasses) {
      expect(buildUserSafeFailureMessage({ failureClass, message: "raw", retryable: true })).not.toBe("raw");
    }
    expect(
      buildUserSafeFailureMessage({
        failureClass: "provider_rate_limited",
        message: "raw",
        retryable: true,
        planLimit: {},
      }),
    ).toContain("plan's usage limit");
    expect(
      buildUserSafeFailureMessage({ failureClass: "interrupted_by_restart", message: "raw", retryable: true }),
    ).toContain("gateway restarted");
    expect(
      buildUserSafeFailureMessage({ failureClass: "unknown" as never, message: "raw", retryable: false }),
    ).toContain("failed before completion");
  });

  it.each(["no_keychain", "unreadable", "unusable"] as const)(
    "says what is wrong with the ChatGPT sign-in when that ended the turn: %s",
    (kind) => {
      const { message } = codexSignInProblem(kind);
      for (const failureClass of ["auth_required", "unknown"] as const) {
        const failure = { failureClass, message: `Token refresh failed. ${message}`, retryable: true };
        expect(buildUserSafeFailureMessage(failure)).toBe(message);
      }
    },
  );

  it("chooses the strongest budget fallback from fetched content, search results, tool synthesis, or mode defaults", () => {
    const toolRuns = [{ toolName: "browser.search", status: "executed" }] as ChatToolRunRecord[];
    const fallbackBuilders = {
      buildFetchedContentBudgetFallback: vi.fn(() => undefined as string | undefined),
      buildSearchResultBudgetFallback: vi.fn(() => undefined as string | undefined),
      buildDeterministicToolSynthesisFallback: vi.fn(() => "synthesized fallback"),
    };

    fallbackBuilders.buildFetchedContentBudgetFallback.mockReturnValueOnce("fetched fallback");
    expect(
      buildTurnBudgetExceededFallbackMessage({
        turnInput: { content: "research", webMode: "auto" },
        toolRuns,
        turnBudgetMs: 30000,
        fallbackBuilders,
      }),
    ).toBe("fetched fallback");

    fallbackBuilders.buildSearchResultBudgetFallback.mockReturnValueOnce("search fallback");
    expect(
      buildTurnBudgetExceededFallbackMessage({
        turnInput: { content: "research", webMode: "auto" },
        toolRuns,
        turnBudgetMs: 30000,
        fallbackBuilders,
      }),
    ).toBe("search fallback");

    expect(
      buildTurnBudgetExceededFallbackMessage({
        turnInput: { content: "research", webMode: "auto" },
        toolRuns,
        turnBudgetMs: 30000,
        fallbackBuilders,
      }),
    ).toBe("synthesized fallback");

    expect(
      buildTurnBudgetExceededFallbackMessage({
        turnInput: { content: "research", webMode: "deep" },
        toolRuns: [],
        turnBudgetMs: 30000,
        fallbackBuilders,
      }),
    ).toContain("deep-research pass");
    expect(
      buildTurnBudgetExceededFallbackMessage({
        turnInput: { content: "research", webMode: "auto" },
        toolRuns: [],
        turnBudgetMs: 30000,
        fallbackBuilders,
      }),
    ).toContain("keep chat responsive");

    expect(shouldUseConstrainedLocalAgentProfile(" llamacpp ", undefined)).toBe(true);
    expect(shouldUseConstrainedLocalAgentProfile(undefined, "Gemma 3")).toBe(true);
    expect(shouldUseConstrainedLocalAgentProfile("openai", "gpt-5.4")).toBe(false);
  });
});
