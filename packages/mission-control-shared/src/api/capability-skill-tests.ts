import type {
  SkillTestsResponse,
  SkillTestsRunRequest,
  SkillTestsSaveRequest,
  SkillTestsStopRequest,
  SkillTestsSuggestRequest,
  SkillTestSuggestionsResponse,
  SkillTestTarget,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

const TESTS_PATH = "/api/v1/capabilities/skills/tests";

/** A skill's own tests in one workspace, with their latest results and the latest run. */
export async function fetchSkillTests(
  { workspaceId, skillId }: SkillTestTarget,
  { signal }: { signal?: AbortSignal } = {},
): Promise<SkillTestsResponse> {
  const query = new URLSearchParams({ workspaceId, skillId });
  return request<SkillTestsResponse>(`${TESTS_PATH}?${query}`, { cache: "no-store", ...(signal ? { signal } : {}) });
}

/** Saves the whole list. A list that is based on an older version is refused with a 400 that says so. */
export async function saveSkillTests(input: SkillTestsSaveRequest): Promise<SkillTestsResponse> {
  return request<SkillTestsResponse>(TESTS_PATH, { method: "PUT", body: JSON.stringify(input) });
}

/** Comes back once the run has started. How far it is shows when the tests are read again. */
export async function runSkillTests(input: SkillTestsRunRequest): Promise<SkillTestsResponse> {
  return request<SkillTestsResponse>(`${TESTS_PATH}/run`, { method: "POST", body: JSON.stringify(input) });
}

export async function stopSkillTests(input: SkillTestsStopRequest): Promise<SkillTestsResponse> {
  return request<SkillTestsResponse>(`${TESTS_PATH}/stop`, { method: "POST", body: JSON.stringify(input) });
}

/** One model call that saves nothing. Ending the request ends the call. */
export async function suggestSkillTests(
  input: SkillTestsSuggestRequest,
  { signal }: { signal?: AbortSignal } = {},
): Promise<SkillTestSuggestionsResponse> {
  return request<SkillTestSuggestionsResponse>(`${TESTS_PATH}/suggest`, {
    method: "POST",
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  });
}
