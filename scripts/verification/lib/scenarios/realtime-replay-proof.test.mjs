import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { observeReplayStream, replayFailure, replayStorageState } from "./realtime-replay-proof.mjs";

const ui = "http://127.0.0.1:9001";
const gateway = "http://127.0.0.1:9002";
const stream = gateway + "/api/v1/events/stream";
const gap = { error: "replay_gap", requestedCursor: 152 };
const cursorKey = "goatcitadel.events.cursor.v1";

test("the fresh context seeds only the expired cursor on the UI origin", () => {
  assert.deepEqual(replayStorageState(ui + "/ops/activity?shell=classic", "152"), {
    cookies: [],
    origins: [{ origin: ui, localStorage: [{ name: cursorKey, value: "152" }] }],
  });
  for (const value of [undefined, null, 0, "1.5", "-1", "NaN", "9007199254740992"]) {
    assert.throws(() => replayStorageState(ui, value), /positive stale cursor/);
  }
});

async function harness(t) {
  const network = new EventEmitter();
  network.send = async (command) => assert.equal(command, "Network.enable");
  network.detach = async () => network.removeAllListeners();
  const continued = [];
  const handlers = [];
  let intercept;
  const page = {
    context: () => ({ newCDPSession: async () => network }),
    async route(matches, callback) {
      assert.equal(matches(new URL(stream + "?afterCursor=152")), true);
      assert.equal(matches(new URL(ui + "/api/v1/events/stream")), false);
      assert.equal(matches(new URL(gateway + "/api/v1/events")), false);
      intercept = callback;
    },
    async unrouteAll({ behavior }) {
      assert.equal(behavior, "wait");
      await Promise.all(handlers);
    },
    evaluate: async () => null,
    locator(selector) {
      assert.match(selector, /aria-label="Live updates: Streaming"/);
      return { waitFor: async ({ state }) => assert.equal(state, "visible") };
    },
    async waitForFunction(_, args) {
      assert.deepEqual(args, { key: cursorKey, minimum: 155 });
    },
  };
  const proof = await observeReplayStream(page, gateway, "152");
  t.after(() => network.listenerCount("Network.requestWillBeSent") && proof.dispose());
  function request(requestId, query) {
    network.emit("Network.requestWillBeSent", {
      requestId,
      type: "EventSource",
      request: { method: "GET", url: stream + "?" + query + "&sse_token=private-probe-value" },
    });
    const handler = intercept({
      request: () => ({ resourceType: () => "eventsource", method: () => "GET" }),
      continue: async () => continued.push(requestId),
    });
    handlers.push(handler);
    return handler;
  }
  function frame(requestId, eventName, payload) {
    network.emit("Network.eventSourceMessageReceived", { requestId, eventName, data: JSON.stringify(payload) });
  }
  return { proof, page, request, frame, continued };
}

test("the real reconnect waits for inspection even when it arrives before Activity is ready", async (t) => {
  const { proof, request, frame, continued } = await harness(t);
  await request("first", "afterCursor=152");
  frame("different-stream", "replay-gap", gap);
  assert.equal(proof.evidence.replayGapMs, undefined);
  frame("first", "replay-gap", gap);
  const pending = request("second", "replay=20");
  await proof.waitForRecovery();
  assert.deepEqual(continued, ["first"]);
  const recovered = proof.resumeAndVerify(155);
  await pending;
  assert.deepEqual(continued, ["first", "second"]);
  frame("different-stream", "stream-ready", {});
  assert.equal(proof.evidence.streamReadyMs, undefined);
  frame("second", "stream-ready", { lastSentSequence: 155, replayedEventCount: 2 });
  await recovered;
  assert.ok(proof.evidence.recoveredMs >= proof.evidence.streamReadyMs);
  assert.doesNotMatch(JSON.stringify(proof.evidence), /private-probe-value|sse_token/);
});

test("ordinary streaming cannot substitute for the first stale request", async (t) => {
  const { proof, request, frame } = await harness(t);
  await request("first", "replay=20");
  frame("first", "stream-ready", {});
  await assert.rejects(proof.waitForRecovery(), /seeded cursor/);
});

test("a replay gap for another cursor cannot satisfy the browser check", async (t) => {
  const { proof, request, frame } = await harness(t);
  await request("first", "afterCursor=152");
  frame("first", "replay-gap", { ...gap, requestedCursor: 153 });
  await assert.rejects(proof.waitForRecovery(), /did not match/);
});

test("cleanup unblocks a held connection after a failed assertion", async (t) => {
  const { proof, request, frame, continued } = await harness(t);
  await request("first", "afterCursor=152");
  frame("first", "replay-gap", gap);
  const pending = request("second", "afterCursor=152");
  await assert.rejects(proof.waitForRecovery(), /retained a cursor/);
  await proof.dispose();
  await pending;
  assert.deepEqual(continued, ["first", "second"]);
});

// Advance the deadline first, then let the renderer reply late. A missing
// deadline fails the assertion instead of leaving the test runner stuck.
function stalledRead(t, response) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return () =>
    new Promise((resolve) => {
      queueMicrotask(() => {
        t.mock.timers.tick(5000);
        resolve(response);
      });
    });
}

test("a stalled cursor read fails recovery and cleanup releases the held stream", async (t) => {
  const { proof, page, request, frame, continued } = await harness(t);
  await request("first", "afterCursor=152");
  frame("first", "replay-gap", gap);
  const held = request("second", "replay=20");
  page.evaluate = stalledRead(t, null);
  await assert.rejects(proof.waitForRecovery(), /timed out reading the browser cursor/);
  await proof.dispose();
  assert.deepEqual(continued, ["first", "second"]);
  await held;
});

test("a healthy initial stream cannot stand in for replay-gap recovery", async (t) => {
  const { proof, request, frame } = await harness(t);
  await request("first", "afterCursor=152");
  frame("first", "stream-ready", {});
  await assert.rejects(proof.waitForRecovery(), /without a replay gap/);
});

test("an incomplete replacement replay fails even with stream-ready", async (t) => {
  const { proof, request, frame } = await harness(t);
  await request("first", "afterCursor=152");
  frame("first", "replay-gap", gap);
  const pending = request("second", "replay=20");
  await proof.waitForRecovery();
  const recovered = proof.resumeAndVerify(155);
  await pending;
  frame("second", "stream-ready", { lastSentSequence: 154, replayedEventCount: 1 });
  await assert.rejects(recovered, /seeded sequence/);
});

test("failed scenarios link sanitized browser evidence even when screenshots fail", async (t) => {
  const artifactRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gc-replay-proof-"));
  t.after(() => fs.rm(artifactRoot, { recursive: true, force: true }));
  await fs.mkdir(path.join(artifactRoot, "screenshots"));
  for (const available of [true, false]) {
    const page = {
      isClosed: () => false,
      async screenshot({ path: target }) {
        if (!available) throw new Error("screenshot failed");
        await fs.writeFile(target, "fixture");
      },
      evaluate: async () => ({
        available: true,
        records: [{ event: "retry", level: "private-probe-value" }, { event: "private-probe-value" }],
      }),
    };
    const failure = await replayFailure(
      { artifactRoot },
      {
        page,
        correlationId: "test-" + available,
        evidence: { requests: 2 },
        error: new Error("recovery assertion failed"),
      },
    );
    assert.equal(failure.status, "failed");
    const { diagnostics, screenshots } = failure.artifacts;
    assert.equal(screenshots.length, available ? 1 : 0);
    if (available) await fs.access(path.join(artifactRoot, screenshots[0]));
    assert.equal(diagnostics.length, 1);
    const raw = await fs.readFile(path.join(artifactRoot, diagnostics[0]), "utf8");
    assert.doesNotMatch(raw, /private-probe-value|screenshot failed/);
    const diagnostic = JSON.parse(raw);
    assert.equal(diagnostic.error, failure.error);
    assert.equal(diagnostic.screenshotCaptured, available);
    assert.deepEqual(diagnostic.browserEvents, ["retry"]);
    assert.equal(diagnostic.browserReplay.requests, 2);
  }
});

test("a stalled diagnostics bridge cannot mask the original failure", async (t) => {
  const artifactRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gc-replay-stalled-"));
  t.after(() => fs.rm(artifactRoot, { recursive: true, force: true }));
  const page = {
    isClosed: () => false,
    async screenshot() {
      throw new Error("renderer unresponsive");
    },
    evaluate: stalledRead(t, { available: true, records: [{ event: "retry" }] }),
  };
  const failure = await replayFailure(
    { artifactRoot },
    { page, correlationId: "stalled", error: new Error("original failure"), evidence: { requests: 1 } },
  );
  const diagnostic = JSON.parse(await fs.readFile(path.join(artifactRoot, failure.artifacts.diagnostics[0]), "utf8"));
  assert.equal(failure.status, "failed");
  assert.match(failure.error, /original failure|canonical redactor is unavailable/);
  assert.deepEqual(diagnostic.browserEvents, []);
  assert.equal(diagnostic.browserReplay.requests, 1);
});
