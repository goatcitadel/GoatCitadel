import type {
  ChatCitationRecord,
  ChatCodeAutoApplyPosture,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessageRecord,
  ChatMode,
  ChatTurnLifecycleStatus,
  ChatOrchestrationSpecialistSelection,
  ChatOrchestrationIntensity,
  ChatOrchestrationModelSelectionEvidence,
  ChatOrchestrationRouteDecision,
  ChatOrchestrationVisibility,
  ChatSessionPrefsRecord,
  ChatTurnTraceRecord,
  LlmRuntimeConfig,
  ModelUsageAttributionContext,
  OrchestrationPromptReference,
} from "@goatcitadel/contracts";

export type OrchestrationRole =
  | "answerer"
  | "researcher"
  | "planner"
  | "worker"
  | "synthesizer"
  | "critic"
  | "coder"
  | "reviewer"
  | "qa-validator";

export interface OrchestrationTaskInput {
  sessionId: string;
  workspaceId: string;
  mode: ChatMode;
  objective: string;
  prefs: ChatSessionPrefsRecord;
  conversation: ChatMessageRecord[];
  historyMessages: ChatCompletionRequest["messages"];
}

export interface ProviderCapabilityRecord {
  providerId: string;
  model: string;
  qualityScore: number;
  speedScore: number;
  costScore: number;
  reliabilityScore: number;
  reasoningScore: number;
  codingScore: number;
  reviewScore: number;
  synthesisScore: number;
  researchScore: number;
  jsonScore: number;
  toolScore: number;
  longContextScore: number;
}

export interface OrchestrationStepPlan {
  stepId: string;
  index: number;
  role: OrchestrationRole;
  label?: string;
  stage: number;
  objective: string;
  successCriteria?: string;
  suggestedTools?: string[];
  expectedOutput?: string;
  parallelizable: boolean;
  dependsOnStepIds?: string[];
  delegatedRole?: string;
  providerId?: string;
  model?: string;
  modelSelection?: ChatOrchestrationModelSelectionEvidence;
  specialistCandidate?: ChatOrchestrationSpecialistSelection;
}

export interface ModeOrchestrationPolicy {
  mode: ChatMode;
  maxVisibleVisibility: ChatOrchestrationVisibility;
  defaultVisibility: ChatOrchestrationVisibility;
  defaultIntensity: ChatOrchestrationIntensity;
  maxSteps: number;
  maxParallelAgents: number;
  allowHiddenOrchestration: boolean;
  allowParallelWorkers: boolean;
  defaultCodeAutoApply: ChatCodeAutoApplyPosture;
}

export interface OrchestrationPlan {
  workflowTemplate: string;
  routeDecision: ChatOrchestrationRouteDecision;
  summary: string;
  source: "planner" | "workflow_template" | "planner_with_template_fallback";
  advisoryOnly?: boolean;
  steps: OrchestrationStepPlan[];
}

export interface OrchestrationStepExecutionResult {
  stepId: string;
  role: OrchestrationRole;
  label?: string;
  index: number;
  specialistCandidateId?: string;
  specialistTitle?: string;
  specialistRole?: string;
  providerId?: string;
  model?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  status: "completed" | "failed" | "skipped" | "running" | "cancelled";
  waitStatus?: Extract<ChatTurnLifecycleStatus, "waiting_for_tool" | "waiting_for_approval" | "waiting_for_user_input">;
  output?: string;
  summary?: string;
  error?: string;
  /** The operator's daily spending limit stopped this step. */
  spendingRefusal?: string;
  failureGuidance?: string;
  degradedHandoffStepIds?: string[];
  repairedFromStepId?: string;
  prompt?: OrchestrationPromptReference;
  childRunId?: string;
  durableRunId?: string;
  childSessionId?: string;
  childTurnId?: string;
  citations: ChatCitationRecord[];
  routing?: ChatTurnTraceRecord["routing"];
}

export interface OrchestrationExecutionResult {
  finalOutput: string;
  finalSummary: string;
  finalStep?: OrchestrationStepExecutionResult;
  /** Why the operator's daily spending limit ended the workflow early. */
  spendingRefusal?: string;
  integritySignals?: string[];
  citations: ChatCitationRecord[];
  routeDecision: ChatOrchestrationRouteDecision;
  stepResults: OrchestrationStepExecutionResult[];
}

export interface OrchestrationExecutionCallbacks {
  createChatCompletion: (
    request: ChatCompletionRequest,
    attribution?: ModelUsageAttributionContext,
  ) => Promise<ChatCompletionResponse>;
  executeDelegatedStep?: (input: {
    task: OrchestrationTaskInput;
    plan: OrchestrationPlan;
    stepIndex: number;
    priorSteps: OrchestrationStepExecutionResult[];
    step: OrchestrationPlan["steps"][number];
  }) => Promise<OrchestrationStepExecutionResult>;
  onStepResult?: (
    step: OrchestrationStepExecutionResult,
    currentSteps: OrchestrationStepExecutionResult[],
  ) => Promise<void> | void;
}

export interface OrchestrationRouterInput {
  task: OrchestrationTaskInput;
  runtime: LlmRuntimeConfig;
  capabilities: ProviderCapabilityRecord[];
  policy: ModeOrchestrationPolicy;
}
