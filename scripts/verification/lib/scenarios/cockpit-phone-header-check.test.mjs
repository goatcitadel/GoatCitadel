import assert from "node:assert/strict";
import test from "node:test";
import { assertPhoneContentStart, measureCockpitPhoneHeaders } from "./cockpit-phone-header-check.mjs";

function fakePage(start) {
  const sizes = [];
  const header = { first: () => header, waitFor: async () => undefined, evaluate: async () => start };
  return {
    sizes,
    viewportSize: () => ({ width: 390, height: 844 }),
    setViewportSize: async (size) => void sizes.push(size.width),
    locator: () => header,
  };
}

test("accepts content at 160 px and refuses content below it or a missing header", () => {
  assertPhoneContentStart("/work", 160);
  assert.throws(() => assertPhoneContentStart("/work", 161), /starts at 161px/);
  assert.throws(() => assertPhoneContentStart("/work", null), /no phone header/);
});

test("measures every route at 375 px and restores the page's size, also after a failure", async () => {
  const page = fakePage(120);
  const opened = [];
  const result = await measureCockpitPhoneHeaders(page, { open: async (route) => void opened.push(route) });
  assert.equal(result.length, 5);
  assert.equal(opened[0], "/inbox?shell=cockpit&shellScope=visit");
  assert.deepEqual(page.sizes, [375, 390]);
  const failing = fakePage(300);
  await assert.rejects(measureCockpitPhoneHeaders(failing, { open: async () => undefined, routes: ["/work"] }));
  assert.deepEqual(failing.sizes, [375, 390]);
});
