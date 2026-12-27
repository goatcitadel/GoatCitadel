import type {
  CapabilitySkillItem,
  SkillTest,
  SkillTestResult,
  SkillTestRun,
  SkillTestsResponse,
  SkillTestsRunRequest,
  SkillTestsSaveRequest,
  SkillTestsStopRequest,
  SkillTestsSuggestRequest,
  SkillTestSuggestionsResponse,
  SkillTestTarget,
} from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { vi } from "vitest";

/** What the other side has saved. Tests change it to stand for another window, or for answers that come in. */
export interface Saved {
  version: number;
  tests: SkillTest[];
  results: SkillTestResult[];
  run?: SkillTestRun;
}

export const NOW = "2026-12-26T10:00:00.000Z";
export const WORKSPACE = "ws-1";
export const CHANGED_ELSEWHERE =
  "These tests were changed in another window. The list now shows the latest; check it, then save again.";

const EMPTY: Saved = { version: 0, tests: [], results: [] };
let saved: Saved = EMPTY;
let ids = 0;

export const theirs = {
  get now() {
    return saved;
  },
  change(next: Partial<Saved>) {
    saved = { ...saved, ...next };
  },
  /** An answer comes in, and with the last one the run is over. */
  answer(result: Omit<SkillTestResult, "finishedAt">) {
    const results = [...saved.results.filter(({ testId }) => testId !== result.testId), { ...result, finishedAt: NOW }];
    const over = saved.run?.testIds.every((testId) => results.some((other) => other.testId === testId));
    saved = {
      ...saved,
      results,
      ...(saved.run && over ? { run: { ...saved.run, status: "finished", finishedAt: NOW } } : {}),
    };
  },
};

/** A refusal in words for the person, as the Gateway sends it. */
export function refusal(message: string, status = 400) {
  return new ApiRequestError(`API error ${status}: ${message}`, {
    kind: "http",
    method: "POST",
    path: "/api/v1/capabilities/skills/tests",
    status,
    body: { error: message },
    bodyText: JSON.stringify({ error: message }),
  });
}

const present = ({ workspaceId, skillId }: SkillTestTarget): SkillTestsResponse =>
  structuredClone({ workspaceId, skillId, ...saved });

const answers = {
  fetchSkillTests: async (target: SkillTestTarget) => present(target),
  saveSkillTests: async ({ expectedVersion, tests, ...target }: SkillTestsSaveRequest) => {
    if (expectedVersion !== saved.version) throw refusal(CHANGED_ELSEWHERE);
    const known = saved.tests.map(({ testId }) => testId);
    const next = tests.map((test) => ({
      ...test,
      testId: test.testId && known.includes(test.testId) ? test.testId : `new-${(ids += 1)}`,
    }));
    const kept = next.map(({ testId }) => testId);
    theirs.change({
      version: saved.version + 1,
      tests: next,
      results: saved.results.filter(({ testId }) => kept.includes(testId)),
    });
    return present(target);
  },
  runSkillTests: async ({ workspaceId, skillId, testId }: SkillTestsRunRequest) => {
    const testIds = testId ? [testId] : saved.tests.map((test) => test.testId);
    theirs.change({
      run: { runId: "run-1", status: "running", testIds, startedAt: NOW },
      results: saved.results.filter((result) => !testIds.includes(result.testId)),
    });
    return present({ workspaceId, skillId });
  },
  stopSkillTests: async ({ workspaceId, skillId }: SkillTestsStopRequest) => {
    if (saved.run) theirs.change({ run: { ...saved.run, status: "stopped", finishedAt: NOW } });
    return present({ workspaceId, skillId });
  },
  suggestSkillTests: async (_input: SkillTestsSuggestRequest, _options?: { signal?: AbortSignal }) =>
    ({
      suggestions: [
        { request: "Announce version 3", mustMention: ["new features"] },
        { request: "Write a short changelog", mustMention: ["issue numbers", "date"] },
      ],
      providerId: "anthropic",
      model: "claude-large",
      durationMs: 3_000,
    }) as SkillTestSuggestionsResponse,
};

export const api = {
  fetchSkillTests: vi.fn(answers.fetchSkillTests),
  saveSkillTests: vi.fn(answers.saveSkillTests),
  runSkillTests: vi.fn(answers.runSkillTests),
  stopSkillTests: vi.fn(answers.stopSkillTests),
  suggestSkillTests: vi.fn(answers.suggestSkillTests),
};

const PROVIDERS = [
  provider("anthropic", "Anthropic", ["claude-large", "claude-small"], { hasApiKey: true }),
  provider("local", "On this computer", ["small-model"], { baseUrl: "http://127.0.0.1:1234/v1" }),
  provider("openai", "OpenAI", ["gpt"], {}),
];

export const catalog = {
  loading: false,
  error: null as string | null,
  providers: PROVIDERS,
  loadModelsForProvider: vi.fn(async () => [] as string[]),
  reload: vi.fn(async () => undefined),
};

function provider(
  providerId: string,
  label: string,
  models: string[],
  rest: { hasApiKey?: boolean; baseUrl?: string },
) {
  return { providerId, label, models, defaultModel: models[0], baseUrl: `https://${providerId}.example/v1`, ...rest };
}

export function resetFixture() {
  saved = EMPTY;
  ids = 0;
  for (const name of Object.keys(answers) as Array<keyof typeof answers>) {
    api[name].mockReset().mockImplementation(answers[name] as never);
  }
  Object.assign(catalog, { loading: false, error: null, providers: PROVIDERS });
}

export const TESTS: [SkillTest, SkillTest] = [
  { testId: "a", request: "Summarize this release", mustMention: ["breaking changes", "upgrade steps"] },
  { testId: "b", request: "Write release notes for version 2", mustMention: ["issue numbers"] },
];

export function skill(overrides: Partial<CapabilitySkillItem> = {}): CapabilitySkillItem {
  return {
    skillId: "release-notes",
    name: "Release notes",
    description: "Writes release notes.",
    category: "writing",
    origin: "workspace",
    state: "on",
    callable: true,
    revision: 1,
    switchable: true,
    pinned: false,
    lifecycleState: "approved",
    tags: [],
    ...overrides,
  };
}
