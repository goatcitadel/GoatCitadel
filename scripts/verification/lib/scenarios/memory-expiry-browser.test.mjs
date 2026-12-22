import assert from "node:assert/strict";
import test from "node:test";
import { assertExpiredResponse, matchesMemoryRead } from "./memory-expiry-browser.mjs";
import { openCitadelDraft } from "./cockpit-citadel-directory-proof.mjs";

const expected = {
  gatewayUrl: "http://127.0.0.1:1234",
  workspaceId: "mine",
  itemId: "target",
  title: "Memory truth item",
  foreignTitle: "Foreign item",
  foreignItemId: "other",
};

function response(params, method = "GET", origin = expected.gatewayUrl) {
  return {
    url: () => `${origin}/api/v1/memory/items?${new URLSearchParams(params)}`,
    request: () => ({ method: () => method }),
  };
}

test("only the current workspace search and canonical editor read can advance their respective stages", () => {
  const editor = { workspaceId: "mine", status: "all", limit: "500" };
  const search = { ...editor, query: expected.title, limit: "30" };
  assert.ok(matchesMemoryRead(response(search), expected, "search"));
  assert.ok(matchesMemoryRead(response(editor), expected, "editor"));
  assert.equal(matchesMemoryRead(response(search), expected, "editor"), false);
  assert.equal(matchesMemoryRead(response(editor), expected, "search"), false);
  for (const reply of [
    response({ ...search, query: "previous" }),
    response({ ...search, status: "active" }),
    response({ ...search, workspaceId: "elsewhere" }),
    response(search, "POST"),
    response(search, "GET", "https://other.example"),
  ])
    assert.equal(matchesMemoryRead(reply, expected, "search"), false);
});

test("a stale result, expired neighbor, duplicate or foreign row cannot stand in for the expired fixture", () => {
  const item = { workspaceId: "mine", itemId: "target", title: expected.title, lifecycleState: "expired" };
  assertExpiredResponse({ items: [item] }, expected);
  for (const items of [
    [],
    [item, item],
    [{ ...item, workspaceId: "elsewhere" }],
    [
      { ...item, itemId: "neighbor" },
      { ...item, lifecycleState: "active" },
    ],
    [item, { ...item, itemId: "other" }],
    [item, { title: expected.foreignTitle }],
  ])
    assert.throws(() => assertExpiredResponse({ items }, expected));
});

test("Citadel keyboard activation waits for actionability, focus and editor readiness without replaying Enter", async () => {
  const steps = [];
  const button = {
    and(selector) {
      steps.push(selector);
      return this;
    },
    async click({ trial }) {
      assert.equal(trial, true);
      steps.push("trial");
    },
    async focus() {
      steps.push("focus");
    },
    async press(key) {
      steps.push(key);
    },
  };
  const panel = { getByRole: () => button, locator: (selector) => selector };
  const name = {
    and(selector) {
      assert.match(selector, /:enabled/);
      return this;
    },
    async waitFor() {
      steps.push("editable");
    },
  };
  const editor = {
    async waitFor() {
      steps.push("visible");
    },
    getByLabel: () => name,
    locator: (selector) => selector,
  };
  assert.equal(await openCitadelDraft(panel, editor), name);
  assert.deepEqual(steps, ["button:enabled", "trial", "focus", ":focus", "Enter", "visible", "editable"]);
  steps.length = 0;
  editor.waitFor = async () => {
    throw new Error("editor never opened");
  };
  await assert.rejects(openCitadelDraft(panel, editor), /editor never opened/);
  assert.equal(steps.filter((step) => step === "Enter").length, 1);
});
