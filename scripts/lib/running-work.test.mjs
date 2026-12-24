import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readRunningWork } from "./running-work.mjs";

const ready = { status: "ready", gatewayUrl: "http://127.0.0.1:8788", readiness: { gateway: true, ui: true } };
const answer =
  (body, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });

const gone = { attachmentMode: "managed", pidState: "missing", endpointResponded: false };
const notRunning = (status, gateway) => ({ status, readiness: { gateway: false }, endpointOwnership: { gateway } });

test("a stopped runtime has nothing to interrupt and is not asked", async () => {
  const request = () => assert.fail("asked a stopped runtime");
  for (const [status, pidState] of [
    ["stopped", "missing"],
    ["stale", "stale"],
    ["stopped", "reused"],
  ]) {
    assert.deepEqual(await readRunningWork({ runtime: notRunning(status, { ...gone, pidState }), request }), {
      state: "stopped",
      items: [],
      total: 0,
    });
  }
});

test("a runtime that only looks stopped is not reported as having no work", async () => {
  const request = () => assert.fail("asked a Gateway this launcher does not own");
  for (const gateway of [
    { ...gone, endpointResponded: true },
    { ...gone, pidState: "invalid" },
    { ...gone, pidState: "unverified" },
    { ...gone, attachmentMode: "external_override" },
    undefined,
  ]) {
    await assert.rejects(readRunningWork({ runtime: notRunning("stopped", gateway), request }), /not answering/);
  }
});

test("lists running work from the Gateway this launcher owns", async () => {
  const urls = [];
  const items = [
    { kind: "chat", title: "Heat pumps", startedAt: "2026-12-23T10:00:00.000Z", extra: "dropped" },
    { kind: "schedule", title: "Morning brief", startedAt: "not a date", waitingOnYou: true },
  ];
  const result = await readRunningWork({
    runtime: { ...ready, status: "degraded" },
    request: async (url) => {
      urls.push(url);
      return await answer({ items, total: 7 })();
    },
  });
  assert.deepEqual(urls, ["http://127.0.0.1:8788/api/v1/daemon/running-work"]);
  assert.deepEqual(result, {
    state: "ready",
    items: [
      { kind: "chat", title: "Heat pumps", startedAt: "2026-12-23T10:00:00.000Z" },
      { kind: "schedule", title: "Morning brief", waitingOnYou: true },
    ],
    total: 7,
  });
});

test("never reports an unreadable answer as no running work", async () => {
  const degraded = { ...ready, status: "degraded", readiness: { gateway: false, ui: true } };
  await assert.rejects(
    readRunningWork({ runtime: degraded, request: answer({ items: [], total: 0 }) }),
    /not answering/,
  );
  await assert.rejects(readRunningWork({ runtime: ready, request: answer({}, 401) }), /HTTP 401/);
  const invalid = [
    null,
    {},
    { items: [] },
    { items: [{}], total: 1 },
    { items: [{ kind: "x", title: "y" }], total: 1 },
  ];
  for (const body of [...invalid, { items: [{ kind: "chat", title: "y" }], total: 0 }]) {
    await assert.rejects(readRunningWork({ runtime: ready, request: answer(body) }), /unreadable/);
  }
});

test("the packaged app includes every launcher module", async () => {
  const [launcher, bundle] = await Promise.all([
    readFile(new URL("../../bin/goatcitadel.mjs", import.meta.url), "utf8"),
    readFile(new URL("../packaging/build-bundle.mjs", import.meta.url), "utf8"),
  ]);
  const modules = [...launcher.matchAll(/from "\.\.\/scripts\/lib\/([^"]+)"/g)].map((match) => match[1]);
  assert.ok(modules.includes("running-work.mjs"));
  for (const module of modules) assert.ok(bundle.includes(`"${module}"`), `${module} is not packaged`);
});
