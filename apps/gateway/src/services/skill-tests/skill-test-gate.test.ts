import { describe, expect, it } from "vitest";
import { CallGate } from "./skill-test-gate.js";
import { held } from "./skill-test.test-support.js";

const going = new AbortController().signal;

describe("the line for model calls", () => {
  it("lets a few through at once, and the next one when one is done", async () => {
    const gate = new CallGate(2);
    const calls = [held(), held(), held()];
    const started: number[] = [];
    const done = calls.map(({ promise }, index) =>
      gate.run(going, async () => {
        started.push(index);
        await promise;
        return index;
      }),
    );
    await Promise.resolve();
    expect(started).toEqual([0, 1]);

    calls[1]!.release();
    expect(await done[1]).toBe(1);
    calls[2]!.release();
    expect(await done[2]).toBe(2);
    expect(started).toEqual([0, 1, 2]);

    calls[0]!.release();
    expect(await done[0]).toBe(0);
  });

  it("gives a free place to the one who waited, whenever others come", async () => {
    const gate = new CallGate(1);
    const order: string[] = [];
    let running = 0;
    const call = (name: string) => async () => {
      running += 1;
      expect(running).toBe(1);
      await Promise.resolve();
      order.push(name);
      running -= 1;
    };
    const comeAfter = async (steps: number) => {
      for (let step = 0; step < steps; step += 1) await Promise.resolve();
      await gate.run(going, call("newcomer"));
    };
    const first = gate.run(going, call("first"));
    const waiting = gate.run(going, call("waited"));

    await Promise.all([first, waiting, ...Array.from({ length: 12 }, (_, steps) => comeAfter(steps))]);
    expect(order).toEqual(["first", "waited", ...Array.from({ length: 12 }, () => "newcomer")]);
  });

  it("moves on after a failed call", async () => {
    const gate = new CallGate(1);
    await expect(gate.run(going, () => Promise.reject(new Error("failed")))).rejects.toThrow("failed");
    expect(await gate.run(going, async () => "next")).toBe("next");
  });

  it("lets a stopped call leave without starting it, and keeps the others in line", async () => {
    const gate = new CallGate(1);
    const first = held();
    const running = gate.run(going, () => first.promise);
    const stop = new AbortController();
    let started = false;
    const start = async () => {
      started = true;
    };
    const stopped = gate.run(stop.signal, start);
    const last = gate.run(going, async () => "last");

    stop.abort(new Error("stopped"));
    await expect(stopped).rejects.toThrow("stopped");
    first.release();
    await running;

    expect(await last).toBe("last");
    await expect(gate.run(stop.signal, start)).rejects.toThrow("stopped");
    expect(started).toBe(false);
  });
});
