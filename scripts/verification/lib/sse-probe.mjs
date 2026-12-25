import { setTimeout as delay } from "node:timers/promises";

const STREAM_LIMIT_MS = 8_000;
const OVERALL_LIMIT_MS = 180_000;
const LIVENESS_INTERVAL_MS = 250;
const LIVENESS_TIMEOUT_MS = 1_000;
const PREVIEW_LIMIT = 4096;

/**
 * Opens an SSE route and reads until it reports ready, reports a replay gap, or has sent enough to judge.
 *
 * The stream gets `streamLimitMs` of time in which the Gateway answers `/livez`. That route does no I/O, so a stream
 * stuck behind a lock or a query still fails on time, while a slow disk that freezes the whole process (SQLite commits
 * run on its event loop) is not mistaken for a stuck stream. `overallLimitMs` bounds a Gateway that never recovers.
 *
 * Throws on a timeout, and never returns it as a status: callers read a missing 2xx as "access denied".
 */
export async function requestSseProbe(url, options = {}) {
  const controller = new AbortController();
  const progress = { status: undefined, preview: "" };
  const watching = watchStream(url, options, controller, progress);
  try {
    const response = await fetch(url, { headers: options.headers ?? {}, signal: controller.signal });
    progress.status = response.status;
    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      // Exactly one read is pending at a time. A read abandoned to a timer would still consume the next chunk.
      while (!isConclusive(progress.preview)) {
        const next = await reader.read();
        if (next.done) break;
        progress.preview += decoder.decode(next.value, { stream: true });
      }
    }
    return { ok: response.ok, status: response.status, preview: progress.preview };
  } finally {
    controller.abort();
    await watching;
  }
}

function isConclusive(preview) {
  return (
    preview.length >= PREVIEW_LIMIT || preview.includes("event: replay-gap") || preview.includes("event: stream-ready")
  );
}

async function watchStream(url, options, controller, progress) {
  const streamLimitMs = options.streamLimitMs ?? STREAM_LIMIT_MS;
  const overallLimitMs = options.overallLimitMs ?? OVERALL_LIMIT_MS;
  const livenessUrl = new URL("/livez", url);
  const startedAt = performance.now();
  let answeringMs = 0;
  while (!controller.signal.aborted) {
    const tickStartedAt = performance.now();
    await delay(options.livenessIntervalMs ?? LIVENESS_INTERVAL_MS, undefined, { signal: controller.signal }).catch(
      () => undefined,
    );
    const answered = await answersLiveness(
      livenessUrl,
      options.livenessTimeoutMs ?? LIVENESS_TIMEOUT_MS,
      controller.signal,
    );
    if (controller.signal.aborted) return;
    const now = performance.now();
    if (answered) answeringMs += now - tickStartedAt;
    if (answeringMs >= streamLimitMs || now - startedAt >= overallLimitMs) {
      controller.abort(describeTimeout(url, progress, now - startedAt, answeringMs));
    }
  }
}

async function answersLiveness(livenessUrl, timeoutMs, signal) {
  try {
    const response = await fetch(livenessUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
    await response.arrayBuffer();
    return true;
  } catch {
    // No answer in time is the finding; a Gateway that died also fails the stream request itself.
    return false;
  }
}

function describeTimeout(url, progress, elapsedMs, answeringMs) {
  const received =
    progress.status === undefined
      ? "no response headers"
      : `HTTP ${progress.status} and ${progress.preview.length} characters, but the stream never reported ready`;
  const gateway =
    answeringMs > 0
      ? `the Gateway was answering other requests for ${Math.round(answeringMs)}ms of that`
      : "the Gateway answered no other request in that time";
  return new Error(
    `SSE probe of ${new URL(url).pathname} timed out after ${Math.round(elapsedMs)}ms with ${received}; ${gateway}`,
  );
}
