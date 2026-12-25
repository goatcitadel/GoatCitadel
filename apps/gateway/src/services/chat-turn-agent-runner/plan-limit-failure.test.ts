import { describe, expect, it } from "vitest";
import { ClaudeCliError } from "../claude-code-cli-process.js";
import { extractPlanLimitFailureRecord } from "./plan-limit-failure.js";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const limited = (fields: string) =>
  new Error(`responses request failed (429 Too Many Requests): {"error":{"type":"usage_limit_reached"${fields}}}`);

describe("extractPlanLimitFailureRecord", () => {
  it("prefers the provider's absolute reset time over the countdown", () => {
    const resetsAt = NOW / 1000 + 3_600;
    expect(extractPlanLimitFailureRecord(limited(`,"resets_at":${resetsAt},"resets_in_seconds":60`), NOW)).toEqual({
      resetsAt: "2026-12-23T13:00:00.000Z",
    });
  });

  it("counts down from now when only the countdown was given", () => {
    expect(extractPlanLimitFailureRecord(limited(',"resets_in_seconds":7200'), NOW)).toEqual({
      resetsAt: "2026-12-23T14:00:00.000Z",
    });
  });

  it("reads the limit through a wrapping error", () => {
    const wrapped = new Error("Every model failed", { cause: limited(',"resets_in_seconds":7200') });
    expect(extractPlanLimitFailureRecord(wrapped, NOW)?.resetsAt).toBe("2026-12-23T14:00:00.000Z");
  });

  it("keeps the notice without a time when the time is missing, past or implausibly far away", () => {
    expect(extractPlanLimitFailureRecord(limited(""), NOW)).toEqual({});
    expect(extractPlanLimitFailureRecord(limited(`,"resets_at":${NOW / 1000 - 5}`), NOW)).toEqual({});
    expect(extractPlanLimitFailureRecord(limited(',"resets_in_seconds":99999999'), NOW)).toEqual({});
  });

  it("reads Claude Code's typed limit", () => {
    const at = "2026-12-23T15:00:00.000Z";
    const error = new ClaudeCliError("claude_cli_usage_limited", "Limit", {
      planLimitReached: true,
      planLimitResetsAt: at,
    });
    expect(extractPlanLimitFailureRecord(error, NOW)).toEqual({ resetsAt: at });
    const noTime = new ClaudeCliError("claude_cli_usage_limited", "Limit", { planLimitReached: true });
    expect(extractPlanLimitFailureRecord(noTime, NOW)).toEqual({});
    // Ordinary throttling shares the reason code, but waiting for a plan to reset would not help it.
    const throttled = new ClaudeCliError("claude_cli_usage_limited", "Limit");
    expect(extractPlanLimitFailureRecord(throttled, NOW)).toBeUndefined();
  });

  it("ignores ordinary rate limits and unpaid API accounts", () => {
    expect(extractPlanLimitFailureRecord(new Error("failed (429 Too Many Requests)"), NOW)).toBeUndefined();
    expect(
      extractPlanLimitFailureRecord(new Error('failed (429): {"type":"insufficient_quota"}'), NOW),
    ).toBeUndefined();
    expect(extractPlanLimitFailureRecord("nope", NOW)).toBeUndefined();
  });
});
