import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { NotFoundError } from "@goatcitadel/contracts";
import { createSkillTestBench, held, refusalOf, target } from "./skill-test.test-support.js";

const REPORTS = "# Reports\n\nList breaking changes and upgrade steps.\n";

let bench: Awaited<ReturnType<typeof createSkillTestBench>>;
beforeEach(async () => {
  bench = await createSkillTestBench();
});
afterEach(() => bench.dispose());

describe("a skill's saved tests", () => {
  it("start empty", async () => {
    expect(await bench.service.read(target)).toEqual({ ...target, version: 0, tests: [], results: [] });
    expect(bench.settings.rows.size).toBe(0);
  });

  it("can be written while the skill is off", async () => {
    bench.shelf.switchOff("reports");
    await bench.save(["List the fixes", "issue numbers"]);
    expect((await bench.service.read(target)).tests).toMatchObject([
      { request: "List the fixes", mustMention: ["issue numbers"] },
    ]);
  });

  it("keep their ids when others are added, changed or removed", async () => {
    const [first, second] = await bench.save(["One", "a"], ["Two", "b"]);
    const { version } = await bench.service.read(target);
    const saved = await bench.service.save({
      ...target,
      expectedVersion: version,
      tests: [
        { request: "New", mustMention: ["n"] },
        { testId: second, request: "Two, changed", mustMention: ["b", "c"] },
      ],
    });
    expect(saved.version).toBe(version + 1);
    expect(saved.tests).toEqual([
      { testId: expect.any(String), request: "New", mustMention: ["n"] },
      { testId: second, request: "Two, changed", mustMention: ["b", "c"] },
    ]);
    expect([first, second]).not.toContain(saved.tests[0]?.testId);
  });

  it("get an id of their own when a list names one twice or makes one up", async () => {
    const [known] = await bench.save(["One", "a"]);
    const { version } = await bench.service.read(target);
    const { tests } = await bench.service.save({
      ...target,
      expectedVersion: version,
      tests: [
        { testId: known, request: "One", mustMention: ["a"] },
        { testId: known, request: "Twin", mustMention: ["a"] },
        { testId: "made-up", request: "Other", mustMention: ["a"] },
      ],
    });
    expect(tests[0]?.testId).toBe(known);
    expect(new Set([...tests.map(({ testId }) => testId), "made-up"]).size).toBe(4);
  });

  it("aren't overwritten from a window that shows an older list", async () => {
    const { version } = await bench.service.read(target);
    await bench.save(["From the other window", "a"]);
    const refused = bench.service.save({
      ...target,
      expectedVersion: version,
      tests: [{ request: "From this window", mustMention: ["b"] }],
    });
    expect(await refusalOf(refused)).toBe(
      "These tests were changed in another window. The list now shows the latest; check it, then save again.",
    );
    expect((await bench.service.read(target)).tests).toMatchObject([{ request: "From the other window" }]);
  });

  it("let only one of two saves at the same moment through", async () => {
    const save = (request: string) =>
      bench.service.save({ ...target, expectedVersion: 0, tests: [{ request, mustMention: ["a"] }] });
    const outcomes = await Promise.allSettled([save("One"), save("Two")]);
    expect(outcomes.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await bench.service.read(target)).tests).toHaveLength(1);
  });

  it("don't take a key or password", async () => {
    const key = `sk-ant-api03-${"a1B2".repeat(20)}`;
    for (const test of [
      { request: `Log in with ${key}`, mustMention: ["a"] },
      { request: "Log in", mustMention: ["a", key] },
    ]) {
      expect(await refusalOf(bench.service.save({ ...target, expectedVersion: 0, tests: [test] }))).toBe(
        "This looks like it contains a key or password. Leave it out: tests are saved and sent to a model.",
      );
    }
    expect(bench.settings.rows.size).toBe(0);
  });

  it("don't take a password that GoatCitadel itself uses, even when it looks like any other word", async () => {
    vi.stubEnv("ACME_API_KEY", "seven-garden-lanterns");
    onTestFinished(() => void vi.unstubAllEnvs());
    const test = { request: "Log in with seven-garden-lanterns", mustMention: ["a"] };
    expect(await refusalOf(bench.service.save({ ...target, expectedVersion: 0, tests: [test] }))).toContain(
      "This looks like it contains a key or password.",
    );
    expect(bench.settings.rows.size).toBe(0);
  });

  it("may name a bearer token without holding one", async () => {
    await bench.save(["How do I send a Bearer token?", "bearer authentication"]);
    expect((await bench.service.read(target)).tests).toMatchObject([
      { request: "How do I send a Bearer token?", mustMention: ["bearer authentication"] },
    ]);
    const real = { request: "Send this", mustMention: ["Bearer abc123def456ghi789jkl"] };
    expect(await refusalOf(bench.service.save({ ...target, expectedVersion: 1, tests: [real] }))).toContain(
      "looks like it contains a key",
    );
  });

  it("belong to one workspace and one skill", async () => {
    await bench.shelf.write("letters", "# Letters\n\nWrite letters.\n");
    await bench.save(["One", "a"]);
    const others = [
      { ...target, workspaceId: "other" },
      { ...target, skillId: "bundled:letters" },
    ];
    for (const other of others) expect((await bench.service.read(other)).tests).toEqual([]);
  });

  it("don't exist for a skill of another workspace", async () => {
    await bench.shelf.write("private", "# Private\n\nOnly here.\n", { onlyIn: "elsewhere" });
    const hidden = { ...target, skillId: "bundled:private" };
    const { signal } = new AbortController();
    const tries = [
      bench.service.read(hidden),
      bench.service.save({ ...hidden, expectedVersion: 0, tests: [] }),
      bench.service.run(hidden),
      bench.service.stop({ ...hidden, runId: "run" }),
      bench.service.suggest(hidden, signal),
    ];
    for (const result of await Promise.allSettled(tries)) {
      expect(result).toMatchObject({ status: "rejected", reason: expect.any(NotFoundError) });
    }
    expect(bench.settings.rows.size).toBe(0);
    expect(bench.models.asked).toEqual([]);
  });
});

describe("the results of a skill's tests", () => {
  beforeEach(() => {
    bench.models.state.answer = ({ request }) => `${request}: breaking changes`;
  });

  it("are still there after a restart", async () => {
    await bench.save(["One", "breaking changes"], ["Two", "issue numbers"]);
    await bench.service.run(target);
    const before = await bench.ended();
    expect(before.results.map(({ outcome }) => outcome)).toEqual(["passed", "missing"]);
    expect(await bench.restart().read(target)).toEqual(before);
  });

  it("go when their test goes, and stay when another one does", async () => {
    const [first, second] = await bench.save(["One", "a"], ["Two", "b"]);
    await bench.service.run(target);
    const { version, tests } = await bench.ended();
    const saved = await bench.service.save({
      ...target,
      expectedVersion: version,
      tests: tests.filter(({ testId }) => testId === second),
    });
    expect(saved.results.map(({ testId }) => testId)).toEqual([second]);
    expect(saved.results.map(({ testId }) => testId)).not.toContain(first);
  });

  it("say that the test was changed, until it says the same again", async () => {
    await bench.save(["One", "breaking changes"]);
    await bench.service.run(target);
    const { version, tests } = await bench.ended();
    const [test] = tests;
    const change = async (expectedVersion: number, mustMention: string[]) =>
      await bench.service.save({ ...target, expectedVersion, tests: [{ ...test!, mustMention }] });

    const changed = await change(version, ["breaking changes", "dates"]);
    expect(changed.results).toMatchObject([{ outcome: "passed", changedSince: ["test"] }]);

    const undone = await change(changed.version, ["breaking changes"]);
    expect(undone.results[0]).not.toHaveProperty("changedSince");
  });

  it("say that the skill was changed", async () => {
    await bench.save(["One", "breaking changes"]);
    await bench.service.run(target);
    expect((await bench.ended()).results[0]).not.toHaveProperty("changedSince");

    await bench.shelf.write("reports", `${REPORTS}\nName the issue numbers too.\n`);
    expect((await bench.service.read(target)).results).toMatchObject([{ changedSince: ["skill"] }]);
  });

  it("say that the skill was changed when its files are no longer the ones that were checked", async () => {
    await bench.save(["One", "breaking changes"]);
    await bench.service.run(target);
    await bench.ended();
    await bench.shelf.write("reports", `${REPORTS}\nName the issue numbers too.\n`, { approve: false });
    expect((await bench.service.read(target)).results).toMatchObject([{ changedSince: ["skill"] }]);
  });

  it("say when the skill's files can't be compared any more", async () => {
    await bench.save(["One", "breaking changes"]);
    await bench.service.run(target);
    expect((await bench.ended()).results[0]).not.toHaveProperty("skillUnchecked");
    bench.shelf.loseFiles("reports");
    const [result] = (await bench.service.read(target)).results;
    expect(result).toMatchObject({ outcome: "passed", skillUnchecked: true });
    expect(result).not.toHaveProperty("changedSince");
  });

  it("don't give away what is only kept for later", async () => {
    const answer = held<string>();
    bench.models.state.answer = () => answer.promise;
    await bench.save(["One", "a"]);
    const { run } = await bench.service.run(target);
    expect(Object.keys(run ?? {}).sort()).toEqual(["runId", "startedAt", "status", "testIds"]);
    answer.release("a");
    const { results } = await bench.ended();
    expect(results[0]).not.toHaveProperty("tested");
  });
});

describe("suggestions for a skill's tests", () => {
  it("end when GoatCitadel shuts down", async () => {
    bench.models.state.answer = () => held<string>().promise;
    const refusal = refusalOf(bench.service.suggest(target, new AbortController().signal));
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(1));
    await bench.service.close();
    expect(bench.models.inFlight.now).toBe(0);
    expect(await refusal).toBe("GoatCitadel is shutting down. Try again once it's back.");
  });
});
