import assert from "node:assert/strict";

export const PHONE_CONTENT_START_MAX_PX = 160;
export const PHONE_HEADER_ROUTES = ["/inbox", "/work", "/library/files", "/system", "/settings/general"];
const PHONE = { width: 375, height: 812 };

/** Fails when a page's content starts too low, or when the page has no phone header to measure. */
export function assertPhoneContentStart(route, start) {
  assert.ok(Number.isFinite(start), `${route} rendered no phone header with content under it`);
  assert.ok(
    start <= PHONE_CONTENT_START_MAX_PX,
    `${route} content starts at ${start}px on a phone; the limit is ${PHONE_CONTENT_START_MAX_PX}px`,
  );
}

/** Where each main page's content starts at 375x812 (DESIGN.md, Page anatomy). Restores the page's own size after. */
export async function measureCockpitPhoneHeaders(page, { open, routes = PHONE_HEADER_ROUTES }) {
  const before = page.viewportSize();
  await page.setViewportSize(PHONE);
  try {
    const measured = [];
    for (const route of routes) {
      await open(`${route}?shell=cockpit&shellScope=visit`);
      const header = page.locator("#main-content [data-area-header]:has([data-header-title-row])").first();
      await header.waitFor({ state: "visible", timeout: 30_000 });
      const start = await header.evaluate((element) => {
        // Settings wraps its header in a box-less element, so step out until something follows it.
        let node = element;
        while (node && !node.nextElementSibling && node.id !== "main-content") node = node.parentElement;
        for (let next = node?.nextElementSibling; next; next = next.nextElementSibling) {
          const box = next.getBoundingClientRect();
          // Screen-reader-only text is out of the flow and 1px tall; it is not where the content starts.
          if (box.height > 1 && getComputedStyle(next).position !== "absolute") return Math.round(box.top);
        }
        return null;
      });
      assertPhoneContentStart(route, start);
      measured.push({ route, contentStart: start });
    }
    return measured;
  } finally {
    if (before) await page.setViewportSize(before);
  }
}
