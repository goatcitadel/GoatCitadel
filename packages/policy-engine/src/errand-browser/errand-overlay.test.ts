import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { CDPSession } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { launchErrandBrowser, type ErrandBrowser } from "./errand-browser.js";
import {
  ErrandOverlayError,
  parseOverlayEvent,
  type ErrandOverlayController,
  type ErrandOverlayEvent,
  type ErrandOverlayRect,
  type ErrandOverlayState,
} from "./errand-overlay.js";
import { ERRAND_OVERLAY_COPY } from "./errand-overlay-script.js";

const HEADLESS = process.env.ERRAND_BROWSER_HEADED !== "1";
const BANNER = ERRAND_OVERLAY_COPY.banner;
const TARGET: ErrandOverlayRect = { x: 400, y: 300, width: 160, height: 48 };

const PAGE_HTML = `<!doctype html><html><head><style>
  body { margin: 0; font: 16px sans-serif; background: #f4f1ea; }
  .stripe { height: 120px; background: linear-gradient(90deg, #c33, #3c3, #33c); }
  #buy { position: absolute; left: ${TARGET.x}px; top: ${TARGET.y}px; width: ${TARGET.width}px; height: ${TARGET.height}px; }
</style></head><body><div class="stripe"></div><p>Errand test page</p><button id="buy">Place your order</button></body></html>`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("errand overlay", () => {
  let server: http.Server;
  let baseUrl: string;
  const openBrowsers: ErrandBrowser[] = [];
  const profileDirs: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url === "/strict-styles") {
        res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'self'");
        res.end('<!doctype html><body><button id="buy">View details</button></body>');
        return;
      }
      res.end(PAGE_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    for (const browser of openBrowsers.splice(0)) {
      await browser.close().catch(() => undefined);
    }
    for (const dir of profileDirs.splice(0)) {
      // Chromium can write to the profile after close() resolves. On Node 22, rmSync retries only the final rmdir, so a
      // late file fails every retry; the async rm deletes the contents again each time.
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  async function openErrand(): Promise<{ browser: ErrandBrowser; events: ErrandOverlayEvent[] }> {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "errand-overlay-"));
    profileDirs.push(profileDir);
    const browser = await launchErrandBrowser({ profileDir, headless: HEADLESS, networkAllowlist: ["127.0.0.1"] });
    openBrowsers.push(browser);
    const events: ErrandOverlayEvent[] = [];
    browser.overlay.onEvent((event) => events.push(event));
    await browser.page().goto(baseUrl);
    return { browser, events };
  }

  const drivingState = (cursor = { x: 200, y: 200 }): ErrandOverlayState => ({
    mode: "driving",
    bannerText: BANNER,
    cursor,
  });

  const approvalState = (requestId = "r1"): Extract<ErrandOverlayState, { mode: "approval" }> => ({
    mode: "approval",
    bannerText: BANNER,
    cursor: { x: TARGET.x + TARGET.width / 2, y: TARGET.y + TARGET.height / 2 },
    requestId,
    title: "Place your order",
    body: "Buys 1 hub for $37.48",
    targetRect: TARGET,
  });

  async function waitFor<T>(probe: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 3_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let last = await probe();
    while (!accept(last) && Date.now() < deadline) {
      await sleep(25);
      last = await probe();
    }
    return last;
  }

  it("keeps the cancelled approval card hidden when its render command arrives late", async () => {
    const { browser } = await openErrand();
    await browser.overlay.render(drivingState());
    const page = browser.page();
    const probe = await page.context().newCDPSession(page);
    const session = Object.getPrototypeOf(probe) as Pick<CDPSession, "send">;
    await probe.detach();
    const send = session.send;
    let markQueued = (): void => undefined;
    const queued = new Promise<void>((resolve) => {
      markQueued = resolve;
    });
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stalled = vi.spyOn(session, "send").mockImplementation(async function (this: CDPSession, method, params) {
      if (
        method === "Runtime.evaluate" &&
        params &&
        "expression" in params &&
        params.expression.includes("late-approval-card")
      ) {
        markQueued();
        await held;
      }
      return send.call(this, method, params);
    });
    const controller = new AbortController();
    const rendering = browser.overlay.render(approvalState("late-approval-card"), controller.signal);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        queued,
        rendering.then(() => {
          throw new Error("The approval render did not reach the interception.");
        }),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error("The approval render was never intercepted.")), 2_000);
        }),
      ]);
      clearTimeout(deadline);
      controller.abort();
      await expect(
        waitFor(
          () => browser.overlay.snapshot(),
          (view) => view.mode === "hidden",
        ),
      ).resolves.toMatchObject({
        mode: "hidden",
        displayed: false,
      });
      release();
      await rendering;
      await expect(browser.overlay.snapshot()).resolves.toMatchObject({ mode: "hidden", displayed: false });
    } finally {
      clearTimeout(deadline);
      controller.abort();
      release();
      // The ready overlay bounds its CDP calls; let the released command settle before browser teardown.
      await rendering.catch(() => undefined);
      stalled.mockRestore();
    }
  }, 60_000);

  it("overlay is invisible to page script", async () => {
    const { browser } = await openErrand();
    await browser.overlay.render(drivingState());
    const snapshot = await waitFor(
      () => browser.overlay.snapshot(),
      (value) => value.bannerText === BANNER,
    );
    expect(snapshot.bannerText).toBe(BANNER);
    const leak = await browser.page().evaluate((banner) => {
      const hits: string[] = [];
      for (const element of Array.from(document.querySelectorAll("*"))) {
        if ((element.textContent ?? "").includes(banner) || element.shadowRoot) {
          hits.push(element.tagName);
        }
      }
      return { hits, inner: document.documentElement.innerText.includes(banner) };
    }, BANNER);
    expect(leak).toEqual({ hits: [], inner: false });
  }, 60_000);

  it("page cannot call the binding", async () => {
    const { browser, events } = await openErrand();
    await browser.overlay.render(approvalState("r1"));
    const mainWorld = await browser.page().evaluate(() => {
      const binding = (window as unknown as Record<string, unknown>).__gcErrandOverlayEvent as
        | ((payload: string) => void)
        | undefined;
      binding?.('{"type":"approve","requestId":"r1"}');
      return typeof binding;
    });
    expect(mainWorld).toBe("undefined");
    await sleep(300);
    expect(events).toEqual([]);
  }, 60_000);

  it("rejects decision events at the browser boundary", () => {
    for (const type of ["approve", "deny"]) {
      expect(parseOverlayEvent(JSON.stringify({ type, requestId: "r1" }))).toBeUndefined();
    }
  });

  it.each(["overlay host", "document root"] as const)(
    "reattaches and refocuses an approval after removal of the %s",
    async (removedNode) => {
      const { browser } = await openErrand();
      const page = browser.page();
      await page.locator("#buy").focus();
      await browser.overlay.render(approvalState());
      await waitFor(
        () => browser.overlay.snapshot(),
        (value) => value.bannerText === BANNER,
      );
      const removed = await page.evaluate((node) => {
        const root = document.documentElement;
        const host = Array.from(root.children).find(
          (element) => element !== document.head && element !== document.body,
        );
        if (!host) return false;
        if (node === "overlay host") {
          host.remove();
          return !host.isConnected && document.documentElement === root;
        }
        const replacement = document.createElement("html");
        replacement.append(document.createElement("head"), document.createElement("body"));
        root.replaceWith(replacement);
        return !root.isConnected && document.documentElement === replacement;
      }, removedNode);
      expect(removed).toBe(true);
      const started = Date.now();
      const snapshot = await waitFor(
        () => browser.overlay.snapshot(),
        (value) => value.connected && value.bannerText === BANNER,
        500,
      );
      expect(Date.now() - started).toBeLessThanOrEqual(700);
      expect(snapshot.connected).toBe(true);
      expect(snapshot.bannerText).toBe(BANNER);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const active = document.activeElement;
            return active?.parentElement === document.documentElement && active !== document.body;
          }),
        )
        .toBe(true);
      if (removedNode === "overlay host") {
        await expect(browser.describeFocusedBeneathOverlay()).resolves.toMatchObject({ text: "Place your order" });
      }
    },
    60_000,
  );

  it("model capture omits the overlay", async () => {
    const { browser } = await openErrand();
    await browser.overlay.render({ mode: "hidden" });
    await sleep(100);
    const reference = await browser.captureForPeople();
    await browser.overlay.render(drivingState({ x: 300, y: 260 }));
    await sleep(600);
    const forPeople = await browser.captureForPeople();
    const forModel = await browser.captureForModel();
    const [peopleDifference, modelDifference, captureDifference] = await Promise.all([
      differingRatio(reference, forPeople),
      differingRatio(reference, forModel),
      differingRatio(forPeople, forModel),
    ]);
    expect(peopleDifference, "the overlay should be drawn for people").toBeGreaterThan(0.002);
    expect(captureDifference, "the two captures should show different content").toBeGreaterThan(peopleDifference / 2);
    expect(modelDifference, "the model capture should match the overlay-free reference").toBeLessThan(
      Math.min(0.005, peopleDifference / 4),
    );
    expect((await browser.overlay.snapshot()).displayed, "the overlay is restored after the capture").toBe(true);
  }, 60_000);

  it("keeps the controls visible to people and out of captures on a page that forbids inline styles", async () => {
    const { browser, events } = await openErrand();
    const page = browser.page();
    await page.goto(`${baseUrl}strict-styles`);
    const reference = await browser.captureForPeople();
    await browser.overlay.render(drivingState());
    const people = await browser.captureForPeople();
    expect(await differingRatio(reference, people)).toBeGreaterThan(0.002);
    for (let i = 0; i < 2; i += 1) {
      expect(await differingRatio(reference, await browser.captureForModel())).toBe(0);
      expect((await browser.overlay.snapshot()).displayed).toBe(true);
    }
    const { controls } = await browser.overlay.snapshot();
    expect(controls.stop).toBeDefined();
    const stop = controls.stop!;
    await page.mouse.click(stop.x + stop.width / 2, stop.y + stop.height / 2);
    await expect.poll(() => events.slice()).toEqual([{ type: "stop" }]);
    // The site's own content policy still applies.
    expect(
      await page.locator("#buy").evaluate((node) => {
        node.setAttribute("style", "display: none");
        return getComputedStyle(node).display;
      }),
    ).not.toBe("none");
  }, 60_000);

  it("re-applies the last state after navigation", async () => {
    const { browser } = await openErrand();
    await browser.overlay.render(drivingState());
    await browser.page().goto(`${baseUrl}?next=1`);
    const snapshot = await waitFor(
      () => browser.overlay.snapshot(),
      (value) => value.bannerText === BANNER,
    );
    expect(snapshot.bannerText).toBe(BANNER);
  }, 60_000);

  it("Esc sends stop", async () => {
    const { browser, events } = await openErrand();
    await browser.overlay.render(drivingState());
    await waitFor(
      () => browser.overlay.snapshot(),
      (value) => value.bannerText === BANNER,
    );
    await browser.page().evaluate(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await sleep(200);
    expect(events).toEqual([]);
    await browser.page().keyboard.press("Escape");
    await waitFor(
      async () => events.length,
      (count) => count > 0,
    );
    expect(events).toEqual([{ type: "stop" }]);
  }, 60_000);
  it("automation input cannot stop even after the renderer flag expires", async () => {
    const { browser, events } = await openErrand();
    await browser.overlay.render(approvalState("r3"));
    await browser.overlay.withAutomationInput(async () => {
      await browser.page().keyboard.press("Escape");
      // The renderer recovers from a lost clear after 2 seconds. The controller still holds the dispatch.
      await sleep(2_200);
      await browser.page().keyboard.press("Escape");
      await sleep(100);
      expect(events).toEqual([]);
    });
    await sleep(300);
    expect(events).toEqual([]);
    await browser.page().keyboard.press("Escape");
    await waitFor(
      async () => events.length,
      (count) => count > 0,
    );
    expect(events).toEqual([{ type: "stop" }]);
  }, 60_000);

  it("Esc still stops the errand while a page modal owns focus", async () => {
    const { browser, events } = await openErrand();
    await browser.overlay.render(approvalState());
    const page = browser.page();
    await page.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.id = "page-modal";
      dialog.textContent = "Page modal fixture";
      document.body.append(dialog);
      dialog.showModal();
    });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("page-modal");
    await page.keyboard.press("Escape");
    await expect.poll(() => events.slice()).toEqual([{ type: "stop" }]);
  }, 60_000);

  it("blocks page keyboard input while the preview is open and restores it when driving resumes", async () => {
    const { browser } = await openErrand();
    const page = browser.page();
    await page.evaluate(() => {
      const button = document.createElement("button");
      button.id = "keyboard-fixture";
      button.textContent = "Keyboard fixture";
      button.addEventListener("click", () => {
        button.textContent = "Activated";
      });
      document.body.append(button);
      button.focus();
    });
    await browser.overlay.render(approvalState());
    await expect(browser.describeFocusedBeneathOverlay()).resolves.toMatchObject({ text: "Keyboard fixture" });
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    expect(await page.locator("#keyboard-fixture").textContent()).toBe("Keyboard fixture");
    await browser.overlay.render(drivingState());
    await page.keyboard.press("Enter");
    expect(await page.locator("#keyboard-fixture").textContent()).toBe("Activated");
  }, 60_000);

  it("supports keyboard takeover and hand-back", async () => {
    const { browser, events } = await openErrand();
    const page = browser.page();
    await browser.overlay.render(drivingState());
    await page.focus("#buy");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect.poll(() => events.slice()).toEqual([{ type: "take_over" }]);

    await browser.overlay.render({ mode: "taken_over", bannerText: BANNER });
    await page.focus("#buy");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Space");
    await expect.poll(() => events.slice()).toEqual([{ type: "take_over" }, { type: "hand_back" }]);
  }, 60_000);

  it("shows the Chat decision instruction on a narrow viewport without in-page decisions", async () => {
    const { browser, events } = await openErrand();
    const page = browser.page();
    await page.setViewportSize({ width: 320, height: 400 });
    const overlay = browser.overlay as ErrandOverlayController;
    await overlay.withOverlayHidden(() =>
      overlay.render({
        ...approvalState(),
        body: "Read this step before deciding.\n".repeat(80),
      }),
    );
    await expect.poll(async () => (await browser.overlay.snapshot()).notice).toBe(ERRAND_OVERLAY_COPY.useChat);
    const snapshot = await browser.overlay.snapshot();
    expect(snapshot.mode).toBe("approval");
    const session = await page.context().newCDPSession(page);
    try {
      const { nodes } = await session.send("Accessibility.getFullAXTree");
      const dialog = nodes.find((node) => node.role?.value === "dialog");
      expect(dialog?.name?.value).toBe("Place your order");
      expect(dialog?.description?.value).toContain(ERRAND_OVERLAY_COPY.useChat);
      const { model } = await session.send("DOM.getBoxModel", { backendNodeId: dialog?.backendDOMNodeId });
      const [left, top, right, , , bottom] = model.border.map(Math.round);
      expect(left).toBeGreaterThanOrEqual(6);
      expect(top).toBeGreaterThanOrEqual(6);
      expect(right).toBeLessThanOrEqual(314);
      expect(bottom).toBeLessThanOrEqual(394);
      const focused = (node: (typeof nodes)[number]) =>
        node.role?.value !== "RootWebArea" &&
        node.properties?.some((property) => property.name === "focused" && property.value.value === true);
      const text = nodes.find(focused);
      expect(text?.role?.value).toBe("paragraph");
      const { object } = await session.send("DOM.resolveNode", { backendNodeId: text?.backendDOMNodeId });
      await page.keyboard.press("PageDown");
      await expect
        .poll(async () => {
          const { result } = await session.send("Runtime.callFunctionOn", {
            objectId: object.objectId,
            functionDeclaration: "function () { return this.scrollTop; }",
            returnByValue: true,
          });
          return Number(result.value);
        })
        .toBeGreaterThan(0);
      await page.keyboard.press("Tab");
      const { nodes: afterTab } = await session.send("Accessibility.getFullAXTree");
      expect(afterTab.find(focused)?.name?.value).toBe(ERRAND_OVERLAY_COPY.stop);
    } finally {
      await session.detach();
    }
    expect(
      Object.keys(snapshot.controls).filter((key) => snapshot.controls[key as ErrandOverlayEvent["type"]]),
    ).toEqual(["stop"]);
    expect(events).toEqual([]);
  }, 60_000);

  it("model capture is refused when the overlay cannot be hidden", async () => {
    const { browser } = await openErrand();
    await browser.overlay.render(drivingState());
    await waitFor(
      () => browser.overlay.snapshot(),
      (value) => value.bannerText === BANNER,
    );
    // Freeze the page's JavaScript so every call into the overlay world stalls.
    const debuggerSession = await browser.page().context().newCDPSession(browser.page());
    await debuggerSession.send("Debugger.enable");
    await debuggerSession.send("Debugger.pause");
    try {
      await expect(browser.captureForModel()).rejects.toBeInstanceOf(ErrandOverlayError);
    } finally {
      await debuggerSession.send("Debugger.resume").catch(() => undefined);
      await debuggerSession.detach().catch(() => undefined);
    }
  }, 60_000);

  it("a page fighting the host cannot wedge the overlay or the renderer", async () => {
    const { browser } = await openErrand();
    await browser.overlay.render(drivingState());
    await waitFor(
      () => browser.overlay.snapshot(),
      (value) => value.bannerText === BANNER,
    );
    const page = browser.page();
    const wedged = (ms: number) => sleep(ms).then(() => "wedged" as const);
    const installed = await Promise.race([
      page.evaluate(() => {
        const strip = () => {
          for (const element of Array.from(document.documentElement.children)) {
            if (element !== document.head && element !== document.body) {
              element.remove();
            }
          }
        };
        new MutationObserver(strip).observe(document, { childList: true, subtree: true, attributes: true });
        strip();
        return "installed" as const;
      }),
      wedged(3_000),
    ]);
    expect(installed).toBe("installed");
    const started = Date.now();
    await browser.overlay.render(drivingState({ x: 500, y: 400 }));
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await Promise.race([page.evaluate(() => 1 + 1), wedged(3_000)])).toBe(2);
  }, 60_000);
  it("automation input is cleared on a page opened during dispatch", async () => {
    const { browser, events } = await openErrand();
    const context = browser.page().context();
    type SessionTarget = Parameters<typeof context.newCDPSession>[0];
    const flags = new Map<SessionTarget, boolean[]>();
    const createSession = context.newCDPSession.bind(context);
    const restore: Array<() => void> = [];
    const sessions = vi.spyOn(context, "newCDPSession").mockImplementation(async (target) => {
      const session = await createSession(target);
      const observed: boolean[] = [];
      flags.set(target, observed);
      const sendCommand = session.send.bind(session);
      const send = vi.spyOn(session, "send").mockImplementation(async (method, params) => {
        const response = await sendCommand(method, params);
        if (
          method === "Runtime.evaluate" &&
          params &&
          "expression" in params &&
          params.expression.includes(".setAutomationInput(")
        ) {
          const value = (response as { result?: { value?: { automation?: boolean } } }).result?.value?.automation;
          if (typeof value === "boolean") observed.push(value);
        }
        return response;
      });
      restore.push(() => send.mockRestore());
      return session;
    });
    try {
      const second = await browser.overlay.withAutomationInput(async () => {
        const page = await context.newPage();
        await page.goto(baseUrl);
        await expect.poll(() => flags.get(page)?.includes(true)).toBe(true);
        return page;
      });
      expect(browser.page()).toBe(second);
      expect(flags.get(second)?.at(-1)).toBe(false);
      await browser.overlay.render(drivingState());
      await sleep(200);
      await second.keyboard.press("Escape");
      await expect.poll(() => events.slice()).toEqual([{ type: "stop" }]);
    } finally {
      sessions.mockRestore();
      for (const callback of restore) callback();
    }
  }, 60_000);
});

async function differingRatio(a: Buffer, b: Buffer): Promise<number> {
  const [left, right] = await Promise.all([
    sharp(a).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    sharp(b).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
  ]);
  expect(left.info.width).toBe(right.info.width);
  expect(left.info.height).toBe(right.info.height);
  const pixels = left.info.width * left.info.height;
  let differing = 0;
  for (let offset = 0; offset < left.data.length; offset += 4) {
    if (
      Math.abs(left.data[offset]! - right.data[offset]!) > 8 ||
      Math.abs(left.data[offset + 1]! - right.data[offset + 1]!) > 8 ||
      Math.abs(left.data[offset + 2]! - right.data[offset + 2]!) > 8
    ) {
      differing += 1;
    }
  }
  return differing / pixels;
}
