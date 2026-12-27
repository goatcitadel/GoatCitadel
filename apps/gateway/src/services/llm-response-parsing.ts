import { readBoundedResponseText } from "./bounded-response-reader.js";

const PROVIDER_JSON_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
/**
 * Only a backstop, as long as the longest model call may take. Every provider request carries its own time limit in its
 * abort signal, which also ends this read. The time since the header says nothing: a provider may send it at once and
 * then blank lines until the model is done.
 */
const PROVIDER_JSON_RESPONSE_READ_TIMEOUT_MS = 30 * 60_000;

/**
 * Safe JSON parsing for provider HTTP responses.
 *
 * Providers — and the proxies/CDNs in front of them — sometimes return a 200
 * carrying an HTML or plain-text error page instead of JSON. Calling
 * `response.json()` on that throws a bare `SyntaxError` with no context; this
 * helper instead surfaces a provider-attributed error including the HTTP status
 * and a body snippet (the "S19" hardening).
 *
 * Kept in its own module (rather than `llm-service.ts`) so provider adapters can
 * use it without importing the service and forming an import cycle.
 */
export async function parseProviderJsonResponse<T = Record<string, unknown>>(
  action: string,
  response: Response,
): Promise<T> {
  const text = await readBoundedResponseText(response, {
    maxBytes: PROVIDER_JSON_RESPONSE_MAX_BYTES,
    timeoutMs: PROVIDER_JSON_RESPONSE_READ_TIMEOUT_MS,
    label: action,
  });
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    const snippet = text.slice(0, 400).replace(/\s+/g, " ").trim();
    const detail = error instanceof Error ? error.message : String(error);
    const suffix = snippet ? ` — body: ${snippet}` : "";
    throw new Error(
      `${action} returned malformed JSON (${response.status} ${response.statusText}): ${detail}${suffix}`,
      { cause: error },
    );
  }
}
