import {
  DEFAULT_AGENT_TEST_CRITERIA,
  type AgentProfileRecord,
  type AgentTestCandidateInput,
  type AgentTestCase,
  type AgentTestCriterion,
  type AgentTestLevel,
  type AgentTestModel,
  type AgentTestRun,
  type AgentTestRunInput,
} from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { useSessionDraft } from "../../../../features/native-routes/library/session-drafts";
import type { AgentSettings } from "../agent-draft";

/** One agent in a test that hasn't started. */
export interface TestCandidate {
  name: string;
  /** What sets it apart: a version, unsaved changes or another model. */
  detail?: string;
  input: AgentTestCandidateInput;
}

export interface TestSetup {
  assignment: string;
  caseId?: string;
  criteria: AgentTestCriterion[];
  level: AgentTestLevel;
  blind: boolean;
  candidates: TestCandidate[];
}

export const EMPTY_SETUP: TestSetup = {
  assignment: "",
  criteria: [...DEFAULT_AGENT_TEST_CRITERIA],
  level: "answer_only",
  blind: true,
  candidates: [],
};

export const NO_AGENT: TestCandidate = { name: "Goatherder", detail: "no agent", input: { kind: "none" } };

/**
 * The test being prepared. It stays in this window while someone moves between an agent and Testing, so leaving the page
 * asks nothing.
 */
export function useTestSetup(workspaceId: string) {
  return useSessionDraft<TestSetup>(
    JSON.stringify(["cockpit-agent-test", getGatewayApiBaseUrl(), workspaceId]),
    EMPTY_SETUP,
    undefined,
    { label: "New test", active: false },
  );
}

export const savedCandidate = ({ agentId, name }: Pick<AgentProfileRecord, "agentId" | "name">): TestCandidate => ({
  name,
  input: { kind: "agent", agentId },
});

export const versionCandidate = (
  { agentId, name }: Pick<AgentProfileRecord, "agentId" | "name">,
  revision: number,
): TestCandidate => ({ name, detail: `version ${revision}`, input: { kind: "version", agentId, revision } });

/** A copy of the settings as they are in the editor now. Later typing doesn't change the test. */
export const draftCandidate = (agent: AgentProfileRecord | undefined, settings: AgentSettings): TestCandidate => ({
  name: settings.name,
  detail: "unsaved draft",
  input: {
    kind: "draft",
    ...(agent ? { agentId: agent.agentId } : {}),
    config: {
      ...settings,
      schemaVersion: 1,
      presetDefaults: agent?.presetDefaults ?? null,
      specialist: settings.specialist ?? null,
    },
  },
});

/** The same agent on a model chosen for this test. */
export const withModel = (candidate: TestCandidate, model: AgentTestModel): TestCandidate => ({
  ...candidate,
  detail: [candidate.detail, model.model].filter(Boolean).join(" · "),
  input: { ...candidate.input, model },
});

const sameSource = ({ input: a }: TestCandidate, { input: b }: TestCandidate) =>
  a.kind === b.kind &&
  ("agentId" in a ? a.agentId : undefined) === ("agentId" in b ? b.agentId : undefined) &&
  (a.kind === "version" ? a.revision : 0) === (b.kind === "version" ? b.revision : 0) &&
  a.model?.providerId === b.model?.providerId &&
  a.model?.model === b.model?.model &&
  a.model?.thinkingLevel === b.model?.thinkingLevel;

/** "Test" on an agent adds it once. A newer draft of the same agent takes the place of the older one. */
export const withCandidate =
  (candidate: TestCandidate) =>
  (setup: TestSetup): TestSetup => ({
    ...setup,
    candidates: [...setup.candidates.filter((entry) => !sameSource(entry, candidate)), candidate],
  });

export const fromCase =
  ({ caseId, assignment, criteria }: AgentTestCase) =>
  (setup: TestSetup): TestSetup => ({ ...setup, caseId, assignment, criteria });

/** The same test again, and who can't be in it: a draft is gone once its test has run. */
export function setupFromRun(run: AgentTestRun): { setup: TestSetup; missing: string[] } {
  const entries = run.results.flatMap(({ candidate }) => (candidate ? [candidate] : []));
  const known = entries.flatMap(({ kind, name, agentId, revision, model, modelChosen }): TestCandidate[] => {
    const { providerId, model: modelId, thinkingLevel } = model ?? {};
    const own = modelChosen && providerId && modelId ? { providerId, model: modelId, thinkingLevel } : undefined;
    const again = (candidate: TestCandidate) => [own ? withModel(candidate, own) : candidate];
    if (kind === "none") return again(NO_AGENT);
    if (!agentId || kind === "draft") return [];
    return again(
      kind === "version" && revision
        ? versionCandidate({ agentId, name }, revision)
        : savedCandidate({ agentId, name }),
    );
  });
  return {
    setup: {
      assignment: run.assignment,
      ...(run.caseId ? { caseId: run.caseId } : {}),
      criteria: run.criteria,
      level: run.level,
      blind: run.blind,
      candidates: known,
    },
    missing: entries.filter(({ kind }) => kind === "draft").map(({ name }) => name),
  };
}

export function toRunInput(setup: TestSetup, workspaceId: string, confirmed: boolean): AgentTestRunInput {
  const { assignment, caseId, criteria, level, blind, candidates } = setup;
  return {
    workspaceId,
    ...(caseId ? { caseId } : {}),
    assignment,
    criteria,
    level,
    // One answer has nobody to be mistaken for.
    blind: blind && candidates.length > 1,
    ...(level === "real_tools" && confirmed ? { confirmRealTools: true } : {}),
    candidates: candidates.map(({ input }) => input),
  };
}
