import { describe, expect, it } from "vitest";
import {
  attachOperatorSummary,
  BundledPostgresLeftRunningError,
  isBundledPostgresLeftRunningError,
  isNonRetryableStartupError,
  NON_RETRYABLE_STARTUP_EXIT_CODE,
  NonRetryableStartupError,
  readOperatorSummary,
  resolveGatewayStartupExitCode,
} from "./startup-errors.js";

describe("gateway startup errors", () => {
  it("maps operator-action configuration failures to the non-retryable exit code", () => {
    const error = new NonRetryableStartupError("repair the managed runtime");

    expect(error.name).toBe("NonRetryableStartupError");
    expect(error.startupFailureKind).toBe("non_retryable_configuration");
    expect(resolveGatewayStartupExitCode(error)).toBe(NON_RETRYABLE_STARTUP_EXIT_CODE);
  });

  it("keeps ordinary startup failures retryable", () => {
    expect(resolveGatewayStartupExitCode(new Error("temporary startup failure"))).toBe(1);
    expect(resolveGatewayStartupExitCode("temporary startup failure")).toBe(1);
  });
});

describe("operator summaries on startup errors", () => {
  it("round-trips a summary and keeps the technical message", () => {
    const error = attachOperatorSummary(new NonRetryableStartupError("port 45432 held"), "Plain words.");
    expect(readOperatorSummary(error)).toBe("Plain words.");
    expect(error.message).toBe("port 45432 held");
    expect(isNonRetryableStartupError(error)).toBe(true);
  });

  it("gives undefined for an error or value without one", () => {
    expect(readOperatorSummary(new Error("x"))).toBeUndefined();
    expect(readOperatorSummary("text")).toBeUndefined();
    expect(readOperatorSummary(undefined)).toBeUndefined();
  });
});

describe("bundled PostgreSQL left running after a failed start", () => {
  it("says the server may still be running and keeps the start failure's message, summary and retry kind", () => {
    const startFailure = attachOperatorSummary(new NonRetryableStartupError("never became reachable"), "Plain words.");
    const stopFailure = new Error("Bundled Postgres docker shutdown failed. daemon went away");

    const error = new BundledPostgresLeftRunningError(startFailure, stopFailure);

    expect(error.message).toContain("never became reachable");
    expect(error.message).toContain("may still be running");
    expect(error.message).toContain("daemon went away");
    expect(error.cause).toBe(startFailure);
    expect(error.stopError).toBe(stopFailure);
    expect(readOperatorSummary(error)).toBe("Plain words.");
    expect(isNonRetryableStartupError(error)).toBe(true);
    expect(isBundledPostgresLeftRunningError(error)).toBe(true);
  });

  it("keeps an ordinary start failure retryable and tells other errors apart", () => {
    const error = new BundledPostgresLeftRunningError(new Error("never became reachable"), "stop timed out");

    expect(error.message).toContain("stop timed out");
    expect(readOperatorSummary(error)).toBeUndefined();
    expect(isNonRetryableStartupError(error)).toBe(false);
    expect(isBundledPostgresLeftRunningError(new Error("never became reachable"))).toBe(false);
    expect(isBundledPostgresLeftRunningError(undefined)).toBe(false);
  });
});
