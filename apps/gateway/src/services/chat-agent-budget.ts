import {
  BudgetExceededError,
  type ChatMode,
  type ChatReplyLimits,
  type ChatThinkingLevel,
  type ChatToolRunRecord,
  type ChatTurnExecutionProfile,
  type ChatTurnFailureRecord,
  type ChatWebMode,
} from "@goatcitadel/contracts";
import {
  BROWSER_ERRAND_TOOL_NAME,
  isOfficialResearchSearchInvocation,
  resolveOfficialSearchProviders,
  SUBAGENT_FANOUT_MAX_SUBTASKS,
  SUBAGENT_FANOUT_TOOL_NAME,
} from "@goatcitadel/policy-engine";
import { readOwnRequest } from "./chat-own-request.js";
import { findCodexSignInProblem } from "./openai-codex-sign-in-problem.js";

const MAX_TOOL_LOOPS = 6;
const MAX_TOOL_RUNS_PER_TURN = 12;
const DEEP_MAX_TOOL_LOOPS = 12;
const DEEP_MAX_TOOL_RUNS_PER_TURN = 24;
const RESEARCH_ARTIFACT_MAX_TOOL_LOOPS = 8;
const RESEARCH_ARTIFACT_MAX_TOOL_RUNS_PER_TURN = 16;
// Deep plus a requested file is the most thorough Chat research turn: it keeps the
// research-artifact profile but takes Deep's breadth and more, never less.
const DEEP_RESEARCH_ARTIFACT_MAX_TOOL_LOOPS = 14;
const DEEP_RESEARCH_ARTIFACT_MAX_TOOL_RUNS_PER_TURN = 32;
// The artifact tool call carries the whole document as arguments, so its output
// budget must fit a full multi-section report, not just the closing answer.
const RESEARCH_ARTIFACT_MIN_MAX_TOKENS = 4096;
const COWORK_RESEARCH_LIST_MAX_TOOL_LOOPS = 6;
const COWORK_RESEARCH_LIST_MAX_TOOL_RUNS_PER_TURN = 16;
const COWORK_RESEARCH_LIST_EXTENDED_MAX_TOOL_RUNS_PER_TURN = 48;
const COWORK_RESEARCH_LIST_SEARCH_MAX_RESULTS = 8;
const PROMPT_LAB_EXPLICIT_MAX_TOOL_LOOPS = 8;
const PROMPT_LAB_EXPLICIT_MAX_TOOL_RUNS_PER_TURN = 12;
const PROMPT_LAB_IMPLICIT_MAX_TOOL_LOOPS = {
  chat: 4,
  cowork: 6,
  code: 6,
} as const satisfies Record<ChatMode, number>;
const PROMPT_LAB_IMPLICIT_MAX_TOOL_RUNS_PER_TURN = {
  chat: 8,
  cowork: 8,
  code: 8,
} as const satisfies Record<ChatMode, number>;
const PROMPT_LAB_SEARCH_MAX_RESULTS = {
  chat: 4,
  cowork: 6,
  code: 6,
} as const satisfies Record<ChatMode, number>;
const PROMPT_LAB_MIN_MAX_TOKENS = {
  chat: 1800,
  cowork: 2200,
  code: 2400,
} as const satisfies Record<ChatMode, number>;
const PROMPT_LAB_MIN_TURN_BUDGET_MS = 240_000;
const PROMPT_LAB_MIN_COMPLETION_TIMEOUT_MS = 150_000;

// Generous-but-bounded per-web-mode turn and completion budgets. Each pair keeps
// completionTimeoutMs <= turnBudgetMs and stays above the branch's
// minSynthesisReserveMs / expensiveToolMinimumRemainingMs so a hung provider call
// cannot block a turn indefinitely.
export const CHAT_TURN_BUDGET_MS_BY_MODE = {
  quickWeb: 20000,
  quick: 120000,
  off: 120000,
  liveData: 240000,
  deep: 480000,
  coworkResearchList: 480000,
  researchArtifact: 600000,
  deepResearchArtifact: 900000,
  default: 240000,
} as const;
export const CHAT_COMPLETION_TIMEOUT_MS_BY_MODE = {
  quickWeb: 12000,
  quick: 60000,
  off: 90000,
  liveData: 150000,
  deep: 240000,
  coworkResearchList: 240000,
  researchArtifact: 300000,
  deepResearchArtifact: 300000,
  default: 150000,
} as const;

export type ChatLoopLimitBehavior = "terminal" | "checkpoint_continue";

export interface ChatExecutionBudget {
  readonly profile?:
    | "quick_web"
    | "quick"
    | "off"
    | "live_data"
    | "deep"
    | "research_list"
    // Read compatibility for traces emitted before the one-Chat migration.
    | "cowork_research_list"
    | "research_artifact"
    | "repo_review"
    | "sustained_local_coding"
    | "default";
  readonly promotionReason?: "explicit_research_artifact";
  readonly turnBudgetMs: number;
  readonly completionTimeoutMs: number;
  readonly maxToolLoops: number;
  readonly loopLimitBehavior: ChatLoopLimitBehavior;
  /**
   * Set when the turn may go past one window, and past turnBudgetMs, while it makes progress. It holds the limits the
   * user set; empty means none.
   */
  readonly extension?: ChatReplyLimits;
  readonly maxToolRunsPerTurn: number;
  readonly searchMaxResults: number;
  /** Set only for measured runs and background work. Without it the model ends its own reply. */
  readonly maxTokens?: number;
  readonly minSynthesisReserveMs: number;
  readonly expensiveToolMinimumRemainingMs: number;
}

export interface ResolveChatExecutionBudgetInput {
  readonly mode: ChatMode;
  readonly webMode: ChatWebMode;
  readonly thinkingLevel: ChatThinkingLevel;
  readonly webLookupIntent?: boolean;
  readonly researchListIntent?: boolean;
  readonly artifactIntent?: boolean;
  readonly repoReviewIntent?: boolean;
  readonly promptLabExplicitTools?: boolean;
  readonly promptLabHarness?: boolean;
  readonly providerId?: string;
  readonly model?: string;
  readonly executionProfile?: ChatTurnExecutionProfile;
  readonly modelOutputTokenLimit?: number;
  /** Known context window of the routed model. Read only for local models. */
  readonly readContextWindowTokens?: () => number | undefined;
  /** Locality is resolved by the runtime, never inferred from a model name. */
  readonly readLocalPrefillTokens?: () => number | undefined;
  /** Heartbeats, scheduled jobs and delegated helpers stay within one window. Coding on a local model does not. */
  readonly singleWindow?: boolean;
  /** The limits the user set for a Chat reply. Missing means none. */
  readonly replyLimits?: ChatReplyLimits;
}

export class ChatTurnBudgetExceededError extends BudgetExceededError {
  public constructor(
    public readonly webMode: ChatWebMode,
    public readonly turnBudgetMs: number,
  ) {
    super(buildTurnBudgetExceededReason(webMode, turnBudgetMs), { webMode, turnBudgetMs });
  }
}

export function defaultThinkingTokens(level: ChatThinkingLevel): number {
  if (level === "off") {
    return 300;
  }
  if (level === "minimal") {
    return 300;
  }
  if (level === "extended") {
    return 1800;
  }
  if (level === "ultra") return 8192;
  if (level === "max") return 4096;
  if (level === "deep") {
    return 2600;
  }
  return 900;
}

export function resolveChatExecutionBudget(input: ResolveChatExecutionBudgetInput): ChatExecutionBudget {
  const budget = resolveSizedExecutionBudget(input);
  // Prompt Lab compares like with like, and background work has its cost checked before it is sent.
  if (input.promptLabHarness || input.promptLabExplicitTools || input.singleWindow) return budget;
  const { maxTokens: _modelEndsItsReply, ...openEnded } = budget;
  const prompt =
    input.providerId === "llamacpp" && budget.profile !== "quick_web" ? input.readLocalPrefillTokens?.() : undefined;
  if (!prompt || !Number.isFinite(prompt) || prompt < 16_384) return openEnded;
  // Allow a cold read at 320 tokens/s plus startup, capped at eight minutes.
  // This is a single turn deadline. Retries and tool loops share it.
  const readMs = Math.min(480_000, 30_000 + Math.ceil((prompt * 1000) / 320));
  const added = Math.max(0, readMs - budget.completionTimeoutMs);
  return {
    ...openEnded,
    completionTimeoutMs: budget.completionTimeoutMs + added,
    turnBudgetMs: budget.turnBudgetMs + added,
  };
}

function resolveSizedExecutionBudget(input: ResolveChatExecutionBudgetInput): ChatExecutionBudget {
  const defaultMaxTokens = defaultThinkingTokens(input.thinkingLevel);
  const loopLimitBehavior = resolveLoopLimitBehavior(input);
  let budget: ChatExecutionBudget;
  if (input.executionProfile === "sustained_local_coding") {
    budget = {
      profile: "sustained_local_coding",
      turnBudgetMs: 12 * 60_000,
      completionTimeoutMs: 6 * 60_000,
      maxToolLoops: 8,
      loopLimitBehavior: "checkpoint_continue",
      maxToolRunsPerTurn: 12,
      searchMaxResults: input.webMode === "off" ? 0 : 4,
      maxTokens:
        input.modelOutputTokenLimit && input.modelOutputTokenLimit > 0
          ? Math.min(4096, Math.floor(input.modelOutputTokenLimit))
          : 4096,
      minSynthesisReserveMs: 30_000,
      expensiveToolMinimumRemainingMs: 45_000,
    };
  } else if (input.executionProfile === "quick_web") {
    budget = {
      profile: "quick_web",
      turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.quickWeb,
      completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.quickWeb,
      maxToolLoops: 1,
      loopLimitBehavior,
      maxToolRunsPerTurn: 2,
      searchMaxResults: 3,
      maxTokens: Math.min(defaultMaxTokens ?? 500, 600),
      minSynthesisReserveMs: 5000,
      expensiveToolMinimumRemainingMs: 8000,
    };
  } else if (
    input.repoReviewIntent &&
    !input.promptLabHarness &&
    !input.promptLabExplicitTools &&
    input.webMode !== "quick"
  ) {
    budget = {
      profile: "repo_review",
      turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.deep,
      completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.deep,
      maxToolLoops: 8,
      loopLimitBehavior: "terminal",
      maxToolRunsPerTurn: 20,
      searchMaxResults: input.webMode === "off" ? 0 : 5,
      maxTokens: Math.max(defaultMaxTokens ?? 900, 1800),
      minSynthesisReserveMs: 30000,
      expensiveToolMinimumRemainingMs: 30000,
    };
  } else if (shouldUseResearchListBudget(input)) {
    budget = applyPromptLabExplicitToolBudget(
      {
        profile: "research_list",
        turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.coworkResearchList,
        completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.coworkResearchList,
        maxToolLoops: COWORK_RESEARCH_LIST_MAX_TOOL_LOOPS,
        loopLimitBehavior,
        maxToolRunsPerTurn: COWORK_RESEARCH_LIST_MAX_TOOL_RUNS_PER_TURN,
        searchMaxResults: COWORK_RESEARCH_LIST_SEARCH_MAX_RESULTS,
        maxTokens: Math.max(defaultMaxTokens ?? 900, 1600),
        minSynthesisReserveMs: 15000,
        expensiveToolMinimumRemainingMs: 30000,
      },
      input.promptLabExplicitTools,
    );
  } else if (input.webMode === "off") {
    budget = applyPromptLabExplicitToolBudget(
      {
        profile: "off",
        turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.off,
        completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.off,
        maxToolLoops: 2,
        loopLimitBehavior,
        maxToolRunsPerTurn: 4,
        searchMaxResults: 0,
        maxTokens: Math.min(defaultMaxTokens ?? 700, 800),
        minSynthesisReserveMs: 7000,
        expensiveToolMinimumRemainingMs: 14000,
      },
      input.promptLabExplicitTools,
    );
  } else if (input.webLookupIntent && input.artifactIntent) {
    const isDeep = input.webMode === "deep";
    budget = applyPromptLabExplicitToolBudget(
      {
        profile: "research_artifact",
        promotionReason: "explicit_research_artifact",
        turnBudgetMs: isDeep
          ? CHAT_TURN_BUDGET_MS_BY_MODE.deepResearchArtifact
          : CHAT_TURN_BUDGET_MS_BY_MODE.researchArtifact,
        completionTimeoutMs: isDeep
          ? CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.deepResearchArtifact
          : CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.researchArtifact,
        maxToolLoops: isDeep ? DEEP_RESEARCH_ARTIFACT_MAX_TOOL_LOOPS : RESEARCH_ARTIFACT_MAX_TOOL_LOOPS,
        loopLimitBehavior,
        maxToolRunsPerTurn: isDeep
          ? DEEP_RESEARCH_ARTIFACT_MAX_TOOL_RUNS_PER_TURN
          : RESEARCH_ARTIFACT_MAX_TOOL_RUNS_PER_TURN,
        searchMaxResults: isDeep ? 10 : 8,
        maxTokens: Math.max(defaultMaxTokens ?? 900, RESEARCH_ARTIFACT_MIN_MAX_TOKENS),
        minSynthesisReserveMs: 30000,
        expensiveToolMinimumRemainingMs: 45000,
      },
      input.promptLabExplicitTools,
    );
  } else if (input.webMode === "deep") {
    budget = applyPromptLabExplicitToolBudget(
      {
        profile: "deep",
        turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.deep,
        completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.deep,
        maxToolLoops: DEEP_MAX_TOOL_LOOPS,
        loopLimitBehavior,
        maxToolRunsPerTurn: DEEP_MAX_TOOL_RUNS_PER_TURN,
        searchMaxResults: 8,
        maxTokens: Math.max(defaultMaxTokens ?? 900, 1200),
        minSynthesisReserveMs: 15000,
        expensiveToolMinimumRemainingMs: 30000,
      },
      input.promptLabExplicitTools,
    );
  } else if (input.webMode === "quick") {
    budget = applyPromptLabExplicitToolBudget(
      {
        profile: "quick",
        turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.quick,
        completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.quick,
        maxToolLoops: 2,
        loopLimitBehavior,
        maxToolRunsPerTurn: 3,
        searchMaxResults: 4,
        maxTokens: Math.min(defaultMaxTokens ?? 600, 600),
        minSynthesisReserveMs: 6000,
        expensiveToolMinimumRemainingMs: 12000,
      },
      input.promptLabExplicitTools,
    );
  } else if (input.webLookupIntent) {
    budget = applyPromptLabExplicitToolBudget(
      {
        profile: "live_data",
        turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.liveData,
        completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.liveData,
        maxToolLoops: 5,
        loopLimitBehavior,
        maxToolRunsPerTurn: 8,
        searchMaxResults: 6,
        maxTokens: Math.min(defaultMaxTokens ?? 900, 1100),
        minSynthesisReserveMs: 12000,
        expensiveToolMinimumRemainingMs: 28000,
      },
      input.promptLabExplicitTools,
    );
  } else {
    budget = applyPromptLabExplicitToolBudget(
      {
        profile: "default",
        turnBudgetMs: CHAT_TURN_BUDGET_MS_BY_MODE.default,
        completionTimeoutMs: CHAT_COMPLETION_TIMEOUT_MS_BY_MODE.default,
        maxToolLoops: 4,
        loopLimitBehavior,
        maxToolRunsPerTurn: 7,
        searchMaxResults: 5,
        maxTokens: Math.min(defaultMaxTokens ?? 900, 1100),
        minSynthesisReserveMs: 10000,
        expensiveToolMinimumRemainingMs: 20000,
      },
      input.promptLabExplicitTools,
    );
  }
  budget = applyPromptLabHarnessBudget(budget, {
    mode: input.mode,
    promptLabHarness: input.promptLabHarness,
    promptLabExplicitTools: input.promptLabExplicitTools,
  });
  budget = applyResearchListExtendedBudget(budget, input);
  budget = applyWorkingTurnExtension(budget, input);
  if (input.executionProfile === "quick_web" || input.executionProfile === "sustained_local_coding") {
    return budget;
  }
  if (!shouldUseConstrainedLocalAgentProfile(input.providerId, input.model)) {
    return budget;
  }
  // Deep is the mode the user picked for thoroughness, so a constrained local
  // model keeps a slightly wider window than the other modes.
  const isDeep = input.webMode === "deep";
  const loopCap = isDeep ? 4 : input.promptLabExplicitTools ? 4 : 3;
  const runCap = isDeep ? 8 : input.promptLabExplicitTools ? 6 : 5;
  return {
    ...budget,
    maxToolLoops: Math.min(budget.maxToolLoops, loopCap),
    maxToolRunsPerTurn: Math.min(budget.maxToolRunsPerTurn, runCap),
    maxTokens: Math.max(budget.maxTokens ?? 900, 1400),
    minSynthesisReserveMs: Math.max(budget.minSynthesisReserveMs, 12000),
  };
}

/** Promote explicit source audits, never ordinary response or web reviews. */
export function hasRepositoryReviewIntent(message: string): boolean {
  const content = readOwnRequest(message);
  const sourceContext =
    /\b(?:repo(?:sitory)?|codebase|checkout|source (?:code|files)|project files)\b|\b(?:apps|packages)[/\\]|\bAGENTS\.md\b/i.test(
      content,
    );
  const localUiAudit = /\bUI[ /-]?UX\b/i.test(content) && /\b[A-Z]:[/\\]/i.test(content);
  return /\b(?:review|audit)\b/i.test(content) && (sourceContext || localUiAudit);
}

function applyResearchListExtendedBudget(
  budget: ChatExecutionBudget,
  input: ResolveChatExecutionBudgetInput,
): ChatExecutionBudget {
  if (!shouldUseResearchListBudget(input) || input.promptLabHarness) {
    return budget;
  }
  return {
    ...budget,
    maxToolRunsPerTurn: Math.max(budget.maxToolRunsPerTurn, COWORK_RESEARCH_LIST_EXTENDED_MAX_TOOL_RUNS_PER_TURN),
  };
}

function isLocalModelRoute(providerId?: string, model?: string): boolean {
  return (
    ["llamacpp", "lmstudio", "localai", "ollama"].includes((providerId ?? "").trim().toLowerCase()) ||
    shouldUseConstrainedLocalAgentProfile(providerId, model)
  );
}

function applyWorkingTurnExtension(
  budget: ChatExecutionBudget,
  input: ResolveChatExecutionBudgetInput,
): ChatExecutionBudget {
  // A copy, because an approved Settings change updates the running configuration in place.
  const extension: ChatReplyLimits = { ...input.replyLimits };
  // It goes on window after window wherever it runs, so the user's limits always hold.
  if (budget.profile === "sustained_local_coding") return { ...budget, extension };
  if (
    input.singleWindow ||
    input.webMode === "quick" ||
    // Without a known window there is no telling when a small local model runs out of room.
    (isLocalModelRoute(input.providerId, input.model) && !input.readContextWindowTokens?.()) ||
    input.promptLabHarness ||
    input.promptLabExplicitTools ||
    budget.profile === "quick_web"
  ) {
    return budget;
  }
  return {
    ...budget,
    loopLimitBehavior: "checkpoint_continue",
    extension,
  };
}

function resolveLoopLimitBehavior(input: ResolveChatExecutionBudgetInput): ChatLoopLimitBehavior {
  // Cowork remains a compatibility input, but current product work arrives on
  // the one Chat surface. Continue bounded tool windows for intents that
  // genuinely require multi-step execution instead of keying the behavior only
  // to the retired surface label.
  return input.executionProfile === "sustained_local_coding" ||
    input.mode === "cowork" ||
    input.webMode === "deep" ||
    Boolean(input.researchListIntent) ||
    Boolean(input.artifactIntent) ||
    Boolean(input.promptLabHarness)
    ? "checkpoint_continue"
    : "terminal";
}

function shouldUseResearchListBudget(input: ResolveChatExecutionBudgetInput): boolean {
  return (input.webMode === "auto" || input.webMode === "deep") && Boolean(input.researchListIntent);
}

export function applyPromptLabHarnessBudget(
  budget: ChatExecutionBudget,
  input: {
    readonly mode: ChatMode;
    readonly promptLabHarness?: boolean;
    readonly promptLabExplicitTools?: boolean;
  },
): ChatExecutionBudget {
  if (!input.promptLabHarness) {
    return budget;
  }
  const maxToolLoops = input.promptLabExplicitTools
    ? PROMPT_LAB_EXPLICIT_MAX_TOOL_LOOPS
    : PROMPT_LAB_IMPLICIT_MAX_TOOL_LOOPS[input.mode];
  const maxToolRunsPerTurn = input.promptLabExplicitTools
    ? PROMPT_LAB_EXPLICIT_MAX_TOOL_RUNS_PER_TURN
    : PROMPT_LAB_IMPLICIT_MAX_TOOL_RUNS_PER_TURN[input.mode];
  const synthesisReserveMs = input.mode === "chat" ? 20_000 : 30_000;
  // Harness rows run real multi-step tool work: a 120s wall (the chat quick/off
  // default, sized to keep live chat responsive) starves the final synthesis
  // when a single repo search or browser navigation takes 30-90s on a loaded
  // machine. Evals prefer a complete, honest answer over snappiness.
  const turnBudgetMs = Math.max(budget.turnBudgetMs, PROMPT_LAB_MIN_TURN_BUDGET_MS);
  const completionTimeoutMs = Math.min(
    turnBudgetMs,
    Math.max(budget.completionTimeoutMs, PROMPT_LAB_MIN_COMPLETION_TIMEOUT_MS),
  );
  return {
    ...budget,
    turnBudgetMs,
    completionTimeoutMs,
    maxToolLoops: Math.max(budget.maxToolLoops, maxToolLoops),
    maxToolRunsPerTurn: Math.max(budget.maxToolRunsPerTurn, maxToolRunsPerTurn),
    searchMaxResults: Math.max(budget.searchMaxResults, PROMPT_LAB_SEARCH_MAX_RESULTS[input.mode]),
    maxTokens: Math.max(budget.maxTokens ?? 900, PROMPT_LAB_MIN_MAX_TOKENS[input.mode]),
    minSynthesisReserveMs: Math.max(budget.minSynthesisReserveMs, synthesisReserveMs),
    expensiveToolMinimumRemainingMs: Math.max(budget.expensiveToolMinimumRemainingMs, synthesisReserveMs),
  };
}
export function applyPromptLabExplicitToolBudget(
  budget: ChatExecutionBudget,
  promptLabExplicitTools?: boolean,
): ChatExecutionBudget {
  if (!promptLabExplicitTools) {
    return budget;
  }
  return {
    ...budget,
    maxToolLoops: Math.max(budget.maxToolLoops, MAX_TOOL_LOOPS),
    maxToolRunsPerTurn: Math.max(budget.maxToolRunsPerTurn, MAX_TOOL_RUNS_PER_TURN),
  };
}

export function shouldUseConstrainedLocalAgentProfile(providerId?: string, model?: string): boolean {
  const normalizedProviderId = (providerId ?? "").trim().toLowerCase();
  const normalizedModel = (model ?? "").trim().toLowerCase();
  return normalizedProviderId === "llamacpp" || normalizedModel.includes("gemma");
}

export function minimumRemainingBudgetForToolStart(toolName: string, executionBudget: ChatExecutionBudget): number {
  // R3-8: agent.fanout spawns up to 3 delegated child LLM turns — hold it to
  // the expensive-tool floor WITHOUT adding it to isExpensiveChatTool, which
  // would also opt it into the web-scoped browser budget-extension path.
  if (isExpensiveChatTool(toolName) || toolName === SUBAGENT_FANOUT_TOOL_NAME) {
    return Math.max(executionBudget.expensiveToolMinimumRemainingMs, executionBudget.minSynthesisReserveMs);
  }
  return executionBudget.minSynthesisReserveMs;
}

export function toolRunBudgetCostForToolCall(toolName: string, args: Record<string, unknown>): number {
  if (toolName === "browser.search" && isOfficialResearchSearchInvocation(args)) {
    // Research mode calls every requested provider in parallel, each a separate paid API call, so
    // it is charged per provider. Quick mode (the default) stops at the first provider that
    // succeeds, so it is charged once.
    return args.mode === "research" ? Math.max(1, resolveOfficialSearchProviders(args).length) : 1;
  }
  if (toolName !== SUBAGENT_FANOUT_TOOL_NAME) {
    return 1;
  }
  const subtasks = args.subtasks;
  if (!Array.isArray(subtasks)) {
    return 1;
  }
  return Math.max(1, Math.min(SUBAGENT_FANOUT_MAX_SUBTASKS, subtasks.length));
}

export function isExpensiveChatTool(toolName: string): boolean {
  return (
    toolName === "browser.navigate" ||
    toolName === "browser.extract" ||
    toolName === "http.get" ||
    toolName === "http.post"
  );
}

export function extendTurnBudgetForExecutedBrowserTool(input: {
  readonly toolName: string;
  readonly toolStatus: ChatToolRunRecord["status"];
  readonly webMode: ChatWebMode;
  readonly webLookupIntent?: boolean;
  readonly currentTurnBudgetMs: number;
  readonly currentCompletionTimeoutMs: number;
  readonly turnBudgetDeadline: number;
}): {
  turnBudgetDeadline: number;
  effectiveTurnBudgetMs: number;
  effectiveCompletionTimeoutMs: number;
} {
  if (
    input.webMode !== "auto" ||
    input.toolStatus !== "executed" ||
    !shouldExtendTurnBudgetForBrowserExecution(input.toolName)
  ) {
    return {
      turnBudgetDeadline: input.turnBudgetDeadline,
      effectiveTurnBudgetMs: input.currentTurnBudgetMs,
      effectiveCompletionTimeoutMs: input.currentCompletionTimeoutMs,
    };
  }
  const extendedTurnBudgetMs = isExpensiveChatTool(input.toolName)
    ? Math.max(input.currentTurnBudgetMs, input.webLookupIntent ? 90000 : 70000)
    : Math.max(input.currentTurnBudgetMs, 50000);
  const extendedCompletionTimeoutMs = isExpensiveChatTool(input.toolName)
    ? Math.max(input.currentCompletionTimeoutMs, input.webLookupIntent ? 40000 : 28000)
    : input.currentCompletionTimeoutMs;
  if (
    extendedTurnBudgetMs === input.currentTurnBudgetMs &&
    extendedCompletionTimeoutMs === input.currentCompletionTimeoutMs
  ) {
    return {
      turnBudgetDeadline: input.turnBudgetDeadline,
      effectiveTurnBudgetMs: input.currentTurnBudgetMs,
      effectiveCompletionTimeoutMs: input.currentCompletionTimeoutMs,
    };
  }
  return {
    turnBudgetDeadline: input.turnBudgetDeadline + (extendedTurnBudgetMs - input.currentTurnBudgetMs),
    effectiveTurnBudgetMs: extendedTurnBudgetMs,
    effectiveCompletionTimeoutMs: extendedCompletionTimeoutMs,
  };
}

/**
 * A browser errand can run for many minutes while the turn budget is only checked between tool calls. Give the turn
 * back the time the errand took, so the answer pass after it still runs.
 */
export function extendTurnBudgetForBrowserErrand(input: {
  readonly toolName: string;
  readonly elapsedMs: number;
  readonly currentTurnBudgetMs: number;
  readonly turnBudgetDeadline: number;
}): { turnBudgetDeadline: number; effectiveTurnBudgetMs: number } {
  const elapsedMs = Math.max(0, Math.round(input.elapsedMs));
  if (input.toolName !== BROWSER_ERRAND_TOOL_NAME || elapsedMs === 0) {
    return { turnBudgetDeadline: input.turnBudgetDeadline, effectiveTurnBudgetMs: input.currentTurnBudgetMs };
  }
  return {
    turnBudgetDeadline: input.turnBudgetDeadline + elapsedMs,
    effectiveTurnBudgetMs: input.currentTurnBudgetMs + elapsedMs,
  };
}

export function shouldExtendTurnBudgetForBrowserExecution(toolName: string): boolean {
  return toolName === "browser.search" || isExpensiveChatTool(toolName);
}

export function createTurnBudgetDeadline(turnBudgetMs: number): number {
  return Date.now() + turnBudgetMs;
}

export function ensureChatTurnBudgetRemaining(deadline: number, webMode: ChatWebMode, turnBudgetMs: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new ChatTurnBudgetExceededError(webMode, turnBudgetMs);
  }
  return remaining;
}

export function buildTurnBudgetExceededReason(webMode: ChatWebMode, turnBudgetMs: number): string {
  if (webMode === "deep") {
    return `the deep-research response budget ran out after ${Math.floor(turnBudgetMs / 1000)} seconds`;
  }
  return `the response budget ran out after ${Math.floor(turnBudgetMs / 1000)} seconds to keep chat responsive`;
}

export function buildUserSafeFailureMessage(failure: ChatTurnFailureRecord): string {
  if (failure.planLimit) {
    return "This answer stopped at your plan's usage limit. Retry once the limit resets, or pick another model.";
  }
  const signIn = findCodexSignInProblem(failure.message);
  if (signIn) return signIn.message;
  switch (failure.failureClass) {
    case "provider_timeout":
      return "The model request timed out before completion. Retry once, or switch to a lighter mode for faster results.";
    case "network_interrupted":
      return "The request was interrupted before the turn could finish. Retry once and check the gateway connection if it happens again.";
    case "tool_blocked":
      return "A required source blocked automated access. Retry with a narrower request, or continue from the strongest leads already gathered.";
    case "tool_failed":
      return "A required tool failed before the turn could finish. Retry once, or narrow the request so it can complete without that tool path.";
    case "auth_required":
      return "The selected provider or integration needs valid auth before this turn can continue. Reconnect auth or choose another provider.";
    case "tool_loop_guard":
      return "This turn stopped after the tool loop guard detected repeated low-progress tool work. Narrow the request or continue from the strongest evidence already gathered.";
    case "global_circuit_breaker":
      return "This turn stopped after repeated tool failures tripped the circuit breaker. Retry with a narrower request or continue from the strongest evidence already gathered.";
    case "tool_run_budget_exceeded":
      return "This turn hit the current tool-run budget before a full pass finished. Narrow the request or continue from the strongest leads already gathered.";
    case "budget_exceeded":
      return failure.message;
    case "turn_budget_exceeded":
      return "This turn hit the current execution budget before a full pass finished. Continue from the strongest leads or switch to a deeper mode.";
    case "approval_required":
      return "This turn is waiting for approval before it can continue.";
    case "interrupted_by_restart":
      return "The gateway restarted while this turn was running, so it never finished. Retry to run it again.";
    case "skill_security_blocked":
      return "An activated skill failed the runtime security scan before any model call. Disable or re-review the named skill, then retry.";
    case "guidance_security_blocked":
      return "A workspace PRODUCT.md or DESIGN.md failed the runtime security scan before any model call. Edit the named document under Settings › Workspaces › Design context, then send the message again.";
    case "provider_rate_limited":
      return "The model provider is limiting how often it takes requests. Wait a minute and retry, or pick another model.";
    case "context_too_long":
      return "This conversation is now longer than the model can read at once. Start a new conversation, or pick a model that reads more.";
    case "provider_billing":
      return "The model provider turned the request down for account reasons, such as no credit left or a model the plan does not include. Check the account with the provider, or pick another model.";
    default:
      return "This turn failed before completion. Retry once, or narrow the request so the next pass can finish cleanly.";
  }
}

export function buildTurnBudgetExceededFallbackMessage(input: {
  readonly turnInput: {
    readonly content: string;
    readonly webMode: ChatWebMode;
  };
  readonly toolRuns: ChatToolRunRecord[];
  readonly turnBudgetMs: number;
  readonly fallbackBuilders: {
    buildFetchedContentBudgetFallback(
      webMode: ChatWebMode,
      toolRuns: ChatToolRunRecord[],
      userPrompt: string,
    ): string | undefined;
    buildSearchResultBudgetFallback(webMode: ChatWebMode, toolRuns: ChatToolRunRecord[]): string | undefined;
    buildDeterministicToolSynthesisFallback(content: string, toolRuns: ChatToolRunRecord[], reason: string): string;
  };
}): string {
  const fetchedContentFallback = input.fallbackBuilders.buildFetchedContentBudgetFallback(
    input.turnInput.webMode,
    input.toolRuns,
    input.turnInput.content,
  );
  if (fetchedContentFallback) {
    return fetchedContentFallback;
  }
  const searchFallback = input.fallbackBuilders.buildSearchResultBudgetFallback(
    input.turnInput.webMode,
    input.toolRuns,
  );
  if (searchFallback) {
    return searchFallback;
  }
  if (input.toolRuns.length > 0) {
    return input.fallbackBuilders.buildDeterministicToolSynthesisFallback(
      input.turnInput.content,
      input.toolRuns,
      buildTurnBudgetExceededReason(input.turnInput.webMode, input.turnBudgetMs),
    );
  }
  if (input.turnInput.webMode === "deep") {
    return "I ran out of time before I could finish that deep-research pass. Narrow the scope or split it into smaller follow-ups and I can continue.";
  }
  return "I stopped that turn to keep chat responsive. If you want a slower, more exhaustive pass, enable Deep research and resend it.";
}
