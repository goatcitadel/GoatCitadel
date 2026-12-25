import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BrowserContext, CDPSession, Page } from "playwright";
import { installBrowserRequestGuards, buildPlaywrightContextOptions } from "../browser-tools.js";
import { startBrowserEgressProxy, type BrowserEgressProxy } from "../browser-egress-proxy.js";
import {
  BROWSER_CHROMIUM_SECURITY_ARGS,
  chromiumLaunchEnvironment,
  isMissingPlaywrightBrowserError,
  loadPlaywright,
} from "../playwright-runtime.js";
import { COMPUTER_SCREEN, type ErrandTargetInfo } from "./computer-actions.js";
import { dispatchComputerAction, pointOf } from "./computer-dispatch.js";
import { createErrandOverlay, ErrandOverlayError } from "./errand-overlay.js";
import type { ErrandSurfaceSession } from "./errand-surface.js";
import { describeFocusedOverCdp, describePointOverCdp } from "./errand-target-cdp.js";

export type ErrandBrowserLaunchErrorCode = "profile_locked" | "chrome_missing" | "launch_failed";

export class ErrandBrowserLaunchError extends Error {
  readonly code: ErrandBrowserLaunchErrorCode;

  constructor(code: ErrandBrowserLaunchErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ErrandBrowserLaunchError";
    this.code = code;
  }
}

export interface ErrandBrowserLaunchOptions {
  /** The persistent Chrome profile directory (cookies, logins and extensions live here). */
  profileDir: string;
  /** Use the operator's installed Chrome instead of the bundled Chromium. */
  channel?: "chrome";
  /** Defaults to false: errands run in a visible window. */
  headless?: boolean;
  /** Host allowlist for the egress proxy and request guards. Private/LAN targets stay blocked unless named. */
  networkAllowlist: string[];
  blockedHosts?: string[];
  signal?: AbortSignal;
  /** Keep the native launch bounded too when a caller has an overall startup deadline. */
  chromiumTimeoutMs?: number;
  /** Phase names only. No profile paths, page contents or network data. */
  onLaunchPhase?: (
    phase: "playwright" | "profile-lock" | "proxy" | "chromium" | "guards" | "first-page" | "overlay" | "ready",
  ) => void;
}

/** Browser operations that the Gateway uses for an errand. Browser implementations own their transport. */
export interface ErrandBrowserSession extends ErrandSurfaceSession {
  currentUrl(): string;
  /** Check a short public observation against visible text. Never return the page text to the model. */
  checkPublicPassage?(fact: string, matches: (text: string) => boolean): Promise<boolean>;
  /** Changes when the active page or any document in it navigates. */
  navigationRevision(): number;
  /**
   * Like describeTarget, but with GoatCitadel's overlay verified hidden for the read, so an approval card covering the
   * page is not mistaken for the target. An inspection failure rejects; null means the inspection found no target.
   */
  describeTargetBeneathOverlay(x: number, y: number): Promise<ErrandTargetInfo | null>;
  /**
   * Like describeFocused, but with GoatCitadel's overlay verified hidden for the read, the way an approval re-check reads
   * the page. An inspection failure rejects; null means nothing was focused.
   */
  describeFocusedBeneathOverlay(): Promise<ErrandTargetInfo | null>;
  /**
   * Sends the operator's own pointer, relayed from another device, to the page: press, move while pressed, release.
   * Only the Gateway's remote hand-over calls this, while the errand is paused for the operator; the errand model has
   * no path to it. Points are viewport pixels and are clamped to the viewport. `stillAllowed` is checked again at
   * dispatch for a press or move, so one that waited behind other input never lands after the pause ended; a release
   * always goes through, even once the network proxy has closed, so a held button is never left down. A drag and the
   * release go to the page that took the press: a drag after another page took over is refused, and the release still
   * lets go on the pressed page. A press that fails is let go at once; if that fails too, it rejects with
   * `ErrandPointerStillDownError` and the caller must send a release later.
   */
  relayOperatorPointer?(event: ErrandOperatorPointerEvent, stillAllowed?: () => boolean): Promise<void>;
}

/** One relayed pointer step from the operator's other device. */
export interface ErrandOperatorPointerEvent {
  type: "down" | "move" | "up";
  x: number;
  y: number;
}

/**
 * A relayed press failed and so did the release that follows it, so the page may still hold the button down. The browser
 * remembers the page that took the press; the caller must keep trying a release, or close the browser.
 */
export class ErrandPointerStillDownError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The press failed and could not be let go. The mouse button may still be down.", options);
    this.name = "ErrandPointerStillDownError";
  }
}

/** The managed browser also exposes its Playwright page for inspection by its callers. */
export interface ErrandBrowser extends ErrandBrowserSession {
  page(): Page;
}

const VIEWPORT = COMPUTER_SCREEN;
/** The pause after an action batch so the page can react before the next screenshot. */
const ACTION_SETTLE_MS = 300;
const PROFILE_LOCKED_PATTERN =
  /user data directory is already in use|processsingleton|existing browser session|profile.{0,40}(in use|locked)/iu;
const CHROME_MISSING_PATTERN = /executable doesn't exist|distribution '?chrome'? is not found|chromium distribution/iu;

/**
 * Only web pages (and a blank page that is about to load one) become the page an errand looks at and acts on;
 * extension pages (a password manager's popup, say) and browser-internal pages never do.
 */
/** Chrome shows this page when a web page fails to load (a refused address, a network error). */
const CHROME_LOAD_ERROR_PAGE_URL = "chrome-error://chromewebdata/";

export function isErrandFollowablePageUrl(url: string): boolean {
  // A failed load stays followable: the errand reads the error and goes elsewhere instead of losing its window.
  return url === "" || url === "about:blank" || url === CHROME_LOAD_ERROR_PAGE_URL || /^https?:\/\//iu.test(url);
}

const guardedErrandBrowsers = new WeakMap<ErrandBrowserSession, BrowserEgressProxy>();

/** Only the in-process launcher can attest that it installed the Gateway's network boundary. */
export function hasGatewayErrandEgress(browser: ErrandBrowserSession): boolean {
  return guardedErrandBrowsers.get(browser)?.isListening() === true && !browser.isClosed();
}

export async function launchErrandBrowser(options: ErrandBrowserLaunchOptions): Promise<ErrandBrowser> {
  // The proxy lives as long as the browser, which outlives the errand that launched it (the next errand reuses the
  // window). The launch signal only aborts a launch still in progress; once launched, close() ends the proxy.
  const proxyLifetime = new AbortController();
  const abortLaunch = (): void => proxyLifetime.abort();
  options.signal?.addEventListener("abort", abortLaunch, { once: true });
  if (options.signal?.aborted) abortLaunch();
  let releaseLock: (() => void) | undefined;
  let egress: BrowserEgressProxy | undefined;
  let context: BrowserContext | undefined;
  try {
    proxyLifetime.signal.throwIfAborted();
    options.onLaunchPhase?.("playwright");
    const playwright = await loadPlaywright<typeof import("playwright")>();
    proxyLifetime.signal.throwIfAborted();
    options.onLaunchPhase?.("profile-lock");
    releaseLock = acquireProfileLock(options.profileDir);
    options.onLaunchPhase?.("proxy");
    egress = await startBrowserEgressProxy({
      allowlist: options.networkAllowlist,
      blockedHosts: options.blockedHosts,
      signal: proxyLifetime.signal,
    });
    const { proxy, serviceWorkers } = buildPlaywrightContextOptions({}, undefined, egress.serverUrl);
    proxyLifetime.signal.throwIfAborted();
    options.onLaunchPhase?.("chromium");
    context = await playwright.chromium.launchPersistentContext(options.profileDir, {
      timeout: options.chromiumTimeoutMs,
      channel: options.channel,
      headless: options.headless ?? false,
      viewport: { ...VIEWPORT },
      deviceScaleFactor: 1,
      args: [...BROWSER_CHROMIUM_SECURITY_ARGS],
      ...chromiumLaunchEnvironment(),
      proxy,
      serviceWorkers,
    });
    proxyLifetime.signal.throwIfAborted();
    options.onLaunchPhase?.("guards");
    await installBrowserRequestGuards(context, [options.networkAllowlist]);
    proxyLifetime.signal.throwIfAborted();
    options.onLaunchPhase?.("first-page");
    const firstPage = context.pages().find(isFollowableErrandPage) ?? (await context.newPage());
    proxyLifetime.signal.throwIfAborted();
    options.onLaunchPhase?.("overlay");
    const browser = await createErrandBrowser(context, firstPage, egress, releaseLock);
    proxyLifetime.signal.throwIfAborted();
    if (!egress.isListening()) {
      throw new ErrandBrowserLaunchError("launch_failed", "The Browser Errands network proxy is unavailable.");
    }
    options.onLaunchPhase?.("ready");
    guardedErrandBrowsers.set(browser, egress);
    return browser;
  } catch (error) {
    await context?.close().catch(() => undefined);
    await egress?.close().catch(() => undefined);
    releaseLock?.();
    if (proxyLifetime.signal.aborted) {
      throw new ErrandBrowserLaunchError("launch_failed", "The errand browser launch was aborted.", { cause: error });
    }
    throw classifyLaunchError(error, options.channel);
  } finally {
    options.signal?.removeEventListener("abort", abortLaunch);
  }
}

function clampToViewport(value: number, size: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(Math.round(value), 0), size - 1);
}

const PROFILE_LOCK_FILE = ".goatcitadel-errand.lock";
const PROFILE_LOCK_DATABASE = ".goatcitadel-errand-lock.sqlite";
const LOCK_HEARTBEAT_MS = 3_000;
const LOCK_STALE_AFTER_MS = 15_000;

interface ProfileLockRecord {
  pid: number;
  token: string;
}

function isFollowableErrandPage(page: Page): boolean {
  return !page.isClosed() && isErrandFollowablePageUrl(page.url());
}

/** SQLite holds an OS file lock for this profile until close or process exit. It stores no records. */
function acquireProfileLock(profileDir: string): () => void {
  fs.mkdirSync(profileDir, { recursive: true });
  const lock = new DatabaseSync(path.join(profileDir, PROFILE_LOCK_DATABASE), { timeout: 0 });
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) {
      throw new ErrandBrowserLaunchError("profile_locked", "The errand browser profile lock is already in use.");
    }
    throw error;
  }
  try {
    const releaseMarker = acquireProfileMarker(profileDir);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        releaseMarker();
      } finally {
        lock.close();
      }
    };
  } catch (error) {
    lock.close();
    throw error;
  }
}

/**
 * Keep the marker understood by older launchers. Among current launchers, the kernel lock
 * guarantees only one process can recover a stale marker or create a new one.
 */
function acquireProfileMarker(profileDir: string): () => void {
  const lockPath = path.join(profileDir, PROFILE_LOCK_FILE);
  const record: ProfileLockRecord = { pid: process.pid, token: randomUUID() };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify(record), { flag: "wx" });
      const heartbeat = setInterval(() => {
        try {
          const now = new Date();
          fs.utimesSync(lockPath, now, now);
        } catch {
          // Ignore: the lock file is gone, so there is nothing left to refresh; stop the heartbeat.
          clearInterval(heartbeat);
        }
      }, LOCK_HEARTBEAT_MS);
      heartbeat.unref();
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        clearInterval(heartbeat);
        if (readLockRecord(lockPath)?.token === record.token) {
          fs.rmSync(lockPath, { force: true });
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new ErrandBrowserLaunchError("launch_failed", "The errand browser profile could not be locked.", {
          cause: error,
        });
      }
      if (isLockHolderLive(lockPath)) {
        throw new ErrandBrowserLaunchError(
          "profile_locked",
          "The errand browser profile is already open in another window. Close that window and try again.",
        );
      }
      fs.rmSync(lockPath, { force: true });
    }
  }
  throw new ErrandBrowserLaunchError("profile_locked", "The errand browser profile is already open.");
}

function readLockRecord(lockPath: string): ProfileLockRecord | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<ProfileLockRecord>;
    if (Number.isInteger(parsed.pid) && (parsed.pid as number) > 0 && typeof parsed.token === "string") {
      return { pid: parsed.pid as number, token: parsed.token };
    }
  } catch {
    // Fall back to stale: unreadable or malformed locks are treated as stale.
  }
  return undefined;
}

function isLockHolderLive(lockPath: string): boolean {
  const record = readLockRecord(lockPath);
  if (!record) {
    return false;
  }
  try {
    if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_AFTER_MS) {
      return false;
    }
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function classifyLaunchError(error: unknown, channel: string | undefined): ErrandBrowserLaunchError {
  if (error instanceof ErrandBrowserLaunchError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (PROFILE_LOCKED_PATTERN.test(message)) {
    return new ErrandBrowserLaunchError(
      "profile_locked",
      "The errand browser profile is already open in another window. Close that window and try again.",
      { cause: error },
    );
  }
  if (isMissingPlaywrightBrowserError(error) || CHROME_MISSING_PATTERN.test(message)) {
    return new ErrandBrowserLaunchError(
      "chrome_missing",
      channel === "chrome"
        ? "Google Chrome was not found. Install Chrome, or use the bundled Chromium."
        : "The bundled Chromium is not installed.",
      { cause: error },
    );
  }
  return new ErrandBrowserLaunchError("launch_failed", `The errand browser failed to launch: ${message}`, {
    cause: error,
  });
}

async function createErrandBrowser(
  context: BrowserContext,
  firstPage: Page,
  egress: BrowserEgressProxy,
  releaseLock: () => void,
): Promise<ErrandBrowser> {
  let activePage = firstPage;
  let navigationRevision = 0;
  /** The page that took the operator's relayed press; its drag and release go there, never to another page. */
  let pressedPage: Page | undefined;
  /** The navigation revision the relayed press landed on: after a navigation its release does not move on the new page. */
  let pressedRevision: number | undefined;
  let closing = false;
  let closed = false;
  const requireActivePage = (): Page => {
    if (closing || closed || !isFollowableErrandPage(activePage)) {
      throw new Error("The errand browser has no active web page.");
    }
    return activePage;
  };
  const overlay = createErrandOverlay(requireActivePage);
  const listeners = new Set<() => void>();

  const finalize = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    releaseLock();
    void egress.close().catch(() => undefined);
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Ignore a faulty listener (non-fatal) so the others and cleanup still run.
      }
    }
    listeners.clear();
  };

  context.on("close", finalize);
  context.on("page", (page) => {
    watchPage(page);
    if (!closing && isFollowableErrandPage(page)) {
      activePage = page;
      navigationRevision += 1;
      void overlay.attach(page).catch(() => undefined);
    }
  });
  for (const page of context.pages()) {
    watchPage(page);
    if (page !== firstPage && isFollowableErrandPage(page)) {
      void overlay.attach(page).catch(() => undefined);
    }
  }

  function watchPage(page: Page): void {
    page.on("close", () => onPageClosed(page));
    page.on("framenavigated", (frame) => {
      if (activePage !== page) return;
      navigationRevision += 1;
      // A followed page that turns into an extension or browser page hands the errand back to a web page.
      if (frame === page.mainFrame() && !isErrandFollowablePageUrl(page.url())) {
        selectAnotherPage(page);
      }
    });
  }

  function selectAnotherPage(page: Page): void {
    if (closing || closed) return;
    const fallback = context
      .pages()
      .filter((candidate) => candidate !== page && isFollowableErrandPage(candidate))
      .at(-1);
    if (fallback) {
      activePage = fallback;
      navigationRevision += 1;
      void overlay.attach(fallback).catch(() => undefined);
    } else {
      closing = true;
      void context.close().catch(() => undefined);
    }
  }

  function onPageClosed(page: Page): void {
    if (activePage === page) selectAnotherPage(page);
  }

  async function ensureWindowVisible(page: Page): Promise<void> {
    let session: CDPSession | undefined;
    try {
      session = await context.newCDPSession(page);
      const { windowId, bounds } = await session.send("Browser.getWindowForTarget");
      if (bounds.windowState === "minimized") {
        await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
      }
      await page.bringToFront();
    } catch {
      // Best-effort: headless contexts have no real window; the screenshot below still works.
    } finally {
      await session?.detach().catch(() => undefined);
    }
  }

  async function screenshot(): Promise<Buffer> {
    const page = requireActivePage();
    await ensureWindowVisible(page);
    return page.screenshot({ type: "png" });
  }

  /** Moves the drawn cursor; purely cosmetic, so overlay failures never stop an action. */
  async function moveCursor(point: { x: number; y: number }): Promise<void> {
    try {
      const snapshot = await overlay.snapshot();
      if (snapshot.mode === "driving") {
        await overlay.render({ mode: "driving", bannerText: snapshot.bannerText ?? "", cursor: point });
      }
    } catch {
      // Best-effort, non-fatal: cursor drawing never blocks the errand.
    }
  }

  async function settle(
    ran: number,
    halted: boolean,
    error?: string,
  ): Promise<{ ran: number; halted: boolean; error?: string }> {
    await new Promise((resolve) => setTimeout(resolve, ACTION_SETTLE_MS));
    return error === undefined ? { ran, halted } : { ran, halted, error };
  }

  await overlay.attach(firstPage);

  return {
    geometry: { ...VIEWPORT, monitorId: null, dpi: 96 },
    overlay,
    describeTarget: async (x, y) => describePointOverCdp(context, requireActivePage(), x, y),
    describeTargetBeneathOverlay: (x, y) =>
      overlay.withOverlayHidden((page) => describePointOverCdp(context, page, x, y, { rejectOnFailure: true })),
    describeFocused: async () => describeFocusedOverCdp(context, requireActivePage()),
    describeFocusedBeneathOverlay: () =>
      overlay.withOverlayHidden((page) => describeFocusedOverCdp(context, page, { rejectOnFailure: true })),
    async runActions(actions, beforeAction) {
      let ran = 0;
      for (const [index, action] of actions.entries()) {
        const originalRevision = navigationRevision;
        const decision = await beforeAction(action, index);
        if (decision === "halt") {
          return await settle(ran, true);
        }
        const authority = typeof decision === "object" ? decision : undefined;
        const approvedRevision = authority?.approvedNavigationRevision ?? originalRevision;
        if (navigationRevision !== approvedRevision) {
          return await settle(ran, true, "The browser page changed during action approval.");
        }
        const point = pointOf(action);
        if (point) {
          await moveCursor(point);
        }
        // Every mouse and keyboard action goes through the overlay's automation guard so Esc and the overlay's own
        // controls never mistake it for the operator.
        try {
          const send = async () => {
            if (!egress.isListening()) throw new Error("The Browser Errands network proxy closed.");
            if (navigationRevision !== approvedRevision) return "navigation_changed" as const;
            if (authority?.canDispatch?.() === false) return "operator_pause" as const;
            await dispatchComputerAction(requireActivePage(), action);
            return "sent" as const;
          };
          // A navigate sends no mouse or keyboard input, and its page load can take many seconds: it runs outside the
          // automation guard so the operator's Stop and Take over still work while the page loads.
          const dispatched = action.type === "navigate" ? await send() : await overlay.withAutomationInput(send);
          if (dispatched === "operator_pause") return await settle(ran, true);
          if (dispatched === "navigation_changed")
            return await settle(ran, true, "The browser page changed before input.");
        } catch (error) {
          const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0]?.trim() ?? "";
          return await settle(ran, false, `action ${index + 1} (${action.type}) failed: ${detail}`);
        }
        ran += 1;
      }
      return await settle(ran, false);
    },
    async relayOperatorPointer(event, stillAllowed) {
      if (closing || closed) throw new Error("The errand browser is closed.");
      const release = event.type === "up";
      if (!release && !egress.isListening()) throw new Error("The Browser Errands network proxy closed.");
      const x = clampToViewport(event.x, VIEWPORT.width);
      const y = clampToViewport(event.y, VIEWPORT.height);
      if (release) {
        // The release goes to the page that took the press. A page that has closed holds no button.
        const page = pressedPage ?? requireActivePage();
        if (page.isClosed()) {
          pressedPage = undefined;
          pressedRevision = undefined;
          return;
        }
        await overlay.withAutomationInput(async () => {
          // A navigation since the press (even in the same tab, and even while this waited for the guard) means a new
          // document that never took it: let go where the button already is, so that document gets no held-button move.
          const sameDocument =
            page === activePage && (pressedRevision === undefined || pressedRevision === navigationRevision);
          // A release with the proxy closed only lets go, where the button already is: it sends nothing new.
          if (egress.isListening() && sameDocument) await page.mouse.move(x, y);
          await page.mouse.up();
        });
        pressedPage = undefined;
        pressedRevision = undefined;
        return;
      }
      const page = requireActivePage();
      if (event.type === "move" && pressedPage !== undefined && pressedPage !== page) {
        throw new Error("The page changed during the press.");
      }
      // Through the automation guard, so the overlay's own controls never read the relayed press as a click on them.
      await overlay.withAutomationInput(async () => {
        if (!egress.isListening()) throw new Error("The Browser Errands network proxy closed.");
        if (stillAllowed?.() === false) throw new Error("The errand is no longer paused for you.");
        await page.mouse.move(x, y);
        if (event.type !== "down") return;
        // Again after the move: the pause may have ended while it was awaited, and a press must not land after that.
        if (stillAllowed?.() === false) throw new Error("The errand is no longer paused for you.");
        pressedPage = page;
        pressedRevision = navigationRevision;
        try {
          await page.mouse.down();
        } catch (error) {
          // A press that failed may still have reached the page, so let go here at once.
          // If that fails too, keep the page that may still hold the button, so a later release goes there.
          try {
            await page.mouse.up();
          } catch {
            throw new ErrandPointerStillDownError({ cause: error });
          }
          pressedPage = undefined;
          pressedRevision = undefined;
          throw error;
        }
      });
    },
    page: () => activePage,
    currentUrl: () => (closing || closed || !isFollowableErrandPage(activePage) ? "" : activePage.url()),
    navigationRevision: () => navigationRevision,
    async checkPublicPassage(fact, matches) {
      if (closing || closed || !isFollowableErrandPage(activePage)) return false;
      const page = activePage;
      const revision = navigationRevision;
      try {
        return await overlay.withOverlayHidden(async (visible) => {
          if (page !== visible) return false;
          const passages = await page.getByText(fact, { exact: false }).evaluateAll((elements) => {
            const candidates: string[] = [];
            for (const item of elements.slice(0, 6)) {
              const box = item.getBoundingClientRect();
              if (
                !box.width ||
                !box.height ||
                box.top >= innerHeight ||
                box.bottom <= 0 ||
                box.left >= innerWidth ||
                box.right <= 0
              )
                continue;
              let el: HTMLElement | null = item instanceof HTMLElement ? item : null;
              for (let i = 0; i < 5 && el && el !== document.body; i++, el = el.parentElement) {
                if (el.querySelector("input[type=password],textarea,[contenteditable=true]")) break;
                const text = el.innerText;
                if (!text || text.length > 450) break;
                candidates.push(text);
              }
            }
            return candidates;
          });
          return page === activePage && revision === navigationRevision && passages.some(matches);
        });
      } catch (error) {
        if (error instanceof ErrandOverlayError) throw error;
        return false;
      }
    },
    async captureForModel() {
      // The overlay is hidden on, and the screenshot taken of, the same page, even if another tab opens meanwhile.
      return overlay.withOverlayHidden(async (page) => {
        await ensureWindowVisible(page);
        return page.screenshot({ type: "png" });
      });
    },
    captureForPeople: () => screenshot(),
    isClosed: () => closing || closed,
    onClosed(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      closing = true;
      await context.close().catch(() => undefined);
      finalize();
      // close() is idempotent, including when the context close event started proxy shutdown.
      await egress.close();
    },
  };
}
