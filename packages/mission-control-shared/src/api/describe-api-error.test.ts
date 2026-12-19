import { describe, expect, it } from "vitest";
import { ApiRequestError } from "./http-internal";
import {
  describeApiError,
  describeApiErrorText,
  GATEWAY_UNREACHABLE_SUMMARY,
  describeSecretSaveError,
  SECRET_STORE_SAVE_UNAVAILABLE_SUMMARY,
  SECRET_STORE_UNAVAILABLE_SUMMARY,
} from "./describe-api-error";

function httpError(status: number, body?: unknown): ApiRequestError {
  return new ApiRequestError(`API error ${status}: {}`, {
    kind: "http",
    method: "POST",
    path: "/api/v1/x",
    status,
    body,
  });
}

describe("describeApiError", () => {
  it("classifies disabled features and access failures without permission retries", () => {
    for (const code of ["FEATURE_DISABLED", "STATE_CONFLICT"]) {
      expect(describeApiError(httpError(409, { code, details: { flag: "feature" } }))).toMatchObject({
        category: "feature_disabled",
        retryable: false,
      });
    }
    expect(describeApiError(httpError(409, { code: "STATE_CONFLICT" }))).toMatchObject({
      category: "conflict",
      retryable: true,
    });
    expect(describeApiError(httpError(403, { code: "FEATURE_DISABLED", details: { flag: "feature" } }))).toMatchObject({
      category: "permission",
      retryable: false,
    });
    expect(describeApiError(httpError(401))).toMatchObject({ category: "authentication", retryable: false });
    expect(describeApiError(httpError(503))).toMatchObject({ category: "transient", retryable: true });
    expect(
      describeApiError(httpError(409, { code: "FEATURE_DISABLED", details: { flag: "memoryLifecycleAdminV1Enabled" } }))
        .featureFlag,
    ).toBe("memoryLifecycleAdminV1Enabled");
    expect(describeApiError(httpError(503)).featureFlag).toBeUndefined();
  });
  it("turns request failures into plain copy while retaining technical details", () => {
    const error = new ApiRequestError("Network error POST /api/v1/chat/sessions/s/route-preflight: Failed to fetch", {
      kind: "network",
      method: "POST",
      path: "/api/v1/chat/sessions/s/route-preflight",
    });
    const result = describeApiError(error);
    expect(result.summary).toBe(GATEWAY_UNREACHABLE_SUMMARY);
    expect(result.technical).toContain("POST /api/v1/chat/sessions/s/route-preflight");
  });

  it("maps common HTTP failures to actionable copy", () => {
    expect(describeApiError(httpError(401)).summary).toContain("Sign in again");
    expect(describeApiError(httpError(403)).summary).toContain("permission");
    expect(describeApiError(httpError(404)).summary).toContain("Refresh");
    expect(describeApiError(httpError(409)).summary).toContain("Refresh and try again");
    expect(describeApiError(httpError(429)).summary).toContain("Wait a moment");
    expect(describeApiError(httpError(503)).summary).toContain("System health");
  });

  it("keeps readable validation messages but hides request paths", () => {
    expect(describeApiError(httpError(400, { error: "Name is required." })).summary).toBe("Name is required.");
    expect(describeApiError(httpError(422, { error: "API error 422: /api/v1/x" })).summary).toBe(
      "The gateway couldn't complete that request.",
    );
  });

  it("handles plain transport errors and technical messages", () => {
    expect(describeApiError(new TypeError("Failed to fetch")).summary).toBe(GATEWAY_UNREACHABLE_SUMMARY);
    expect(describeApiError(new Error("TypeError: x is undefined")).summary).toBe("Something went wrong. Try again.");
    expect(describeApiError(new Error("Choose a model first.")).summary).toBe("Choose a model first.");
    expect(describeApiError(undefined, "Couldn't load skills.").summary).toBe("Couldn't load skills.");
  });

  it("recognizes stack frames after long blank runs without hiding plain multiline messages", () => {
    const blankLines = "\n".repeat(32_768);
    const message = `Choose a model before your next${blankLines}  attempt.`;
    expect(describeApiError(new Error(message))).toEqual({ summary: message });
    expect(describeApiError(httpError(422, { detail: message })).summary).toBe(message);

    const stack = `${message}\r\n\tat render (app.ts:42)`;
    expect(describeApiError(new Error(stack), "Try again.")).toEqual({ summary: "Try again.", technical: stack });
    const body = { error: `Request failed.${blankLines}at submit (form.ts:10)` };
    expect(describeApiError(httpError(422, body)).summary).toBe("The gateway couldn't complete that request.");
  });

  it("names a switched-off feature instead of reporting an edit conflict", () => {
    const disabled = {
      error: "Feature flag memoryLifecycleAdminV1Enabled is disabled.",
      code: "STATE_CONFLICT",
      details: { flag: "memoryLifecycleAdminV1Enabled" },
    };
    expect(describeApiError(httpError(409, disabled)).summary).toBe(
      "This feature is turned off for this installation.",
    );
    expect(
      describeApiError(httpError(409, { error: "Revision 4 is stale.", code: "STATE_CONFLICT" })).summary,
    ).toContain("Refresh and try again");
  });

  it("reads a stored ApiRequestError message back into plain copy", () => {
    const refused =
      'API error 422: {"error":"Claude Code CLI / claude-sonnet-5-5 does not support deep effort. Choose off effort instead.","code":"FIELD_INVALID","details":{"supportedEfforts":["off"]}}';
    const described = describeApiErrorText(refused);
    expect(described.summary).toBe(
      "Claude Code CLI / claude-sonnet-5-5 does not support deep effort. Choose off effort instead.",
    );
    expect(described.technical).toBe(refused);
    expect(describeApiErrorText('API error 503: {"error":"upstream down"}').summary).toContain("gateway hit an error");
    expect(describeApiErrorText("API error 409: {}").summary).toContain("Refresh and try again");
    expect(describeApiErrorText("API error 400: not json at /api/v1/x").summary).toBe(
      "The gateway couldn't complete that request.",
    );
  });

  it("passes plain sentences through and hides other technical text", () => {
    expect(describeApiErrorText("This chat changed elsewhere. Retry.").summary).toBe(
      "This chat changed elsewhere. Retry.",
    );
    expect(describeApiErrorText("TypeError: x is undefined", "Unable to load.").summary).toBe("Unable to load.");
  });
});

describe("describeApiError secret store", () => {
  it("says it neutrally for any operation, with the Gateway's own plain reason", () => {
    for (const status of [422, 503]) {
      const described = describeApiError(
        httpError(status, {
          error: "OS keychain backend is unavailable on this host",
          code: "SECRET_STORE_UNAVAILABLE",
        }),
      );
      expect(described.summary).toBe(
        `${SECRET_STORE_UNAVAILABLE_SUMMARY} OS keychain backend is unavailable on this host.`,
      );
      expect(described.summary).not.toContain("environment variable");
      expect(described.retryable).toBe(false);
      expect(described.technical).toContain(String(status));
    }
  });

  it("drops a reason that is long or looks like a path or code", () => {
    for (const error of [
      "x".repeat(200),
      "Failed at /home/user/key",
      ["Failed at C:", "Users", "a"].join(String.fromCharCode(92)),
      "TypeError: boom",
    ]) {
      expect(describeApiError(httpError(503, { error, code: "SECRET_STORE_UNAVAILABLE" })).summary).toBe(
        SECRET_STORE_UNAVAILABLE_SUMMARY,
      );
    }
  });

  it("gives the save guidance only through the save helper", () => {
    const refused = httpError(503, { error: "No keychain.", code: "SECRET_STORE_UNAVAILABLE" });
    expect(describeSecretSaveError(refused)).toBe(SECRET_STORE_SAVE_UNAVAILABLE_SUMMARY);
    expect(describeSecretSaveError(httpError(503, { error: "down" }))).toBeUndefined();
    expect(describeSecretSaveError(new Error("x"))).toBeUndefined();
  });
});
