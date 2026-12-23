import assert from "node:assert/strict";
import test from "node:test";

import { DETERMINISTIC_FIRECRAWL_RESULTS, startDeterministicFirecrawlStub } from "./deterministic-firecrawl-stub.mjs";

test("deterministic Firecrawl stub returns bounded external evidence for known queries", async () => {
  const stub = await startDeterministicFirecrawlStub({ port: 0 });
  try {
    const query = "official Magic Pokemon Yu-Gi-Oh trading card game products organized play";
    const response = await fetch(`${stub.baseUrl}/v2/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, limit: 2 }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.data.length, 2);
    assert.ok(payload.data.every((item) => new URL(item.url).protocol === "https:"));
    assert.deepEqual(stub.requests(), [{ query, limit: 2, matched: true }]);
  } finally {
    await stub.close();
  }
});

test("malformed requests receive a constant error without parser details", async () => {
  const stub = await startDeterministicFirecrawlStub({ port: 0 });
  try {
    const response = await fetch(`${stub.baseUrl}/v2/search`, { method: "POST", body: "invalid JSON" });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_request" });
  } finally {
    await stub.close();
  }
});

test("the automatic opening search has evidence before the scripted gap queries", async () => {
  const stub = await startDeterministicFirecrawlStub({ port: 0 });
  try {
    for (const [query, expected] of [
      ["CCGs and what makes each one unique and better than the competition", true],
      ["unrelated fixture", false],
    ]) {
      const response = await fetch(`${stub.baseUrl}/v2/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      });
      const { data } = await response.json();
      assert.equal(data.length > 0, expected);
      assert.equal(stub.requests().at(-1).matched, expected);
    }
  } finally {
    await stub.close();
  }
});

test("deterministic Firecrawl evidence spans the benchmark source floor", () => {
  const results = [...DETERMINISTIC_FIRECRAWL_RESULTS.values()].flat();
  assert.ok(results.length >= 12);
  assert.ok(new Set(results.map((item) => item.url)).size >= 12);
  assert.ok(new Set(results.map((item) => new URL(item.url).hostname)).size >= 8);
});
