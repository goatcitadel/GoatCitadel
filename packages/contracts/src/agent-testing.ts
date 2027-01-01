import { z } from "zod";
import { AgentConfigSchema } from "./agent-config.js";
import { AGENT_THINKING_LEVELS } from "./agent-model.js";
import { AgentReferenceSchema } from "./agent-runtime.js";

/** How much a test lets its agents do. Each one only narrows what the agent could already use. */
export const AGENT_TEST_LEVELS = ["answer_only", "read_only", "real_tools"] as const;
export const AgentTestLevelSchema = z.enum(AGENT_TEST_LEVELS);
export type AgentTestLevel = z.infer<typeof AgentTestLevelSchema>;

const id = z.string().trim().min(1).max(200);
const title = z.string().trim().min(1).max(200);
/** As long as a Chat message can usefully be; the request body has its own limit. */
const assignment = z.string().trim().min(1).max(200_000);

export const AgentTestCriterionSchema = z.strictObject({ id, label: z.string().trim().min(1).max(120) });
export type AgentTestCriterion = z.infer<typeof AgentTestCriterionSchema>;

export const DEFAULT_AGENT_TEST_CRITERIA: readonly AgentTestCriterion[] = [
  { id: "finished", label: "Finished the job" },
  { id: "evidence", label: "Backed by evidence" },
  { id: "useful", label: "Useful to me" },
];

const criteria = z
  .array(AgentTestCriterionSchema)
  .min(1)
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length, {
    message: "Each criterion needs its own ID.",
  });

/** Chosen for one test instead of the agent's own model. */
export const AgentTestModelSchema = z.strictObject({
  providerId: id,
  model: id,
  thinkingLevel: z.enum(AGENT_THINKING_LEVELS).optional(),
});
export type AgentTestModel = z.infer<typeof AgentTestModelSchema>;

const model = AgentTestModelSchema.optional();
export const AgentTestCandidateInputSchema = z.discriminatedUnion("kind", [
  /** The agent as it is saved now. */
  z.strictObject({ kind: z.literal("agent"), agentId: id, model }),
  /** One of its older versions. */
  z.strictObject({ kind: z.literal("version"), agentId: id, revision: z.number().int().positive(), model }),
  /** Settings that aren't saved. They stay on the test and never become a version. */
  z.strictObject({ kind: z.literal("draft"), agentId: id.optional(), config: AgentConfigSchema, model }),
  /** Goatherder with no agent. */
  z.strictObject({ kind: z.literal("none"), model }),
]);
export type AgentTestCandidateInput = z.infer<typeof AgentTestCandidateInputSchema>;

export const AgentTestRunInputSchema = z
  .strictObject({
    workspaceId: id.optional(),
    caseId: id.optional(),
    assignment,
    criteria: criteria.optional(),
    level: AgentTestLevelSchema,
    /** Hide who wrote which answer until scores are saved. */
    blind: z.boolean(),
    /** Needed for every run that uses real tools. */
    confirmRealTools: z.literal(true).optional(),
    candidates: z.array(AgentTestCandidateInputSchema).min(1),
  })
  .refine((input) => input.level !== "real_tools" || input.confirmRealTools, {
    message: "Confirm that this test may use real tools.",
    path: ["confirmRealTools"],
  });
export type AgentTestRunInput = z.input<typeof AgentTestRunInputSchema>;

export const AgentTestEstimateInputSchema = z.strictObject({
  assignment: z.string().max(200_000),
  level: AgentTestLevelSchema,
  candidates: z.array(AgentTestCandidateInputSchema).min(1),
});
export type AgentTestEstimateInput = z.input<typeof AgentTestEstimateInputSchema>;

export interface AgentTestEstimate {
  /** Missing when at least one candidate's model has no known price. */
  costUsd?: number;
  /** Candidates whose model has no known price. */
  unpriced: number;
  /** Whether the tokens come from earlier tests at this level or are only a typical amount. */
  basis: "past_tests" | "typical";
}

export const AgentTestCaseInputSchema = z.strictObject({
  workspaceId: id.optional(),
  title,
  assignment,
  criteria: criteria.optional(),
});
export type AgentTestCaseInput = z.input<typeof AgentTestCaseInputSchema>;

/** An assignment kept for later, with what to score it on. */
export interface AgentTestCase {
  caseId: string;
  workspaceId: string;
  title: string;
  assignment: string;
  criteria: AgentTestCriterion[];
  createdAt: string;
  updatedAt: string;
}

/** Saved tests, newest first. `next` is missing on the last page. */
export interface AgentTestCasePage {
  items: AgentTestCase[];
  next?: string;
}

/** `finished` means the turn ended with an answer. It doesn't say the answer is right. */
export type AgentTestResultStatus =
  | "waiting"
  | "running"
  | "needs_approval"
  | "finished"
  | "partial"
  | "failed"
  | "stopped"
  | "not_run";

export const AGENT_TEST_ACTIVE_STATUSES: readonly AgentTestResultStatus[] = ["waiting", "running", "needs_approval"];

export interface AgentTestCandidate {
  kind: AgentTestCandidateInput["kind"];
  name: string;
  agentId?: string;
  revision?: number;
  sha256?: string;
  /** What the test asked for. Absent parts followed the global setting. */
  model?: Partial<AgentTestModel>;
  /** The model was chosen for the test and isn't the agent's own. */
  modelChosen?: true;
}

export interface AgentTestToolCall {
  toolName: string;
  status: "called" | "refused" | "failed";
  /** Why it was refused or failed. */
  reason?: string;
}

/** Copied from the saved turn when it ends, so the result stays as it was. */
export interface AgentTestOutcome {
  answer?: string;
  error?: string;
  finishedAt?: string;
  latencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Absent when no cost was recorded and the model has no known price. */
  costUsd?: number;
  /** The cost is the list price of the recorded tokens, not an amount the provider reported. */
  costIsListPrice?: boolean;
  providerId?: string;
  model?: string;
  toolCalls: AgentTestToolCall[];
  /** The skills whose instructions the turn was given. */
  skills: string[];
}

export interface AgentTestResult extends Partial<AgentTestOutcome> {
  resultId: string;
  /** "A", "B" and so on, in the order shown. */
  label: string;
  status: AgentTestResultStatus;
  startedAt?: string;
  /** Absent while names are hidden, together with the model, the cost and the instructions. */
  candidate?: AgentTestCandidate;
  /** The agent's instructions exactly as the model got them. Null without an agent. */
  instructions?: string | null;
  /** The approval this candidate waits for. */
  approvalId?: string;
  outdated?: "agent_changed" | "agent_deleted" | "model_changed";
}

export const AgentTestScoresSchema = z.array(
  z.strictObject({
    resultId: id,
    /** Criterion ID to a score from 1 to 4. */
    scores: z.record(id, z.number().int().min(1).max(4)),
    note: z.string().trim().max(4_000).optional(),
  }),
);

/** Empty scores show the names without scoring. */
export const AgentTestReviewInputSchema = z.strictObject({ scores: AgentTestScoresSchema });
export type AgentTestReviewInput = z.infer<typeof AgentTestReviewInputSchema>;

export const AgentTestOpinionInputSchema = z.strictObject({ providerId: id, model: id });
export type AgentTestOpinionInput = z.infer<typeof AgentTestOpinionInputSchema>;

export interface AgentTestReview {
  reviewId: string;
  /** A person's scores, or a model's opinion. */
  kind: "person" | "model";
  scores: z.infer<typeof AgentTestScoresSchema>;
  judge?: { providerId: string; model: string; costUsd?: number };
  createdAt: string;
}

export interface AgentTestRun {
  runId: string;
  workspaceId: string;
  caseId?: string;
  assignment: string;
  criteria: AgentTestCriterion[];
  level: AgentTestLevel;
  blind: boolean;
  /** The Gateway is withholding who wrote which answer. */
  namesHidden: boolean;
  status: "running" | "finished" | "stopped";
  results: AgentTestResult[];
  reviews: AgentTestReview[];
  createdAt: string;
  finishedAt?: string;
}

export interface AgentTestRunSummary extends Pick<
  AgentTestRun,
  "runId" | "level" | "status" | "namesHidden" | "createdAt" | "finishedAt"
> {
  /** The start of the assignment. */
  assignment: string;
  /** Empty while names are hidden. */
  names: string[];
  candidateCount: number;
  answeredCount: number;
  scored: boolean;
}

/** Ties an admitted turn to its test. Set by the Gateway, never by a client. */
export const AgentTestReferenceSchema = z.strictObject({
  runId: id,
  resultId: id,
  level: AgentTestLevelSchema,
  /** The saved version under test. Absent for a draft and for no agent. */
  agent: AgentReferenceSchema.optional(),
});
export type AgentTestReference = z.infer<typeof AgentTestReferenceSchema>;
