import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { verificationErrorDiagnostic, writeJson } from "../shared.mjs";
import { readBrowserSseDiagnostics } from "./browser-helpers.mjs";

export const REPLAY_SCENARIO = "realtime-truth.explicit-compatibility-replay-gap";
const CURSOR_KEY = "goatcitadel.events.cursor.v1";

// A stalled renderer cannot enforce a deadline on its own page.evaluate().
// Time out in Node so the owner can release the route and close the browser.
async function boundBrowserRead(read, description) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`realtime-truth timed out reading ${description}`)), 5000);
  });
  try {
    return await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function replayStorageState(uiUrl, staleCursor) {
  if (!/^[1-9]\d*$/.test(String(staleCursor)) || !Number.isSafeInteger(Number(staleCursor))) {
    throw new Error("realtime-truth requires a positive stale cursor");
  }
  return {
    cookies: [],
    origins: [{ origin: new URL(uiUrl).origin, localStorage: [{ name: CURSOR_KEY, value: String(staleCursor) }] }],
  };
}

// Observe the browser's stream independently of the HTTP and SSE probes run by Node.
// Keep request IDs in memory only. URLs can contain bridge tokens.
export async function observeReplayStream(page, gatewayUrl, staleCursor) {
  const endpoint = new URL("/api/v1/events/stream", gatewayUrl);
  const isStream = (url) => url.origin === endpoint.origin && url.pathname === endpoint.pathname;
  const network = await page.context().newCDPSession(page);
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const evidence = { expectedCursor: Number(staleCursor), requests: 0 };
  let firstId;
  let reconnectId;
  let violation;

  network.on("Network.requestWillBeSent", ({ type, requestId, request }) => {
    if (violation || type !== "EventSource" || request.method !== "GET") return;
    const url = new URL(request.url);
    if (!isStream(url)) return;
    evidence.requests++;
    if (evidence.requests === 1) {
      firstId = requestId;
      evidence.firstRequestMs = elapsed();
      const cursors = url.searchParams.getAll("afterCursor");
      evidence.requestedCursor = /^\d{1,16}$/.test(cursors[0]) ? Number(cursors[0]) : null;
      if (cursors.length !== 1 || cursors[0] !== String(staleCursor)) {
        violation = "the first browser stream did not request the seeded cursor";
      }
    } else if (evidence.requests === 2) {
      reconnectId = requestId;
      if (url.searchParams.has("afterCursor")) violation = "the reconnect retained a cursor after the gap";
    } else {
      violation = "the browser opened an unexpected additional stream during replay recovery";
    }
  });
  network.on("Network.eventSourceMessageReceived", ({ requestId, eventName, data }) => {
    if (violation || (requestId !== firstId && requestId !== reconnectId)) return;
    if (eventName !== "replay-gap" && eventName !== "stream-ready") return;
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      violation = `the browser received a malformed ${eventName} event`;
      return;
    }
    if (requestId === firstId) {
      if (eventName !== "replay-gap") {
        violation = "the stale stream became ready without a replay gap";
      } else if (payload?.error !== "replay_gap" || payload.requestedCursor !== evidence.expectedCursor) {
        violation = "the browser replay gap did not match the seeded cursor";
      } else {
        evidence.replayGapMs = elapsed();
      }
      return;
    }
    if (eventName !== "stream-ready" || evidence.releasedMs === undefined) {
      violation = "the replacement stream did not become ready after release";
      return;
    }
    evidence.lastSentSequence = Number.isSafeInteger(payload?.lastSentSequence) ? payload.lastSentSequence : null;
    evidence.streamReadyMs = elapsed();
  });
  await network.send("Network.enable");

  // Let the real gap reach the client. Pause only its next connection so a fast
  // replay cannot erase the recovery label while Activity is still mounting.
  const gate = Promise.withResolvers();
  let streams = 0;
  const intercept = async (route) => {
    const request = route.request();
    if (request.resourceType() === "eventsource" && request.method() === "GET" && ++streams === 2) {
      evidence.reconnectHeldMs = elapsed();
      await gate.promise;
    }
    await route.continue();
  };
  await page.route(isStream, intercept);

  async function waitFor(check, description) {
    const deadline = performance.now() + 15_000;
    while (!check() && !violation) {
      if (performance.now() >= deadline) throw new Error(`realtime-truth timed out waiting for ${description}`);
      await delay(25);
    }
    if (violation) throw new Error(`realtime-truth: ${violation}`);
  }

  return {
    evidence,
    async waitForRecovery() {
      await waitFor(
        () => evidence.replayGapMs !== undefined && evidence.reconnectHeldMs !== undefined,
        "the browser replay gap and its reconnect",
      );
      const cursor = await boundBrowserRead(
        page.evaluate((key) => window.localStorage.getItem(key), CURSOR_KEY),
        "the browser cursor",
      );
      if (cursor !== null) {
        throw new Error("realtime-truth expected the stale cursor to be cleared before reconnecting");
      }
    },
    async resumeAndVerify(sequence) {
      if (!Number.isSafeInteger(sequence) || sequence <= evidence.expectedCursor) {
        throw new Error("realtime-truth requires a retained event newer than the stale cursor");
      }
      evidence.seededSequence = sequence;
      evidence.releasedMs = elapsed();
      gate.resolve();
      await waitFor(() => evidence.streamReadyMs !== undefined, "stream-ready on the replacement connection");
      if (evidence.lastSentSequence === null || evidence.lastSentSequence < sequence) {
        throw new Error("realtime-truth expected the replacement stream to reach the seeded sequence");
      }
      await page
        .locator('details.mc-next-status-system [aria-label="Live updates: Streaming"]')
        .waitFor({ state: "visible", timeout: 15000 });
      await page.waitForFunction(
        ({ key, minimum }) => {
          const cursor = Number(window.localStorage.getItem(key));
          return Number.isSafeInteger(cursor) && cursor >= minimum;
        },
        { key: CURSOR_KEY, minimum: sequence },
        { timeout: 15000 },
      );
      if (violation) throw new Error(`realtime-truth: ${violation}`);
      evidence.recoveredMs = elapsed();
    },
    async dispose() {
      gate.resolve();
      // This page belongs only to the replay proof. Wait for route.continue()
      // before removing interception, or teardown can handle the request twice.
      try {
        await page.unrouteAll({ behavior: "wait" });
      } finally {
        await network.detach();
      }
    },
  };
}

// Return the failure to runScenario with both files linked in the manifest.
// Do not retain raw CDP events, request URLs, client IDs or arbitrary page text.
export async function replayFailure(context, { correlationId, page, evidence, error }) {
  const name = `${REPLAY_SCENARIO}-${correlationId}-failure`;
  const diagnostic = `diagnostics/${name}.json`;
  const screenshot = `screenshots/${name}.png`;
  const screenshots = [];
  let browserEvents = [];
  if (page && !page.isClosed()) {
    try {
      await page.screenshot({ path: path.join(context.artifactRoot, screenshot), fullPage: false, timeout: 5000 });
      screenshots.push(screenshot);
    } catch {
      // A crashed page must not replace the original assertion or discard the network evidence.
    }
    const { records } = await boundBrowserRead(readBrowserSseDiagnostics(page), "SSE diagnostics").catch(() => ({
      records: [],
    }));
    browserEvents = records
      .map(({ event }) => event)
      .filter((event) => ["connect", "open", "close", "error", "retry", "freshness"].includes(event));
  }
  const diagnosticError = await verificationErrorDiagnostic(error);
  await writeJson(path.join(context.artifactRoot, diagnostic), {
    scenarioId: REPLAY_SCENARIO,
    correlationId,
    error: diagnosticError,
    truncated: diagnosticError.endsWith("[Diagnostic truncated]"),
    browserReplay: evidence,
    browserEvents,
    screenshotCaptured: screenshots.length > 0,
  });
  return {
    status: "failed",
    error: diagnosticError,
    artifacts: { diagnostics: [diagnostic], screenshots, traces: [], logs: [], perf: [], playwright: [] },
  };
}
