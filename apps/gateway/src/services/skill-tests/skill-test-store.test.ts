import { describe, expect, it } from "vitest";
import { ConflictError } from "@goatcitadel/contracts";
import { SkillTestStore, type SkillTestRecord } from "./skill-test-store.js";
import { memorySettings } from "./skill-test.test-support.js";

const target = { workspaceId: "workspace", skillId: "bundled:reports" };
const withTest = (testId: string) => (record: SkillTestRecord) => ({
  ...record,
  version: record.version + 1,
  tests: [...record.tests, { testId, request: testId, mustMention: ["x"] }],
});

describe("where a skill's tests are kept", () => {
  it("starts empty and keeps what was changed", async () => {
    const store = new SkillTestStore(memorySettings());
    expect(await store.read(target)).toEqual({ schemaVersion: 1, version: 0, tests: [], results: [] });

    await store.change(target, withTest("a"));

    expect(await store.read(target)).toMatchObject({ version: 1, tests: [{ testId: "a" }] });
  });

  it("keeps every workspace and skill apart", async () => {
    const store = new SkillTestStore(memorySettings());
    await store.change(target, withTest("a"));
    expect((await store.read({ ...target, workspaceId: "other" })).tests).toEqual([]);
    expect((await store.read({ ...target, skillId: "bundled:other" })).tests).toEqual([]);
  });

  it("loses no change when two are made at once", async () => {
    const store = new SkillTestStore(memorySettings());
    await Promise.all(["a", "b", "c", "d"].map((id) => store.change(target, withTest(id))));
    const { version, tests } = await store.read(target);
    expect(version).toBe(4);
    expect(tests.map(({ testId }) => testId).sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("applies a change again when another write came in between", async () => {
    const settings = memorySettings();
    const store = new SkillTestStore(settings);
    await store.change(target, withTest("a"));
    const [[key, { json }]] = [...settings.rows] as [[string, { json: string }]];
    const inBetween = JSON.stringify(withTest("b")(JSON.parse(json) as SkillTestRecord));
    let tries = 0;
    await store.change(target, (record) => {
      tries += 1;
      if (tries === 1) settings.rows.set(key, { json: inBetween, updatedAt: "another window" });
      return withTest("c")(record);
    });
    expect((await store.read(target)).tests.map(({ testId }) => testId)).toEqual(["a", "b", "c"]);
  });

  it("writes nothing when there is nothing to change", async () => {
    const settings = memorySettings();
    const store = new SkillTestStore(settings);
    await store.change(target, (record) => record);
    expect(settings.rows.size).toBe(0);
  });

  it("gives up instead of trying forever when no write gets through", async () => {
    const store = new SkillTestStore({ ...memorySettings(), compareAndSet: async () => undefined });
    await expect(store.change(target, withTest("a"))).rejects.toBeInstanceOf(ConflictError);
  });
});
