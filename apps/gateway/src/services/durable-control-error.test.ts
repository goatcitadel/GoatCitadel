import { describe, expect, it } from "vitest";
import { isDurableControlError, isDurableWorkflowTimeout } from "./durable-control-error.js";

describe("isDurableControlError", () => {
  it.each([
    "DurableWorkerInterruptionError",
    "DurableWorkflowTimeoutError",
    "DurableRunPausedError",
    "DurableRunCancelledError",
  ])("recognizes %s", (name) => {
    const error = Object.assign(new Error(name), { name });

    expect(isDurableControlError(error)).toBe(true);
  });

  it.each([
    new Error("ordinary runtime failure"),
    Object.assign(new Error("provider abort"), { name: "AbortError" }),
    { name: "DurableWorkflowTimeoutError" },
    undefined,
  ])("rejects non-durable control values", (candidate) => {
    expect(isDurableControlError(candidate)).toBe(false);
  });
});

describe("isDurableWorkflowTimeout", () => {
  it("recognizes only the durable workflow timeout", () => {
    const named = (name: string) => Object.assign(new Error(name), { name });

    expect(isDurableWorkflowTimeout(named("DurableWorkflowTimeoutError"))).toBe(true);
    for (const candidate of [
      named("DurableWorkerInterruptionError"),
      named("DurableRunPausedError"),
      named("DurableRunCancelledError"),
      named("AbortError"),
      { name: "DurableWorkflowTimeoutError" },
      undefined,
    ])
      expect(isDurableWorkflowTimeout(candidate)).toBe(false);
  });
});
