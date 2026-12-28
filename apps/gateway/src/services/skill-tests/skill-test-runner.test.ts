import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotFoundError } from "@goatcitadel/contracts";
import { createSkillTestBench, held, piece, refusalOf, target, ward } from "./skill-test.test-support.js";

const SUMMARIZE = ["Summarize the release", "breaking changes", "upgrade steps"] as const;
const LIST = ["List the fixes", "issue numbers"] as const;

let bench: Awaited<ReturnType<typeof createSkillTestBench>>;
beforeEach(async () => {
  bench = await createSkillTestBench();
});
afterEach(async () => {
  vi.useRealTimers();
  await bench.dispose();
});

/** Holds the answer to this request until it is released, and answers the others at once. */
function holdAnswer(request: string) {
  const { promise, release } = held<string>();
  bench.models.state.answer = (asked) => (asked.request === request ? promise : "Issue numbers: 12.");
  return release;
}

/** Takes the test with this request off the list. */
async function remove(request: string, by = bench.service) {
  const { version, tests } = await by.read(target);
  const kept = tests.filter((test) => test.request !== request);
  return await by.save({ ...target, expectedVersion: version, tests: kept });
}

/** Runs one test after the other, so that something can happen in between. */
async function oneByOne(between: () => unknown) {
  const other = { ...target, skillId: "bundled:busy" };
  await bench.shelf.write("busy", "# Busy\n\nTake your time.\n");
  const { version } = await bench.service.read(other);
  await bench.service.save({ ...other, expectedVersion: version, tests: [{ request: "Wait", mustMention: ["x"] }] });
  const [first] = await bench.save([...SUMMARIZE], [...LIST]);
  const busy = held<string>();
  const summary = held<string>();
  bench.models.state.answer = ({ request }) =>
    request === "Wait" ? busy.promise : request === SUMMARIZE[0] ? summary.promise : "Issue numbers: 12.";
  await bench.service.run(other);
  await bench.service.run(target);
  await vi.waitFor(() => expect(bench.models.asked).toHaveLength(2));
  await between();
  summary.release("Breaking changes, upgrade steps");
  const read = await bench.ended();
  busy.release("x");
  await bench.ended(other);
  return { first: first!, read };
}

describe("running a skill's tests", () => {
  it("asks the model once for each test, and shows which answers mention everything", async () => {
    const [passing, failing] = await bench.save([...SUMMARIZE], [...LIST]);
    bench.models.state.answer = ({ request }) =>
      request === SUMMARIZE[0] ? "**Breaking  Changes**: none.\nUpgrade steps: `npm i`." : "Fixed a crash.";

    const started = await bench.service.run(target);
    expect(started.run).toMatchObject({ status: "running", testIds: [passing, failing] });
    const { results, run } = await bench.ended();

    expect(bench.models.asked).toHaveLength(2);
    expect(run?.status).toBe("finished");
    expect(run?.finishedAt).toBeTruthy();
    expect(results.find(({ testId }) => testId === passing)).toMatchObject({
      outcome: "passed",
      answer: "**Breaking  Changes**: none.\nUpgrade steps: `npm i`.",
      providerId: "cloud",
      model: "cloud-large",
      costUsd: 0.002,
    });
    expect(results.find(({ testId }) => testId === failing)).toMatchObject({
      outcome: "missing",
      missing: ["issue numbers"],
      answer: "Fixed a crash.",
    });
  });

  it("gives the model Chat's instructions, says that this is a test, and sends the request as it was typed", async () => {
    await bench.save([...SUMMARIZE]);
    await bench.service.run(target);
    await bench.ended();
    const [{ system, request, raw }] = bench.models.asked as [(typeof bench.models.asked)[0]];
    expect(system).toContain("List breaking changes and upgrade steps.");
    expect(system).toMatch(
      /\n\nThis is a test without tools: don't claim to have opened, changed or sent anything\. Where the instructions need a tool, say what you would do with it\.$/u,
    );
    expect(request).toBe("Summarize the release");
    expect(raw.messages.map(({ role }) => role)).toEqual(["system", "user"]);
  });

  it("runs one test alone and keeps the results of the others", async () => {
    const [first, second] = await bench.save([...SUMMARIZE], [...LIST]);
    await bench.service.run(target);
    const before = await bench.ended();
    bench.models.state.answer = () => "Issue numbers: 12.";

    const started = await bench.service.run({ ...target, testId: second });
    expect(started.run?.testIds).toEqual([second]);
    expect(started.results.map(({ testId }) => testId)).toEqual([first]);
    const { results } = await bench.ended();

    expect(bench.models.asked).toHaveLength(3);
    expect(results.find(({ testId }) => testId === first)).toEqual(
      before.results.find(({ testId }) => testId === first),
    );
    expect(results.find(({ testId }) => testId === second)?.outcome).toBe("passed");
  });

  it("asks the model the person picked", async () => {
    await bench.save([...LIST]);
    await bench.service.run({ ...target, providerId: "other", model: "other-medium" });
    expect((await bench.ended()).results[0]).toMatchObject({ providerId: "other", model: "other-medium" });
  });

  it("never asks more than two at once, whatever skill they are for", async () => {
    await bench.shelf.write("notes", "# Notes\n\nTake notes.\n");
    const notes = { ...target, skillId: "bundled:notes" };
    const tests = ["a", "b", "c", "d"].map((request) => ({ request, mustMention: ["x"] }));
    await bench.service.save({ ...target, expectedVersion: 0, tests });
    await bench.service.save({ ...notes, expectedVersion: 0, tests });
    bench.models.state.answer = async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return "x";
    };
    await Promise.all([bench.service.run(target), bench.service.run(notes)]);
    await Promise.all([bench.ended(target), bench.ended(notes)]);
    expect(bench.models.asked).toHaveLength(8);
    expect(bench.models.inFlight.most).toBe(2);
  });

  it("keeps a key that the answer repeats out of what is saved", async () => {
    await bench.save([...LIST]);
    const key = ["sk", "proj", "a1b2c3d4e5f6g7h8i9j0k1l2m3n4"].join("-");
    bench.models.state.answer = () => `Issue numbers: 12. Your key is ${key}.`;
    await bench.service.run(target);
    const { results } = await bench.ended();
    expect(results[0]).toMatchObject({ outcome: "passed", answer: expect.stringContaining("Issue numbers: 12.") });
    expect(JSON.stringify([...bench.settings.rows.values()])).not.toContain(key);
  });

  it("counts what the model wrote, also where the saved answer leaves it out", async () => {
    await bench.save(["How do I sign in?", "Bearer"]);
    bench.models.state.answer = () => "Send the header Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456.";
    await bench.service.run(target);
    const [result] = (await bench.ended()).results;
    expect(result?.answer).not.toContain("Bearer");
    expect(result?.outcome).toBe("passed");
  });
});

describe("a test without an answer", () => {
  it.each([
    ["nothing", "stop", "The model's answer was empty. Try again, or pick another model."],
    ["only thoughts", "length", "The model stopped before its answer was complete. Try again, or pick another model."],
  ])("says so when the model returns %s", async (_what, end, reason) => {
    await bench.save([...LIST]);
    bench.models.state.answer = () => [piece("", end)];
    await bench.service.run(target);
    expect((await bench.ended()).results[0]).toMatchObject({ outcome: "no_answer", reason, model: "cloud-large" });
  });

  it("says why the call failed, and the others still run", async () => {
    const [first, second] = await bench.save([...SUMMARIZE], [...LIST]);
    bench.models.state.answer = ({ request }) => {
      if (request === SUMMARIZE[0]) throw new Error("fetch failed");
      return "Issue numbers: 12.";
    };
    await bench.service.run(target);
    const { results, run } = await bench.ended();
    expect(run?.status).toBe("finished");
    expect(results.find(({ testId }) => testId === first)).toMatchObject({
      outcome: "no_answer",
      reason: "The model provider didn't answer. Try again.",
    });
    expect(results.find(({ testId }) => testId === second)?.outcome).toBe("passed");
  });

  it("marks an answer that was cut off", async () => {
    await bench.save([...LIST]);
    bench.models.state.answer = () => [piece("Fixed a", "length")];
    await bench.service.run(target);
    expect((await bench.ended()).results[0]).toMatchObject({ outcome: "missing", answer: "Fixed a", cutOff: true });
  });

  it("asks no further model once a call's cost can't be recorded", async () => {
    await bench.save([...SUMMARIZE], [...LIST], ["Third", "x"], ["Fourth", "x"]);
    bench.models.state.answer = () => {
      throw Object.assign(new Error("settlement failed"), { name: "ModelUsageSettlementError" });
    };
    await bench.service.run(target);
    const { results, run } = await bench.ended();
    expect(run?.status).toBe("interrupted");
    expect(bench.models.asked.length).toBeLessThanOrEqual(2);
    expect(results[0]).toMatchObject({
      outcome: "no_answer",
      reason: "GoatCitadel couldn't record what this call cost, so it stopped. Try again.",
    });
  });

  it("asks no further model either while that result is still being saved", async () => {
    await bench.save(["First", "x"], ["Second", "x"], ["Third", "x"]);
    const first = held();
    const second = held<string>();
    bench.models.state.answer = ({ request }) =>
      request === "Second"
        ? second.promise
        : first.promise.then(() => {
            throw Object.assign(new Error("settlement failed"), { name: "ModelUsageSettlementError" });
          });
    await bench.service.run(target);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(2));

    const saving = held();
    const { compareAndSet } = bench.settings;
    const write = vi.spyOn(bench.settings, "compareAndSet").mockImplementationOnce(async (...row) => {
      await saving.promise;
      return await compareAndSet(...row);
    });
    first.release();
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    // The place of the second call is free now. The third test waits for one.
    second.release("x");
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    saving.release();
    expect((await bench.ended()).run?.status).toBe("interrupted");
    expect(bench.models.asked.map(({ request }) => request)).toEqual(["First", "Second"]);
  });
});

describe("a run that is refused", () => {
  it("has nothing to run", async () => {
    expect(await refusalOf(bench.service.run(target))).toBe("This skill has no tests yet. Add one first.");
    await bench.save([...LIST]);
    expect(await refusalOf(bench.service.run({ ...target, testId: "gone" }))).toBe(
      "This test is no longer there. Open the skill again to see its tests.",
    );
  });

  it("is for a skill that is off", async () => {
    await bench.save([...LIST]);
    bench.shelf.switchOff("reports");
    expect(await refusalOf(bench.service.run(target))).toBe("This skill is off. Switch it on, then run its tests.");
    expect(bench.models.asked).toEqual([]);
    expect((await bench.service.read(target)).run).toBeUndefined();
  });

  it("would go to a model that a rule blocks", async () => {
    await bench.save([...LIST]);
    bench.models.state.wards = [ward("model.chat.cloud", "deny")];
    expect(await refusalOf(bench.service.run(target))).toBe("A Citadel Ward denies chat with this model provider.");
    expect(bench.models.asked).toEqual([]);
  });

  it("has instructions Chat would refuse for every test, and only then", async () => {
    await bench.shelf.write("reports", `# Reports\n\n${"List every change. ".repeat(1_000)}\n`);
    await bench.save([...LIST]);
    expect(await refusalOf(bench.service.run(target))).toBe(
      "The instructions of this skill are too long for Chat, so its tests can't run. Shorten them first.",
    );
  });

  it("is already going on", async () => {
    await bench.save([...SUMMARIZE]);
    const release = holdAnswer(SUMMARIZE[0]);
    await bench.service.run(target);
    expect(await refusalOf(bench.service.run(target))).toBe(
      "These tests are already running. Wait until they are done, or stop them first.",
    );
    expect(await refusalOf(bench.restart().run(target))).toContain("already running");
    release("x");
    await bench.ended();
  });
});

describe("rules, limits and changes while tests run", () => {
  it("keeps a test on this computer when a rule says so, and names the model that answered", async () => {
    await bench.save([...LIST]);
    bench.models.state.wards = [ward("model.chat.*", "route_local")];
    await bench.service.run(target);
    expect((await bench.ended()).results[0]).toMatchObject({
      providerId: "ollama",
      model: "llama3.2",
      modelNote: "A Citadel Ward keeps this chat on a local model, so it routes to Ollama (llama3.2).",
    });
    expect(bench.models.asked.map(({ providerId }) => providerId)).toEqual(["ollama"]);
  });

  it.each([
    [
      "a rule blocks the provider",
      () => (bench.models.state.wards = [ward("model.chat.cloud", "deny")]),
      "A Citadel Ward denies chat with this model provider.",
    ],
    [
      "the spending limit is reached",
      () => (bench.models.state.spendingStop = "Today's spending limit is reached."),
      "Today's spending limit is reached.",
    ],
    [
      "the skill is switched off",
      () => bench.shelf.switchOff("reports"),
      "This skill is off. Switch it on, then run its tests.",
    ],
  ])("sends nothing more after %s between two tests", async (_what, change, reason) => {
    const { first, read } = await oneByOne(change);
    expect(bench.models.asked.map(({ request }) => request)).toEqual(["Wait", SUMMARIZE[0]]);
    expect(read.run?.status).toBe("finished");
    expect(read.results.find(({ testId }) => testId === first)?.outcome).toBe("passed");
    const refused = read.results.find(({ testId }) => testId !== first);
    expect(refused).toMatchObject({ outcome: "no_answer", reason });
    expect(refused).not.toHaveProperty("model");
  });

  it("uses the skill as it is now for the next test, and marks the result of the older text", async () => {
    const { first, read } = await oneByOne(() =>
      bench.shelf.write("reports", "# Reports\n\nName every issue number.\n"),
    );
    expect(bench.models.asked[1]!.system).toContain("List breaking changes");
    expect(bench.models.asked[2]!.system).toContain("Name every issue number.");
    expect(read.results.find(({ testId }) => testId === first)?.changedSince).toEqual(["skill"]);
    expect(read.results.find(({ testId }) => testId !== first)).not.toHaveProperty("changedSince");
  });

  it("uses a test as it is now, and skips one that was removed", async () => {
    const { read } = await oneByOne(async () => {
      const { version, tests } = await bench.service.read(target);
      await bench.service.save({
        ...target,
        expectedVersion: version,
        tests: [{ ...tests[1]!, request: "List the fixes, please" }],
      });
    });
    expect(bench.models.asked[2]!.request).toBe("List the fixes, please");
    expect(read.results).toHaveLength(1);
    expect(read.results[0]).toMatchObject({ testId: read.tests[0]!.testId, outcome: "passed" });
  });

  it("ends the call of a test that is removed, and goes on with the others", async () => {
    const [, second] = await bench.save([...SUMMARIZE], [...LIST]);
    const [removed, kept] = [held<string>(), held<string>()];
    bench.models.state.answer = ({ request }) => (request === LIST[0] ? kept : removed).promise;
    await bench.service.run(target);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(2));

    expect((await remove(SUMMARIZE[0])).run?.status).toBe("running");
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(1));
    kept.release("Issue numbers: 12.");
    const { results, run } = await bench.ended();
    expect(run?.status).toBe("finished");
    expect(results).toMatchObject([{ testId: second, outcome: "passed" }]);
  });

  it("is over once its last test is removed, without waiting for the model", async () => {
    const [first] = await bench.save([...SUMMARIZE], [...LIST]);
    holdAnswer(SUMMARIZE[0]);
    await bench.service.run({ ...target, testId: first });
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(1));

    await remove(SUMMARIZE[0]);
    expect((await bench.ended()).run?.status).toBe("finished");
    expect(bench.models.inFlight.now).toBe(0);
    await bench.service.run(target);
    expect((await bench.ended()).results).toMatchObject([{ outcome: "passed" }]);
  });
});

describe("a run that ends early", () => {
  it("keeps what came in when it is stopped, and takes nothing after that", async () => {
    const [slow, quick] = await bench.save([...SUMMARIZE], [...LIST]);
    const release = holdAnswer(SUMMARIZE[0]);
    const { run } = await bench.service.run(target);
    await vi.waitFor(async () => expect((await bench.service.read(target)).results).toHaveLength(1));

    const stopped = await bench.service.stop({ ...target, runId: run!.runId });
    release("Breaking changes, upgrade steps");
    expect(stopped.run?.status).toBe("stopped");
    expect(stopped.results.map(({ testId }) => testId)).toEqual([quick]);
    expect(bench.models.inFlight.now).toBe(0);

    const later = await bench.service.read(target);
    expect(later).toEqual(stopped);
    expect(later.results.some(({ testId }) => testId === slow)).toBe(false);
  });

  it("can be stopped twice, and from another process", async () => {
    await bench.save([...SUMMARIZE]);
    holdAnswer(SUMMARIZE[0]);
    const { run } = await bench.service.run(target);
    const stop = { ...target, runId: run!.runId };
    expect((await bench.restart().stop(stop)).run?.status).toBe("stopped");
    expect((await bench.service.stop(stop)).run?.status).toBe("stopped");
    expect(bench.models.inFlight.now).toBe(0);
  });

  it("notices by itself that another process stopped it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval", "Date"] });
    await bench.save([...SUMMARIZE]);
    holdAnswer(SUMMARIZE[0]);
    const { run } = await bench.service.run(target);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(1));
    await bench.restart().stop({ ...target, runId: run!.runId });
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(0));
  });

  it.each<[string, () => unknown, string]>([
    ["its test", async () => await remove(SUMMARIZE[0], bench.restart()), "finished"],
    ["its skill", () => bench.shelf.uninstall("reports"), "interrupted"],
  ])("notices by itself that %s was removed somewhere else", async (_what, removeIt, status) => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval", "Date"] });
    await bench.save([...SUMMARIZE]);
    holdAnswer(SUMMARIZE[0]);
    await bench.service.run(target);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(1));
    await removeIt();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(0));
    await bench.shelf.write("reports", "# Reports\n\nBack again.\n");
    expect((await bench.ended()).run?.status).toBe(status);
  });

  it("can be stopped after its skill was removed", async () => {
    await bench.save([...SUMMARIZE]);
    holdAnswer(SUMMARIZE[0]);
    const { run } = await bench.service.run(target);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(1));
    bench.shelf.uninstall("reports");
    await expect(bench.service.stop({ ...target, runId: run!.runId })).rejects.toBeInstanceOf(NotFoundError);
    expect(bench.models.inFlight.now).toBe(0);
  });

  it("doesn't keep an answer that comes in after another process stopped it", async () => {
    await bench.save([...SUMMARIZE], [...LIST]);
    const answer = held<string>();
    bench.models.state.answer = () => answer.promise;
    const { run } = await bench.service.run(target);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(2));
    await bench.restart().stop({ ...target, runId: run!.runId });
    answer.release("breaking changes");
    await vi.waitFor(() => expect(bench.models.usage.size).toBe(2));
    await bench.service.close();
    expect(await bench.restart().read(target)).toMatchObject({ results: [], run: { status: "stopped" } });
  });

  it("is marked as cut off when GoatCitadel shuts down", async () => {
    await bench.save([...SUMMARIZE], [...LIST]);
    holdAnswer(SUMMARIZE[0]);
    await bench.service.run(target);
    await vi.waitFor(async () => expect((await bench.service.read(target)).results).toHaveLength(1));
    await bench.service.close();
    const after = await bench.restart().read(target);
    expect(after.run?.status).toBe("interrupted");
    expect(after.results).toHaveLength(1);
    expect(await refusalOf(bench.service.run(target))).toBe("GoatCitadel is shutting down. Try again once it's back.");
  });

  it("doesn't stay running after a crash, and can run again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    await bench.save([...SUMMARIZE]);
    holdAnswer(SUMMARIZE[0]);
    await bench.service.run(target);
    const crashed = [...bench.settings.rows.entries()];
    const restarted = bench.restart();
    expect((await restarted.read(target)).run?.status).toBe("running");

    // The process that ran it is gone: its last write is all that is left.
    await bench.service.close();
    crashed.forEach(([key, row]) => bench.settings.rows.set(key, row));
    vi.setSystemTime(Date.now() + 31_000);
    expect((await restarted.read(target)).run?.status).toBe("interrupted");

    bench.models.state.answer = () => "Breaking changes, upgrade steps";
    await restarted.run(target);
    const again = await bench.ended(target, restarted);
    expect(again.run?.status).toBe("finished");
    expect(again.results[0]?.outcome).toBe("passed");
  });

  it("ends its calls when it can't say any more that it is alive", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval", "Date"] });
    await bench.save([...SUMMARIZE]);
    holdAnswer(SUMMARIZE[0]);
    await bench.service.run(target);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(1));
    const write = vi.spyOn(bench.settings, "compareAndSet");
    const failFor = async (seconds: number) => {
      write.mockRejectedValue(new Error("the storage is away"));
      await vi.advanceTimersByTimeAsync(seconds * 1_000);
      write.mockRestore();
    };
    // Once is not enough to end them: the next mark is saved in time.
    await failFor(10);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bench.models.inFlight.now).toBe(1);
    expect((await bench.restart().read(target)).run?.status).toBe("running");

    vi.spyOn(bench.settings, "compareAndSet").mockRejectedValue(new Error("the storage is away"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(bench.models.inFlight.now).toBe(1);
    // From now on another GoatCitadel may start the same tests.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(0));
    expect((await bench.restart().read(target)).run?.status).toBe("interrupted");
  });

  it("does not dispatch a queued call after a wall-clock jump past the lease", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { read } = await oneByOne(() => vi.setSystemTime(Date.now() + 60_000));
    expect(bench.models.asked.map(({ request }) => request)).toEqual(["Wait", SUMMARIZE[0]]);
    expect(read.run?.status).toBe("interrupted");
    expect(read.results).toEqual([]);
  });

  it("joins the pending renewal before shutdown and never starts a second one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval", "Date"] });
    await bench.save([...SUMMARIZE]);
    holdAnswer(SUMMARIZE[0]);
    await bench.service.run(target);
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(1));
    const original = bench.settings.compareAndSet.bind(bench.settings);
    const unblock = held();
    const write = vi.spyOn(bench.settings, "compareAndSet").mockImplementation(async (...args) => {
      await unblock.promise;
      return await original(...args);
    });
    let closed = false;
    const closing = () =>
      bench.service.close().then(() => {
        closed = true;
      });
    let ended: Promise<void> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(write).toHaveBeenCalledTimes(1);
      ended = closing();
      await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(0));
      expect(closed).toBe(false);
    } finally {
      unblock.release();
      await ended;
      write.mockRestore();
    }
    expect(closed).toBe(true);
  });

  it("goes on when only the mark before a call could be saved", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval", "Date"] });
    const late = held<string>();
    const { read } = await oneByOne(async () => {
      const answered = bench.models.state.answer;
      bench.models.state.answer = (asked) => (asked.request === LIST[0] ? late.promise : answered(asked));
      const write = vi.spyOn(bench.settings, "compareAndSet").mockRejectedValue(new Error("the storage is away"));
      await vi.advanceTimersByTimeAsync(25_000);
      write.mockRestore();
      // The second test starts once the first is answered, and its mark is the first one saved in 25 seconds.
      setTimeout(async () => {
        await vi.waitFor(() => expect(bench.models.asked).toHaveLength(3));
        await vi.advanceTimersByTimeAsync(10_000);
        late.release("Issue numbers: 12.");
      });
    });
    expect(read.run?.status).toBe("finished");
    expect(read.results.map(({ outcome }) => outcome)).toEqual(["passed", "passed"]);
  });

  it("stays alive for as long as its model takes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval", "Date"] });
    await bench.save([...SUMMARIZE]);
    const release = holdAnswer(SUMMARIZE[0]);
    await bench.service.run(target);
    const other = bench.restart();
    for (let minute = 0; minute < 3; minute += 1) {
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await other.read(target)).run?.status).toBe("running");
    }
    release("Breaking changes, upgrade steps");
    expect((await bench.ended()).results[0]?.outcome).toBe("passed");
  });
});
