import { ApiRequestError, isApiRequestError, parseApiError } from "./http-internal.js";

export interface ApiErrorDescription {
  summary: string;
  technical?: string;
  category?: "authentication" | "permission" | "feature_disabled" | "conflict" | "transient";
  retryable?: boolean;
  /** The Gateway's own name for the switched-off feature; set only on a `feature_disabled` result. */
  featureFlag?: string;
}

export const GATEWAY_UNREACHABLE_SUMMARY =
  "Can't reach the GoatCitadel gateway. Check that it's running, then try again.";
/** True for any operation: the Gateway's own reason is added after it when it has a plain one. */
export const SECRET_STORE_UNAVAILABLE_SUMMARY =
  "This computer has no secure storage for keys, so GoatCitadel can't do this here.";
/** Only where a key or token is being saved: setting it as an environment variable is the way around. */
export const SECRET_STORE_SAVE_UNAVAILABLE_SUMMARY =
  "This computer has no secure storage for keys, so GoatCitadel can't save this one here. Set it as an environment variable on the computer running GoatCitadel instead.";
const SECRET_STORE_REASON_MAX = 160;
const DEFAULT_FALLBACK = "Something went wrong. Try again.";

export function describeEvidenceReceiptError(error: unknown): string {
  if (isApiRequestError(error) && error.status === 503) {
    const message = readBodyMessage(error.body);
    // This public Gateway message distinguishes missing signing custody from other 503s.
    if (message?.startsWith("OS keychain is unavailable, so the Evidence Receipt signing key")) {
      return "This host cannot build a signed receipt because its OS keychain is unavailable. Existing receipts can still be verified offline.";
    }
  }
  return describeApiError(error).summary;
}

/** Keep request paths, stack traces, and transport details out of operator copy. */
export function describeApiError(error: unknown, fallback = DEFAULT_FALLBACK): ApiErrorDescription {
  if (isApiRequestError(error)) {
    const technical = `${error.method} ${error.path}${error.status ? ` (${error.status})` : ""}: ${error.message}`;
    if (error.kind === "network") {
      return { summary: GATEWAY_UNREACHABLE_SUMMARY, technical };
    }
    if (error.kind === "protocol") {
      return { summary: "The gateway sent a response Mission Control couldn't read. Try again.", technical };
    }
    if (readBodyCode(error.body) === "SECRET_STORE_UNAVAILABLE") {
      return { summary: secretStoreSummary(error.body), technical, retryable: false };
    }
    const bodyMessage = readBodyMessage(error.body);
    if (bodyMessage && readBodyCode(error.body) === "PROTECTED_KEY_UNUSABLE") {
      return { summary: bodyMessage, technical };
    }
    if (error.status === 401) {
      return { summary: summaryForStatus(401, undefined), technical, category: "authentication", retryable: false };
    }
    if (error.status === 403) {
      return {
        summary:
          "You don't have permission to do that. Review Settings > Access before trying again. Anonymous access in auth-none mode cannot use protected operator actions; signed-in callers still need permission.",
        technical,
        category: "permission",
        retryable: false,
      };
    }
    const disabledFlag = error.status === 409 ? readDisabledFeatureFlag(error.body) : undefined;
    if (disabledFlag) {
      return {
        summary: "This feature is turned off for this installation.",
        technical,
        category: "feature_disabled",
        retryable: false,
        featureFlag: disabledFlag,
      };
    }
    return {
      summary: summaryForStatus(error.status, bodyMessage),
      technical,
      ...(error.status === 409 ? { category: "conflict" as const, retryable: true } : {}),
      ...(error.status !== undefined && error.status >= 500 ? { category: "transient" as const, retryable: true } : {}),
    };
  }

  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const trimmed = message.trim();
  if (!trimmed) {
    return { summary: fallback };
  }
  if (looksLikeTransportFailure(trimmed)) {
    return { summary: GATEWAY_UNREACHABLE_SUMMARY, technical: trimmed };
  }
  if (error instanceof Error && error.name === "AbortError") {
    return { summary: "The request timed out. Try again.", technical: trimmed };
  }
  if (looksTechnical(trimmed)) {
    return { summary: fallback, technical: trimmed };
  }
  return { summary: trimmed };
}

const RECORDED_API_ERROR = /^API error (\d{3}):?\s*([\s\S]*)$/u;

/**
 * Operator copy for an error that was kept only as its message string (many controllers store `error.message`).
 * An `ApiRequestError` message is "API error <status>: <body>", so it is read back into its status and body and
 * described like the error itself; any other text gets the same plain-text handling as `describeApiError`.
 */
export function describeApiErrorText(text: string, fallback = DEFAULT_FALLBACK): ApiErrorDescription {
  const match = RECORDED_API_ERROR.exec(text.trim());
  if (!match) return describeApiError(text, fallback);
  const bodyText = match[2] ?? "";
  const status = Number(match[1]);
  const described = describeApiError(
    new ApiRequestError(text, {
      kind: "http",
      method: "",
      path: "",
      status,
      body: parseApiError(bodyText).body,
      bodyText,
    }),
    fallback,
  );
  return { ...described, technical: text };
}

function summaryForStatus(status: number | undefined, bodyMessage: string | undefined): string {
  if (status === 401)
    return "Gateway credentials are missing or expired. Sign in again through Settings > Access to continue.";
  if (status === 403) return "You don't have permission to do that.";
  if (status === 404) return "That item no longer exists. Refresh to see the latest.";
  if (status === 409) return "This changed somewhere else. Refresh and try again.";
  if (status === 413) return "That's too large to send.";
  if (status === 429) return "Too many requests. Wait a moment and try again.";
  if (status !== undefined && status >= 500) return "The gateway hit an error. Try again, or check System health.";
  if (bodyMessage && !looksTechnical(bodyMessage)) return bodyMessage;
  return "The gateway couldn't complete that request.";
}

function readBodyMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  for (const key of ["message", "error", "detail"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/** The neutral sentence, then the Gateway's own plain reason when it gave a short one. */
function secretStoreSummary(body: unknown): string {
  const reason = readBodyMessage(body);
  const plain = reason && reason.length <= SECRET_STORE_REASON_MAX && !looksTechnical(reason) && !/[\\/]/u.test(reason);
  return plain
    ? `${SECRET_STORE_UNAVAILABLE_SUMMARY} ${/[.!?]$/u.test(reason) ? reason : `${reason}.`}`
    : SECRET_STORE_UNAVAILABLE_SUMMARY;
}

/**
 * The sentence for a failed save of a key or token when the cause is missing secure storage, or undefined for any
 * other failure. Only a save call site uses it: the environment variable advice is untrue for a read or a sign-in.
 */
export function describeSecretSaveError(error: unknown): string | undefined {
  return isApiRequestError(error) && readBodyCode(error.body) === "SECRET_STORE_UNAVAILABLE"
    ? SECRET_STORE_SAVE_UNAVAILABLE_SUMMARY
    : undefined;
}

function readBodyCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** Accept the public contract and older Gateways' flagged conflicts. */
function readDisabledFeatureFlag(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as { code?: unknown; details?: unknown };
  if (
    (record.code !== "FEATURE_DISABLED" && record.code !== "STATE_CONFLICT") ||
    !record.details ||
    typeof record.details !== "object"
  )
    return undefined;
  const flag = (record.details as { flag?: unknown }).flag;
  return typeof flag === "string" && flag.trim() ? flag : undefined;
}

function looksLikeTransportFailure(message: string): boolean {
  return /^network error\b/i.test(message) || /failed to fetch|networkerror|econnrefused|load failed/i.test(message);
}

function looksTechnical(message: string): boolean {
  return (
    /\/api\/v\d+\//.test(message) ||
    /^(api|http) error \d{3}/i.test(message) ||
    /\b[A-Za-z]*Error:/.test(message) ||
    hasStackFrame(message)
  );
}

function hasStackFrame(message: string): boolean {
  // Consume each whitespace run once, even when it spans many blank lines without a frame.
  const indentation = /\n\s+/g;
  while (indentation.test(message)) {
    const start = indentation.lastIndex;
    if (message.startsWith("at", start) && /\s/.test(message.charAt(start + 2))) return true;
  }
  return false;
}
