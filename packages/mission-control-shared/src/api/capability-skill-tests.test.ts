import { beforeEach, expect, it, vi } from "vitest";
const request = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ version: 1 })));
vi.mock("./client-core.js", () => ({ request }));
import {
  fetchSkillTests,
  runSkillTests,
  saveSkillTests,
  stopSkillTests,
  suggestSkillTests,
} from "./capability-skill-tests.js";

const TESTS = "/api/v1/capabilities/skills/tests";
const target = { workspaceId: "a/b", skillId: "pack/skill id&more" };

beforeEach(() => {
  request.mockClear();
});

it("reads the tests of the encoded workspace and skill, past any cache", async () => {
  const { signal } = new AbortController();
  expect(await fetchSkillTests(target, { signal })).toEqual({ version: 1 });
  expect(request).toHaveBeenCalledWith(`${TESTS}?workspaceId=a%2Fb&skillId=pack%2Fskill+id%26more`, {
    cache: "no-store",
    signal,
  });
});

it("saves the whole list with the version it is based on", async () => {
  const input = { ...target, expectedVersion: 3, tests: [{ request: "Summarize this", mustMention: ["upgrade"] }] };
  await saveSkillTests(input);
  expect(request).toHaveBeenCalledWith(TESTS, { method: "PUT", body: JSON.stringify(input) });
});

it("starts and stops a run", async () => {
  const run = { ...target, testId: "t-1", providerId: "anthropic", model: "claude" };
  await runSkillTests(run);
  expect(request).toHaveBeenLastCalledWith(`${TESTS}/run`, { method: "POST", body: JSON.stringify(run) });

  const stop = { ...target, runId: "r-1" };
  await stopSkillTests(stop);
  expect(request).toHaveBeenLastCalledWith(`${TESTS}/stop`, { method: "POST", body: JSON.stringify(stop) });
});

it("asks for suggestions in a way that can be ended", async () => {
  const { signal } = new AbortController();
  await suggestSkillTests(target, { signal });
  expect(request).toHaveBeenCalledWith(`${TESTS}/suggest`, { method: "POST", body: JSON.stringify(target), signal });
});
