import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Page } from "playwright";
import { startBrowserEgressProxy } from "../browser-egress-proxy.js";
import * as playwrightRuntime from "../playwright-runtime.js";
import {
  hasGatewayErrandEgress,
  isErrandFollowablePageUrl,
  launchErrandBrowser,
  ErrandBrowserLaunchError,
  ErrandPointerStillDownError,
  type ErrandBrowser,
} from "./errand-browser.js";
import { createErrandOverlay } from "./errand-overlay.js";
import { finishBrowserCleanup } from "./browser-cleanup.test-support.js";

const HEADLESS = process.env.ERRAND_BROWSER_HEADED !== "1";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const ERRAND_TEST_NAVIGATION_TIMEOUT_MS = 15_000;
const ERRAND_TEST_LAUNCH_TIMEOUT_MS = 20_000;
/** Image probes resolve on their own within 5 s each; this bound only catches a page that stops answering. */
const ERRAND_TEST_PROBE_TIMEOUT_MS = 10_000;
const ERRAND_TEST_CLOSE_TIMEOUT_MS = 10_000;
const ERRAND_TEST_READ_TIMEOUT_MS = 10_000;
/**
 * The managed-egress test's budget stays above the sum of its step bounds (3 launches, 6 navigations, 2 new tabs,
 * 4 image probes, 5 page reads, the egress proxy start and 4 closes: 320 s). A slow runner then gets the time each step
 * allows, and a stall fails with that step's name rather than a bare test timeout.
 */
const ERRAND_EGRESS_TEST_TIMEOUT_MS = 340_000;

/** Bound one step so a stall fails with the step's name instead of a bare test timeout. */
async function step<T>(name: string, ms: number, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`errand-browser step "${name}" did not finish within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

type Closable = { close(): Promise<void> };

// A deadline fails the step immediately. Keep any late cleanup attached to the test so afterEach cannot
// delete a profile while Chromium still owns it. Native startup and the cleanup hook are bounded too.
async function startResource<T extends Closable>(
  name: string,
  ms: number,
  start: (signal: AbortSignal) => Promise<T>,
  track: (cleanup: Promise<void>) => void,
): Promise<T> {
  const controller = new AbortController();
  const resource = start(controller.signal);
  try {
    return await step(name, ms, () => resource);
  } catch (error) {
    controller.abort();
    track(
      resource.then(
        (late) => late.close(),
        () => undefined,
      ),
    );
    throw error;
  }
}

function readBodyStep(name: string, page: Page) {
  return step(`read ${name}`, ERRAND_TEST_READ_TIMEOUT_MS, () =>
    page.textContent("body", { timeout: ERRAND_TEST_READ_TIMEOUT_MS }),
  );
}

function gotoStep(name: string, page: Page, url: string) {
  return step(`goto ${name}`, ERRAND_TEST_NAVIGATION_TIMEOUT_MS, () =>
    page.goto(url, { timeout: ERRAND_TEST_NAVIGATION_TIMEOUT_MS }),
  );
}

describe("errand page following", () => {
  it("follows web pages and a blank page only, never extension or browser pages", () => {
    expect(isErrandFollowablePageUrl("https://shop.example/cart")).toBe(true);
    expect(isErrandFollowablePageUrl("http://127.0.0.1:3000/")).toBe(true);
    expect(isErrandFollowablePageUrl("about:blank")).toBe(true);
    expect(isErrandFollowablePageUrl("")).toBe(true);
    expect(isErrandFollowablePageUrl("chrome-error://chromewebdata/")).toBe(true);
    expect(isErrandFollowablePageUrl("chrome-error://other/")).toBe(false);
    expect(isErrandFollowablePageUrl("chrome-extension://hdokiejnpimakedhajhdlcegeplioahd/popup.html")).toBe(false);
    expect(isErrandFollowablePageUrl("chrome://settings/")).toBe(false);
    expect(isErrandFollowablePageUrl("devtools://devtools/bundled/inspector.html")).toBe(false);
    expect(isErrandFollowablePageUrl("file:///C:/secret.txt")).toBe(false);
  });

  it("withOverlayHidden reads the active page once and hands that page to the capture", async () => {
    const first = { isClosed: () => false } as unknown as Page;
    const second = { isClosed: () => false } as unknown as Page;
    let reads = 0;
    const overlay = createErrandOverlay(() => {
      reads += 1;
      return reads === 1 ? first : second;
    });
    const captured = await overlay.withOverlayHidden(async (page) => page);
    expect(captured).toBe(first);
    expect(reads).toBe(1);
  });

  it("aborts a timed-out launch and waits for the late browser to close before releasing its profile", async () => {
    vi.useFakeTimers();
    try {
      const closed = vi.fn();
      let finishClose!: () => void;
      let finishLaunch!: (browser: Closable) => void;
      let launchSignal!: AbortSignal;
      const cleanup: Promise<void>[] = [];
      const launch = startResource(
        "delayed Chrome",
        ERRAND_TEST_LAUNCH_TIMEOUT_MS,
        (signal) => {
          launchSignal = signal;
          return new Promise<Closable>((resolve) => {
            finishLaunch = resolve;
          });
        },
        (pending) => cleanup.push(pending),
      );
      const failed = expect(launch).rejects.toThrow('step "delayed Chrome" did not finish within 20000ms');
      await vi.advanceTimersByTimeAsync(ERRAND_TEST_LAUNCH_TIMEOUT_MS);
      await failed;
      expect(launchSignal.aborted).toBe(true);
      expect(cleanup).toHaveLength(1);
      const released = finishBrowserCleanup(cleanup, []).then(closed);
      finishLaunch({
        close: () =>
          new Promise<void>((resolve) => {
            finishClose = resolve;
          }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(closed).not.toHaveBeenCalled();
      finishClose();
      await released;
      expect(closed).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("joins outstanding closes even if another close rejects", async () => {
    const failed = new Error("Chrome did not exit");
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const observed = vi.fn();
    const cleanup = finishBrowserCleanup([Promise.reject(failed), pending], []).catch(observed);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(observed).not.toHaveBeenCalled();
    finish();
    await cleanup;
    expect(observed).toHaveBeenCalledWith(failed);
  });
});

describe("errand browser launcher", () => {
  let server: http.Server;
  let baseUrl: string;
  const openBrowsers: ErrandBrowser[] = [];
  const profileDirs: string[] = [];
  const pendingCleanup: Promise<void>[] = [];
  function track(cleanup: Promise<void>): void {
    // Observe a rejection immediately, then propagate it when the fixture joins all cleanup below.
    void cleanup.catch(() => undefined);
    pendingCleanup.push(cleanup);
  }

  function closeStep(name: string, resource: Closable): Promise<void> {
    const cleanup = resource.close();
    track(cleanup);
    return step(name, ERRAND_TEST_CLOSE_TIMEOUT_MS, () => cleanup);
  }

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<html><body><h1>errand</h1></body></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    for (const browser of openBrowsers.splice(0)) {
      track(browser.close());
    }
    const dirs = profileDirs.splice(0);
    const pending = pendingCleanup.splice(0);
    await step("finish browser cleanup", ERRAND_TEST_CLOSE_TIMEOUT_MS, () => finishBrowserCleanup(pending, dirs));
  });

  function makeProfileDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "errand-profile-"));
    profileDirs.push(dir);
    return dir;
  }

  async function launch(profileDir: string): Promise<ErrandBrowser> {
    const browser = await launchErrandBrowser({
      profileDir,
      headless: HEADLESS,
      networkAllowlist: ["127.0.0.1"],
    });
    openBrowsers.push(browser);
    return browser;
  }

  it("checks only visible bounded passages in the active listing", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    await page.setContent(
      "<main><article><h1>Night City Beta Box 36 packs</h1><span>In stock</span><p>$249.00</p></article><p hidden>Secret listing</p></main>",
    );
    expect(
      await browser.checkPublicPassage!("In stock", (text) => text.includes("36 packs") && text.includes("$249.00")),
    ).toBe(true);
    expect(await browser.checkPublicPassage!("Secret listing", () => true)).toBe(false);
    expect(page.context().pages()).toHaveLength(1);
  }, 90000);

  it("launches with a 1280x800 viewport and persists localStorage across relaunch", async () => {
    const profileDir = makeProfileDir();
    const first = await launch(profileDir);
    await first.page().goto(baseUrl);
    const size = await first.page().evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    expect(size).toEqual({ w: 1280, h: 800 });
    await first.page().evaluate(() => localStorage.setItem("k", "v"));
    await first.close();

    const second = await launch(profileDir);
    await second.page().goto(baseUrl);
    expect(await second.page().evaluate(() => localStorage.getItem("k"))).toBe("v");
  }, 90_000);

  it("keeps the egress proxy up after the launch signal aborts, so a reused browser still loads pages", async () => {
    const launchSignal = new AbortController();
    const browser = await launchErrandBrowser({
      profileDir: makeProfileDir(),
      headless: HEADLESS,
      networkAllowlist: ["127.0.0.1"],
      signal: launchSignal.signal,
    });
    openBrowsers.push(browser);
    // The errand that launched the browser is stopped; the next errand reuses the same window.
    launchSignal.abort();
    expect(launchSignal.signal.aborted).toBe(true);
    expect(hasGatewayErrandEgress(browser)).toBe(true);
    await browser.page().goto(baseUrl, { timeout: 10_000 });
    expect(await browser.page().textContent("h1")).toBe("errand");
  }, 60_000);

  it("blocks a private LAN address", async () => {
    const browser = await launch(makeProfileDir());
    await expect(browser.page().goto("http://10.0.0.1/", { timeout: 10_000 })).rejects.toThrow(
      /net::ERR_BLOCKED_BY_CLIENT/u,
    );
  }, 60_000);

  it("blocks private addresses by policy even with a wildcard allowlist", async () => {
    const browser = await launchErrandBrowser({
      profileDir: makeProfileDir(),
      headless: HEADLESS,
      networkAllowlist: ["*"],
    });
    openBrowsers.push(browser);
    for (const target of ["http://10.0.0.1/", baseUrl]) {
      const failure = await browser
        .page()
        .goto(target, { timeout: 8_000 })
        .then(
          () => undefined,
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
      expect(failure, `${target} should be refused`).toBeDefined();
      expect(failure).not.toMatch(/timeout/i);
    }
  }, 60_000);

  it(
    "enforces Gateway egress for signed-in managed Chrome but not for an ordinary Chrome tab",
    async () => {
      let privateRequests = 0;
      let privateImages = 0;
      let probe = 0;
      const pixel = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
      const fixture = http.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        switch (url.pathname) {
          case "/login":
            response
              .writeHead(303, {
                "Set-Cookie": "disposable-errand-session=signed-in; HttpOnly; SameSite=Lax; Path=/",
                Location: "/account",
              })
              .end();
            break;
          case "/account":
          case "/continue":
            if (!request.headers.cookie?.includes("disposable-errand-session=signed-in")) {
              if (request.url === "/continue") {
                response.writeHead(401).end();
              } else {
                response.writeHead(200, { "Content-Type": "text/plain" }).end("Sign-in required");
              }
            } else if (request.url === "/continue") {
              response.writeHead(303, { Location: `${privateOrigin}/private` }).end();
            } else {
              response.writeHead(200, { "Content-Type": "text/plain" }).end("Signed-in fixture");
            }
            break;
          case "/private":
            privateRequests += 1;
            response.writeHead(200, { "Content-Type": "text/plain" }).end("Private fixture");
            break;
          case "/redirect-image":
            response.writeHead(302, { Location: `${privateOrigin}/private-image${url.search}` }).end();
            break;
          case "/private-image":
            privateImages += 1;
            response.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" }).end(pixel);
            break;
          case "/allowed-image":
            response.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" }).end(pixel);
            break;
          default:
            response.writeHead(404).end();
        }
      });
      await new Promise<void>((resolve, reject) => {
        fixture.once("error", reject);
        fixture.listen(0, "127.0.0.1", resolve);
      });
      const port = (fixture.address() as AddressInfo).port;
      const accountOrigin = `http://127.0.0.1:${port}`;
      // Use distinct origin names at the same disposable HTTP server, without external DNS.
      const privateOrigin = `http://localhost:${port}`;
      const loadImages = (page: Page) =>
        step("image probes", ERRAND_TEST_PROBE_TIMEOUT_MS, () =>
          page.evaluate(
            async (sources) =>
              Promise.all(
                sources.map(
                  (source) =>
                    new Promise<string>((resolve) => {
                      const image = new Image();
                      const timeout = setTimeout(() => resolve("timeout"), 5_000);
                      const finish = (result: string) => {
                        clearTimeout(timeout);
                        resolve(result);
                      };
                      image.onload = () => finish("loaded");
                      image.onerror = () => finish("blocked");
                      image.src = source;
                      document.body.append(image);
                    }),
                ),
              ),
            [
              `/allowed-image?probe=${++probe}`,
              `${privateOrigin}/private-image?probe=${probe}-direct`,
              `/redirect-image?probe=${probe}-redirected`,
            ],
          ),
        );
      try {
        let phase = "start";
        let started = performance.now();
        const timings: Record<string, number> = {};
        function mark(next: string): void {
          const now = performance.now();
          timings[phase] = Math.round(now - started);
          phase = next;
          started = now;
        }
        const guarded = await startResource(
          "launch managed Chrome",
          ERRAND_TEST_LAUNCH_TIMEOUT_MS,
          (signal) =>
            launchErrandBrowser({
              channel: "chrome",
              profileDir: makeProfileDir(),
              headless: HEADLESS,
              networkAllowlist: ["127.0.0.1", "*"],
              chromiumTimeoutMs: ERRAND_TEST_LAUNCH_TIMEOUT_MS,
              signal,
              onLaunchPhase: mark,
            }),
          track,
        ).catch((error: unknown) => {
          const failedPhase = phase;
          mark("failed");
          throw new Error(
            `${error instanceof Error ? error.message : "Chrome launch failed"} (phase=${failedPhase}, ms=${JSON.stringify(timings)})`,
            { cause: error },
          );
        });
        console.info("[errand-browser] managed Chrome launch (ms)", timings);
        openBrowsers.push(guarded);
        expect(phase).toBe("ready");
        expect(Object.keys(timings)).toEqual([
          "start",
          "playwright",
          "profile-lock",
          "proxy",
          "chromium",
          "guards",
          "first-page",
          "overlay",
        ]);
        expect(hasGatewayErrandEgress(guarded)).toBe(true);
        expect(hasGatewayErrandEgress({ ...guarded })).toBe(false);
        const guardedPage = guarded.page();
        expect((await gotoStep("managed login", guardedPage, `${accountOrigin}/login`))?.status()).toBe(200);
        expect(await readBodyStep("managed login", guardedPage)).toBe("Signed-in fixture");
        expect(await loadImages(guardedPage)).toEqual(["loaded", "blocked", "blocked"]);
        expect(privateImages).toBe(0);
        await expect(
          step("managed blocked continue", ERRAND_TEST_NAVIGATION_TIMEOUT_MS, () =>
            guardedPage.goto(`${accountOrigin}/continue`, { timeout: 8_000 }),
          ),
        ).rejects.toThrow();
        expect(privateRequests).toBe(0);

        const ordinary = await startResource(
          "launch ordinary Chrome",
          ERRAND_TEST_LAUNCH_TIMEOUT_MS,
          () =>
            chromium.launchPersistentContext(makeProfileDir(), {
              channel: "chrome",
              headless: HEADLESS,
              timeout: ERRAND_TEST_LAUNCH_TIMEOUT_MS,
            }),
          track,
        );
        try {
          const tab =
            ordinary.pages()[0] ??
            (await step("open ordinary tab", ERRAND_TEST_NAVIGATION_TIMEOUT_MS, () => ordinary.newPage()));
          expect((await gotoStep("ordinary login", tab, `${accountOrigin}/login`))?.status()).toBe(200);
          expect(await readBodyStep("ordinary login", tab)).toBe("Signed-in fixture");
          expect(await loadImages(tab)).toEqual(["loaded", "loaded", "loaded"]);
          expect(privateImages).toBe(2);

          // Chrome can provision a new network context in the same browser. Confirm that administering that context
          // leaves the already-signed-in tab's session and traffic alone.
          const proxy = await startResource(
            "start egress proxy",
            ERRAND_TEST_LAUNCH_TIMEOUT_MS / 2,
            (signal) => startBrowserEgressProxy({ allowlist: ["127.0.0.1", "*"], signal }),
            track,
          );
          try {
            const protectedContext = await startResource(
              "create protected context",
              ERRAND_TEST_LAUNCH_TIMEOUT_MS,
              () =>
                ordinary.browser()!.newContext({
                  proxy: { server: proxy.serverUrl, bypass: "<-loopback>" },
                  serviceWorkers: "block",
                }),
              track,
            );
            try {
              const protectedTab = await step("open protected tab", ERRAND_TEST_NAVIGATION_TIMEOUT_MS, () =>
                protectedContext.newPage(),
              );
              expect((await gotoStep("protected account", protectedTab, `${accountOrigin}/account`))?.status()).toBe(
                200,
              );
              expect(await readBodyStep("protected account", protectedTab)).toBe("Sign-in required");
              expect((await gotoStep("protected login", protectedTab, `${accountOrigin}/login`))?.status()).toBe(200);
              expect(await readBodyStep("protected login", protectedTab)).toBe("Signed-in fixture");
              expect(await loadImages(protectedTab)).toEqual(["loaded", "blocked", "blocked"]);
              expect(privateImages).toBe(2);

              expect(await readBodyStep("ordinary tab after protected context", tab)).toBe("Signed-in fixture");
              expect(await loadImages(tab)).toEqual(["loaded", "loaded", "loaded"]);
              expect(privateImages).toBe(4);
            } finally {
              await closeStep("close protected context", protectedContext);
            }
          } finally {
            await closeStep("close egress proxy", proxy);
          }
          expect((await gotoStep("ordinary continue", tab, `${accountOrigin}/continue`))?.status()).toBe(200);
          expect(tab.url()).toBe(`${privateOrigin}/private`);
          expect(privateRequests).toBe(1);
        } finally {
          await closeStep("close ordinary Chrome", ordinary);
        }
      } finally {
        // The managed browser stays open until afterEach, so drop its keep-alive sockets rather than wait on them.
        await step(
          "close fixture server",
          ERRAND_TEST_CLOSE_TIMEOUT_MS,
          () =>
            new Promise<void>((resolve) => {
              fixture.close(() => resolve());
              fixture.closeAllConnections();
            }),
        );
      }
    },
    ERRAND_EGRESS_TEST_TIMEOUT_MS,
  );

  it("reclaims a stale lock whose pid is alive but was not refreshed", async () => {
    const profileDir = makeProfileDir();
    const lockPath = path.join(profileDir, ".goatcitadel-errand.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "someone-else" }));
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(lockPath, old, old);
    const browser = await launch(profileDir);
    expect(browser.isClosed()).toBe(false);
  }, 60_000);

  it("rejects launch when cancellation occurs while loading Playwright", async () => {
    const controller = new AbortController();
    const realLoad = playwrightRuntime.loadPlaywright;
    const loading = vi.spyOn(playwrightRuntime, "loadPlaywright").mockImplementationOnce(async () => {
      controller.abort();
      return realLoad();
    });
    try {
      await expect(
        launchErrandBrowser({
          profileDir: makeProfileDir(),
          headless: HEADLESS,
          networkAllowlist: ["127.0.0.1"],
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ code: "launch_failed", message: "The errand browser launch was aborted." });
    } finally {
      loading.mockRestore();
    }
  });

  it("starts Chromium on Linux with the font variable it would otherwise add while starting", async () => {
    const realPlatform = process.platform;
    const launchPersistentContext = vi.fn().mockRejectedValue(new Error("stop here"));
    const loading = vi
      .spyOn(playwrightRuntime, "loadPlaywright")
      .mockResolvedValueOnce({ chromium: { launch: vi.fn(), launchPersistentContext } } as never);
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      await expect(
        launchErrandBrowser({ profileDir: makeProfileDir(), headless: true, networkAllowlist: ["127.0.0.1"] }),
      ).rejects.toMatchObject({ code: "launch_failed" });
      expect(launchPersistentContext).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ env: expect.objectContaining({ FC_FONTATIONS: expect.any(String) }) }),
      );
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
      loading.mockRestore();
    }
  });

  it("classifies a failed Playwright import as a browser launch error", async () => {
    const loaderFailure = new Error("Playwright fixture failed");
    const loading = vi.spyOn(playwrightRuntime, "loadPlaywright").mockRejectedValueOnce(loaderFailure);
    try {
      await expect(
        launchErrandBrowser({
          profileDir: makeProfileDir(),
          headless: HEADLESS,
          networkAllowlist: ["127.0.0.1"],
        }),
      ).rejects.toMatchObject({ name: "ErrandBrowserLaunchError", code: "launch_failed", cause: loaderFailure });
    } finally {
      loading.mockRestore();
    }
  });

  it("permits only one concurrent launcher to take a stale profile marker", async () => {
    const profileDir = makeProfileDir();
    fs.writeFileSync(path.join(profileDir, ".goatcitadel-errand.lock"), "");
    const results = await Promise.allSettled([launch(profileDir), launch(profileDir)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toMatchObject([
      { reason: { code: "profile_locked" } },
    ]);
  }, 60_000);

  it("keeps separate browser profiles open independently", async () => {
    const [first, second] = await Promise.all([launch(makeProfileDir()), launch(makeProfileDir())]);
    expect(first.isClosed()).toBe(false);
    expect(second.isClosed()).toBe(false);
  }, 60_000);

  it("allows an immediate relaunch after close", async () => {
    const profileDir = makeProfileDir();
    const first = await launch(profileDir);
    await first.close();
    await launch(profileDir);
  }, 60_000);

  it("reports profile_locked when the profile is already open", async () => {
    const profileDir = makeProfileDir();
    await launch(profileDir);
    const second = launchErrandBrowser({ profileDir, headless: HEADLESS, networkAllowlist: ["127.0.0.1"] });
    await expect(second).rejects.toBeInstanceOf(ErrandBrowserLaunchError);
    await expect(second).rejects.toMatchObject({ code: "profile_locked" });
  }, 60_000);

  it("fires onClosed when the page is closed by the user", async () => {
    const browser = await launch(makeProfileDir());
    let calls = 0;
    const closed = new Promise<void>((resolve) => {
      browser.onClosed(() => {
        calls += 1;
        resolve();
      });
    });
    expect(browser.isClosed()).toBe(false);
    await browser.page().close();
    await step("notify on last page close", ERRAND_TEST_CLOSE_TIMEOUT_MS, () => closed);
    await browser.close();
    expect(calls).toBe(1);
    expect(browser.isClosed()).toBe(true);
  }, 60_000);

  it("captures a PNG for the model and for people", async () => {
    const browser = await launch(makeProfileDir());
    await browser.page().goto(baseUrl);
    const forModel = await browser.captureForModel();
    const forPeople = await browser.captureForPeople();
    expect(forModel.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
    expect(forPeople.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
  }, 60_000);

  it.each([false, true])(
    "requires the re-approved revision after a reload (fresh approval: %s)",
    async (reapproved) => {
      const browser = await launch(makeProfileDir());
      const page = browser.page();
      await page.addInitScript(() => window.addEventListener("click", () => localStorage.setItem("clicked", "yes")));
      await page.goto(baseUrl);
      const result = await browser.runActions([{ type: "click", x: 320, y: 140, button: "left" }], async () => {
        await page.reload();
        return reapproved ? { approvedNavigationRevision: browser.navigationRevision() } : "proceed";
      });
      expect(result.ran).toBe(reapproved ? 1 : 0);
      if (!reapproved)
        expect(result).toMatchObject({ halted: true, error: "The browser page changed during action approval." });
      expect(await page.evaluate(() => localStorage.getItem("clicked"))).toBe(reapproved ? "yes" : null);
    },
    60_000,
  );

  it("relays the operator's press and release, and drops a press whose pause has ended", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.addInitScript(() => {
      const log = (kind: string) => () =>
        localStorage.setItem("pointer", (localStorage.getItem("pointer") ?? "") + kind);
      window.addEventListener("mousedown", log("d"));
      window.addEventListener("mouseup", log("u"));
    });
    await page.goto(baseUrl);
    await expect(browser.relayOperatorPointer!({ type: "down", x: 320, y: 140 }, () => false)).rejects.toThrow(
      "no longer paused",
    );
    expect(await page.evaluate(() => localStorage.getItem("pointer"))).toBeNull();
    await browser.relayOperatorPointer!({ type: "down", x: 320, y: 140 }, () => true);
    // A release goes through even when the pause has ended: a held button is never left down.
    await browser.relayOperatorPointer!({ type: "up", x: 320, y: 140 }, () => false);
    expect(await page.evaluate(() => localStorage.getItem("pointer"))).toBe("du");
  }, 60_000);

  it("drops a press when the pause ends while the pointer moves to it", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.addInitScript(() => window.addEventListener("mousedown", () => localStorage.setItem("pressed", "yes")));
    await page.goto(baseUrl);
    let paused = true;
    const move = page.mouse.move.bind(page.mouse);
    vi.spyOn(page.mouse, "move").mockImplementationOnce(async (x, y, options) => {
      await move(x, y, options);
      paused = false;
    });
    await expect(browser.relayOperatorPointer!({ type: "down", x: 320, y: 140 }, () => paused)).rejects.toThrow(
      "no longer paused",
    );
    expect(await page.evaluate(() => localStorage.getItem("pressed"))).toBeNull();
  }, 60_000);

  it("keeps a relayed press on the page that took it when another page takes over", async () => {
    const browser = await launch(makeProfileDir());
    const first = browser.page();
    await first.goto(baseUrl);
    await first.evaluate(() => {
      const marks: string[] = [];
      (window as unknown as { marks: string[] }).marks = marks;
      window.addEventListener("mousedown", () => marks.push("down"));
      window.addEventListener("mouseup", () => marks.push("up"));
    });
    await browser.relayOperatorPointer!({ type: "down", x: 320, y: 140 });
    const second = await first.context().newPage();
    await second.goto(baseUrl);
    expect(browser.page()).toBe(second);
    await expect(browser.relayOperatorPointer!({ type: "move", x: 330, y: 140 })).rejects.toThrow("page changed");
    await browser.relayOperatorPointer!({ type: "up", x: 330, y: 140 });
    expect(await first.evaluate(() => (window as unknown as { marks: string[] }).marks)).toEqual(["down", "up"]);
  }, 60_000);

  it("lets go without moving on a document that replaced the pressed one in the same tab", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    await browser.relayOperatorPointer!({ type: "down", x: 320, y: 140 });
    await page.goto(baseUrl);
    expect(browser.page()).toBe(page);
    await page.evaluate(() => {
      const marks: string[] = [];
      (window as unknown as { marks: string[] }).marks = marks;
      window.addEventListener("mousemove", () => marks.push("move"));
    });
    await browser.relayOperatorPointer!({ type: "up", x: 400, y: 200 });
    expect(await page.evaluate(() => (window as unknown as { marks: string[] }).marks)).toEqual([]);
  }, 60_000);

  it("lets go at once when a relayed press fails, and holds nothing for it", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const up = vi.spyOn(page.mouse, "up");
    vi.spyOn(page.mouse, "down").mockRejectedValueOnce(new Error("down failed"));
    await expect(browser.relayOperatorPointer!({ type: "down", x: 320, y: 140 })).rejects.toThrow("down failed");
    expect(up).toHaveBeenCalledTimes(1);
    // Nothing is left pressed: a move on the page is not refused as a press on another page.
    await expect(browser.relayOperatorPointer!({ type: "move", x: 330, y: 150 })).resolves.toBeUndefined();
  }, 60_000);

  it("says the button may still be down when a failed press cannot be let go, and lets go on that page later", async () => {
    const browser = await launch(makeProfileDir());
    const first = browser.page();
    await first.goto(baseUrl);
    await first.evaluate(() => {
      const marks: string[] = [];
      (window as unknown as { marks: string[] }).marks = marks;
      window.addEventListener("mousedown", () => marks.push("down"));
      window.addEventListener("mouseup", () => marks.push("up"));
    });
    // The press reaches the page but reports a failure, and so does the release that cleans up after it.
    const down = first.mouse.down.bind(first.mouse);
    const downFailed = new Error("down failed");
    vi.spyOn(first.mouse, "down").mockImplementationOnce(async () => {
      await down();
      throw downFailed;
    });
    vi.spyOn(first.mouse, "up").mockRejectedValueOnce(new Error("up failed"));
    const failure = await browser.relayOperatorPointer!({ type: "down", x: 320, y: 140 }).catch((error) => error);
    expect(failure).toBeInstanceOf(ErrandPointerStillDownError);
    expect(failure.cause).toBe(downFailed);
    // The page that took the press is remembered, so a later release lets go there and not on a newer page.
    const second = await first.context().newPage();
    await second.goto(baseUrl);
    await browser.relayOperatorPointer!({ type: "up", x: 320, y: 140 });
    expect(await first.evaluate(() => (window as unknown as { marks: string[] }).marks)).toEqual(["down", "up"]);
  }, 60_000);

  it("checks the dispatch fence after an awaited cursor update", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.addInitScript(() => window.addEventListener("click", () => localStorage.setItem("clicked", "yes")));
    await page.goto(baseUrl);
    await browser.overlay.render({ mode: "driving", bannerText: "Driving", cursor: { x: 0, y: 0 } });
    let active = true;
    const render = browser.overlay.render.bind(browser.overlay);
    vi.spyOn(browser.overlay, "render").mockImplementationOnce(async (state) => {
      await render(state);
      active = false;
    });
    const result = await browser.runActions([{ type: "click", x: 320, y: 140, button: "left" }], async () => ({
      canDispatch: () => active,
    }));
    expect(active).toBe(false);
    expect(result).toMatchObject({ halted: true, ran: 0 });
    expect(await page.evaluate(() => localStorage.getItem("clicked"))).toBeNull();
  }, 60_000);

  it("follows a new web tab, and falls back to a web page when the followed tab leaves the web", async () => {
    const browser = await launch(makeProfileDir());
    const first = browser.page();
    await first.goto(baseUrl);
    const second = await first.context().newPage();
    expect(browser.page()).toBe(second);
    await second.goto("data:text/html,<p>not a web page</p>");
    await expect.poll(() => browser.page() === first, { timeout: ERRAND_TEST_NAVIGATION_TIMEOUT_MS }).toBe(true);
    expect(browser.currentUrl()).toBe(baseUrl);
    const png = await browser.captureForModel();
    expect(png.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
  }, 60_000);

  it("stays open on Chrome's error page when a page fails to load, so the errand can go elsewhere", async () => {
    const browser = await launch(makeProfileDir());
    await browser.page().goto(baseUrl);
    const page = browser.page();
    const revision = browser.navigationRevision();
    await expect(page.goto("http://10.0.0.1/", { timeout: 10_000 })).rejects.toThrow(/net::ERR_BLOCKED_BY_CLIENT/u);
    await expect
      .poll(() => browser.navigationRevision(), { timeout: ERRAND_TEST_NAVIGATION_TIMEOUT_MS })
      .toBeGreaterThan(revision);
    expect(browser.page()).toBe(page);
    expect(browser.isClosed()).toBe(false);
    const png = await browser.captureForModel();
    expect(png.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
    await browser.page().goto(baseUrl, { timeout: 10_000 });
    expect(browser.currentUrl()).toBe(baseUrl);
  }, 60_000);

  it("stops when navigation leaves no eligible tab for browser errands", async () => {
    const browser = await launch(makeProfileDir());
    await browser
      .page()
      .goto("data:text/html,<p>not a web page</p>")
      .catch(() => undefined);
    await expect.poll(() => browser.isClosed()).toBe(true);
    expect(browser.currentUrl()).toBe("");
    await expect(browser.captureForPeople()).rejects.toThrow("no active web page");
  }, 60_000);

  it.skipIf(HEADLESS)(
    "restores a minimized window before capturing",
    async () => {
      const browser = await launch(makeProfileDir());
      await browser.page().goto(baseUrl);
      const cdp = await browser.page().context().newCDPSession(browser.page());
      const { windowId } = await cdp.send("Browser.getWindowForTarget");
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
      const png = await browser.captureForModel();
      expect(png.length).toBeGreaterThan(0);
      expect(png.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
      const after = await cdp.send("Browser.getWindowForTarget");
      expect(after.bounds.windowState).toBe("normal");
    },
    60_000,
  );
});
