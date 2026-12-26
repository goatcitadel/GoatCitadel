import { expect, it } from "vitest";
import { loadPlaywright } from "./playwright-runtime.js";

// Uses the real package: the library that replaces fetch is bundled inside it.
it("keeps this program's own fetch when the browser library loads", async () => {
  const own = globalThis.fetch;
  await loadPlaywright();
  expect(globalThis.fetch).toBe(own);
});
