/** Tests a person writes for a skill, and what came out when a model followed the skill. Kept per workspace and skill. */
export interface SkillTestTarget {
  workspaceId: string;
  skillId: string;
}

export interface SkillTestDraft {
  /** What the person would ask in Chat. */
  request: string;
  /** What a good answer must mention: at least one thing. */
  mustMention: string[];
}

export interface SkillTest extends SkillTestDraft {
  testId: string;
}

/**
 * `missing`: the answer left something out. `no_answer`: the model gave no answer, or a rule, a limit or the skill's own
 * state kept it from being asked.
 */
export type SkillTestOutcome = "passed" | "missing" | "no_answer";

export interface SkillTestResult {
  testId: string;
  outcome: SkillTestOutcome;
  /** For `missing`: what the answer left out, as the test had it when it ran. */
  missing?: string[];
  /** For `no_answer`: why, in words for the person. */
  reason?: string;
  /** What the model wrote. Untrusted text. */
  answer?: string;
  /** The model ran out of room before its answer was complete. */
  cutOff?: true;
  /** The model that was asked. Absent when none was. */
  providerId?: string;
  model?: string;
  /** Why another model than the chosen one was asked, in words for the person. */
  modelNote?: string;
  finishedAt: string;
  durationMs?: number;
  /** Absent when the cost isn't known. */
  costUsd?: number;
  /** What was changed after this result: it describes the older version. */
  changedSince?: Array<"test" | "skill">;
  /** The skill's files can't be compared with the ones that were tested, so a change wouldn't show. */
  skillUnchecked?: true;
}

/** `interrupted`: GoatCitadel stopped before every test had run. */
export type SkillTestRunStatus = "running" | "finished" | "stopped" | "interrupted";

export interface SkillTestRun {
  runId: string;
  status: SkillTestRunStatus;
  testIds: string[];
  startedAt: string;
  finishedAt?: string;
}

export interface SkillTestsResponse extends SkillTestTarget {
  /** Sent back as `expectedVersion` when the tests are saved. Running them doesn't change it. */
  version: number;
  tests: SkillTest[];
  /** At most one for each test: its latest. */
  results: SkillTestResult[];
  /** The latest run. */
  run?: SkillTestRun;
}

export interface SkillTestsSaveRequest extends SkillTestTarget {
  expectedVersion: number;
  /** The whole list, in order. A test without an id is new. */
  tests: Array<SkillTestDraft & { testId?: string }>;
}

/** Without a provider and a model: what a new chat in the workspace would use. */
export interface SkillTestModelChoice {
  providerId?: string;
  model?: string;
}

export interface SkillTestsRunRequest extends SkillTestTarget, SkillTestModelChoice {
  /** Runs only this test. */
  testId?: string;
}

export interface SkillTestsStopRequest extends SkillTestTarget {
  runId: string;
}

export interface SkillTestsSuggestRequest extends SkillTestTarget, SkillTestModelChoice {}

/** Tests a model suggests after reading the skill. Nothing is saved until the person adds one. */
export interface SkillTestSuggestionsResponse {
  suggestions: SkillTestDraft[];
  providerId: string;
  model: string;
  modelNote?: string;
  durationMs: number;
  /** Absent when the cost isn't known. */
  costUsd?: number;
}
