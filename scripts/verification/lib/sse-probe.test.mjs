import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { requestSseProbe } from "./sse-probe.mjs";

const LIMITS = { streamLimitMs: 900, livenessTimeoutMs: 150, livenessIntervalMs: 50, overallLimitMs: 6000 };
const READY = 'event: stream-ready\ndata: {"ok":true}\n\n';

/** `gateway.frozenUntil` holds every response back, like a Gateway whose event loop is blocked. */
async function startGateway(t, onStream) {
  const gateway = { frozenUntil: 0, live: true };
  const thaw = async () => {
    while (Date.now() < gateway.frozenUntil) await delay(10);
  };
  const server = http.createServer(async (request, response) => {
    await thaw();
    if (request.url === "/livez") {
      if (gateway.live) response.end("ok");
      return;
    }
    await onStream(response, gateway, thaw);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/api/v1/events/stream`;
}

function openStream(response) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(": connected\n\n");
}

test("a pause between chunks does not lose the chunk that follows it", async (t) => {
  const url = await startGateway(t, async (response) => {
    openStream(response);
    await delay(400);
    response.write(READY);
  });
  const probe = await requestSseProbe(url, LIMITS);
  assert.equal(probe.status, 200);
  assert.ok(probe.preview.includes(": connected"));
  assert.ok(probe.preview.includes("stream-ready"));
});

test("time in which the whole Gateway is frozen does not count against the stream", async (t) => {
  const url = await startGateway(t, async (response, gateway, thaw) => {
    openStream(response);
    gateway.frozenUntil = Date.now() + 2 * LIMITS.streamLimitMs;
    await thaw();
    response.write(READY);
  });
  const probe = await requestSseProbe(url, LIMITS);
  assert.equal(probe.status, 200);
  assert.ok(probe.preview.includes("stream-ready"));
});

test("a stream that hangs before its headers while the Gateway answers fails", async (t) => {
  const url = await startGateway(t, async () => {});
  await assert.rejects(requestSseProbe(url, LIMITS), /no response headers.*Gateway was answering/u);
});

test("a stream that hangs after its headers fails and names the status it sent", async (t) => {
  const url = await startGateway(t, async (response) => openStream(response));
  await assert.rejects(requestSseProbe(url, LIMITS), /HTTP 200.*13 characters.*Gateway was answering/u);
});

test("a Gateway that never thaws still fails at the overall limit", async (t) => {
  const url = await startGateway(t, async (response, gateway) => {
    gateway.live = false;
    openStream(response);
  });
  await assert.rejects(
    requestSseProbe(url, { ...LIMITS, overallLimitMs: 1200 }),
    /HTTP 200.*Gateway answered no other request/u,
  );
});

test("a denied request returns its status and body", async (t) => {
  const url = await startGateway(t, async (response) => {
    response.writeHead(401, { "Content-Type": "application/json" });
    response.end('{"error":"Unauthorized"}');
  });
  const probe = await requestSseProbe(url, LIMITS);
  assert.deepEqual(probe, { ok: false, status: 401, preview: '{"error":"Unauthorized"}' });
});
