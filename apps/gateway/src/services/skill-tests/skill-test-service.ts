import { randomUUID } from "node:crypto";
import {
  ValidationError,
  type SkillListItem,
  type SkillTestResult,
  type SkillTestSuggestionsResponse,
  type SkillTestsResponse,
  type SkillTestsRunRequest,
  type SkillTestsSaveRequest,
  type SkillTestsStopRequest,
  type SkillTestsSuggestRequest,
  type SkillTestTarget,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { CallGate } from "./skill-test-gate.js";
import { findSkill, type SkillTestSkills } from "./skill-test-instructions.js";
import type { SkillTestModel } from "./skill-test-model.js";
import { SHUTTING_DOWN, SkillTestRunner } from "./skill-test-runner.js";
import { holdsSecret } from "./skill-test-secrets.js";
import { SkillTestStore, type SavedSkillTestResult, type SkillTestRecord } from "./skill-test-store.js";
import { suggestSkillTests } from "./skill-test-suggestions.js";

const CALLS_AT_ONCE = 2;

const CHANGED_ELSEWHERE =
  "These tests were changed in another window. The list now shows the latest; check it, then save again.";
const HOLDS_A_KEY = "This looks like it contains a key or password. Leave it out: tests are saved and sent to a model.";

export interface SkillTestServiceParts {
  settings: Pick<AsyncStorage["systemSettings"], "get" | "compareAndSet">;
  skills: SkillTestSkills;
  model: SkillTestModel;
}

/** A person's own tests for a skill. A model follows the skill for real, and the code checks what it wrote. */
export class SkillTestService {
  private readonly store: SkillTestStore;
  private readonly model: SkillTestModel;
  /** One line for every skill's calls. */
  private readonly gate = new CallGate(CALLS_AT_ONCE);
  private readonly runner: SkillTestRunner;
  private readonly skills: SkillTestSkills;
  private readonly closing = new AbortController();
  private readonly asking = new Set<Promise<unknown>>();

  public constructor({ settings, skills, model }: SkillTestServiceParts) {
    this.skills = skills;
    this.model = model;
    this.store = new SkillTestStore(settings);
    this.runner = new SkillTestRunner(this.store, skills, model, this.gate);
  }

  public async read(target: SkillTestTarget): Promise<SkillTestsResponse> {
    const [skill, record] = await Promise.all([findSkill(this.skills, target), this.store.read(target)]);
    return this.present(skill, target.workspaceId, record);
  }

  /** Saves the whole list. The results of tests that stay are kept. */
  public async save({ expectedVersion, tests, ...target }: SkillTestsSaveRequest): Promise<SkillTestsResponse> {
    const skill = await findSkill(this.skills, target);
    if (tests.some(({ request, mustMention }) => [request, ...mustMention].some((text) => holdsSecret(text)))) {
      throw new ValidationError({ message: HOLDS_A_KEY });
    }
    const record = await this.store.change(target, (saved) => {
      if (saved.version !== expectedVersion) throw new ValidationError({ message: CHANGED_ELSEWHERE });
      const known = new Set(saved.tests.map(({ testId }) => testId));
      const next = tests.map(({ testId, request, mustMention }) => ({
        // `delete` answers for each id once, so a list that names one twice doesn't end up with twins.
        testId: testId !== undefined && known.delete(testId) ? testId : randomUUID(),
        request,
        mustMention,
      }));
      const kept = new Set(next.map(({ testId }) => testId));
      return {
        ...saved,
        version: saved.version + 1,
        tests: next,
        results: saved.results.filter(({ testId }) => kept.has(testId)),
      };
    });
    this.runner.dropRemoved(record);
    return this.present(skill, target.workspaceId, record);
  }

  /** Starts a run and comes back at once. */
  public async run(request: SkillTestsRunRequest): Promise<SkillTestsResponse> {
    const skill = await findSkill(this.skills, request);
    return this.present(skill, request.workspaceId, await this.runner.start(request));
  }

  /** `onStopped` hears that the run is over, which holds whatever fails after that. */
  public async stop(
    { runId, ...target }: SkillTestsStopRequest,
    onStopped?: () => Promise<void>,
  ): Promise<SkillTestsResponse> {
    // First of all: the skill can have been removed while its tests run.
    const record = await this.runner.stop(target, runId);
    await onStopped?.();
    return this.present(await findSkill(this.skills, target), target.workspaceId, record);
  }

  /** Nothing is saved. `onAsk` hears that a model is about to be asked, which can cost something. */
  public async suggest(
    request: SkillTestsSuggestRequest,
    signal: AbortSignal,
    onAsk?: () => Promise<void>,
  ): Promise<SkillTestSuggestionsResponse> {
    const [skill, { tests }] = await Promise.all([findSkill(this.skills, request), this.store.read(request)]);
    const suggestions = suggestSkillTests({
      skill,
      tests,
      model: this.model,
      gate: this.gate,
      request,
      signal: AbortSignal.any([signal, this.closing.signal]),
      onAsk,
    });
    this.asking.add(suggestions);
    try {
      return await suggestions;
    } finally {
      this.asking.delete(suggestions);
    }
  }

  /** Ends every call, and comes back once none of them can touch the storage any more. */
  public async close(): Promise<void> {
    this.closing.abort(new ValidationError({ message: SHUTTING_DOWN }));
    await this.runner.close();
    await Promise.allSettled(this.asking);
  }

  private present(skill: SkillListItem, workspaceId: string, record: SkillTestRecord): SkillTestsResponse {
    const { version, tests, results, run: saved } = record;
    const files = skill.lifecycle?.provenance?.contentIntegrity;
    const response = {
      workspaceId,
      skillId: skill.skillId,
      version,
      tests,
      results: results.map((result) => presentResult(result, tests, files)),
    };
    if (!saved) return response;
    const { aliveUntil: _internal, ...run } = saved;
    const cutOff = run.status === "running" && !this.runner.isRunning(saved);
    return { ...response, run: cutOff ? { ...run, status: "interrupted" } : run };
  }
}

/**
 * Says when the result is about an older version of the test or of the skill's files. Files that aren't `verified` are
 * no longer the ones that their hash names. Without a hash to compare, it says that instead.
 */
function presentResult(
  { tested, ...result }: SavedSkillTestResult,
  tests: SkillTestRecord["tests"],
  files: { treeSha256: string; verified: boolean } | undefined,
): SkillTestResult {
  const test = tests.find(({ testId }) => testId === result.testId);
  const testChanged = test && JSON.stringify([test.request, test.mustMention]) !== asTested(tested);
  const skillChanged = tested.treeSha256 && files && !(files.verified && files.treeSha256 === tested.treeSha256);
  const changedSince = [...(testChanged ? ["test" as const] : []), ...(skillChanged ? ["skill" as const] : [])];
  return {
    ...result,
    ...(changedSince.length > 0 ? { changedSince } : {}),
    ...(tested.treeSha256 && !files ? { skillUnchecked: true } : {}),
  };
}

function asTested({ request, mustMention }: SavedSkillTestResult["tested"]): string {
  return JSON.stringify([request, mustMention]);
}
