import assert from "node:assert/strict";
import test from "node:test";
import { readsOwner, rewriteOwnerRead } from "./startup-read-rewrite.mjs";

const OWNER = "/api/v1/onboarding/state";
const direct = new URL(`http://fixture.invalid${OWNER}`);
const bundle = (...paths) =>
  new URL(
    `http://fixture.invalid/api/v1/startup-reads?${new URLSearchParams({ reads: JSON.stringify(paths.map((path) => ({ path, correlationId: "c" }))) })}`,
  );
const change = (value) => ({ ...value, revision: value.revision + 1 });

test("matches the owner directly or inside a bundle, and nothing else", () => {
  assert.equal(readsOwner(direct, OWNER), true);
  assert.equal(readsOwner(bundle("/api/v1/settings", OWNER), OWNER), true);
  assert.equal(readsOwner(bundle("/api/v1/settings"), OWNER), false);
  assert.equal(readsOwner(new URL("http://fixture.invalid/api/v1/settings"), OWNER), false);
});

test("changes only the named owner's snapshot and leaves the input untouched", () => {
  assert.deepEqual(rewriteOwnerRead({ url: direct, body: { revision: 4 }, ownerPath: OWNER, change }), { revision: 5 });
  const body = {
    items: [
      { status: 200, bodyText: JSON.stringify({ revision: 1 }), headers: {} },
      { status: 200, bodyText: JSON.stringify({ revision: 4 }), headers: {} },
    ],
  };
  const original = structuredClone(body);
  const result = rewriteOwnerRead({ url: bundle("/api/v1/settings", OWNER), body, ownerPath: OWNER, change });
  assert.deepEqual(
    result.items.map((item) => JSON.parse(item.bodyText).revision),
    [1, 5],
  );
  assert.deepEqual(body, original);
});
