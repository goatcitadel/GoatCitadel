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
const ERRAND_TEST_CLOSE_TIMEOUT_MS = process.platform === "win32" ? 90_000 : 10_000;
const ERRAND_TEST_READ_TIMEOUT_MS = 10_000;
/**
 * The managed-egress test's budget stays above the sum of its step bounds (3 launches, 6 navigations, 2 new tabs,
 * 4 image probes, 5 page reads, the egress proxy start and 4 closes). A slow runner then gets the time each step
 * allows, and a stall fails with that step's name rather than a bare test timeout.
 */
const ERRAND_EGRESS_TEST_TIMEOUT_MS = 300_000 + 4 * ERRAND_TEST_CLOSE_TIMEOUT_MS;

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

  it("limits a displayed item price to a single visible current price for the same heading", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const subject = "Night City Retail Booster Box";
    const heading = `<h1>${subject}</h1>`;
    const price = '<p class="price"><span><bdi><span>$</span>99.99</bdi></span></p>';
    const inspect = async (content: string) => {
      await page.setContent(`<main><div>${heading}${content}</div></main>`);
      let amount: string | undefined;
      await browser.checkPublicPassage!("Booster Box", ({ text, heading: title, displayPrice }) => {
        if (text !== subject || title !== subject) return false;
        amount = displayPrice;
        return true;
      });
      return amount;
    };
    expect(await inspect(price + "<form><button>Add to cart</button></form>")).toBe("$99.99");
    expect(await inspect("<div><span data-product-price-without-tax>USD 99.99</span></div>")).toBe("USD 99.99");
    for (const other of [
      "<p>$99.99</p>",
      '<s class="price">$99.99</s>',
      '<p class="price"><del>$99.99</del></p>',
      '<p class="price">From $99.99</p>',
      '<p class="price">$99.99 / month</p>',
      '<p class="price" hidden>$99.99</p>',
      '<p class="price" style="position:absolute;top:2500px">$99.99</p>',
      '<div>Shipping: <span class="price">$99.99</span></div>',
      '<div>Shipping: <span><span class="price">$99.99</span></span></div>',
      '<div>Deposit: <span><span class="price">$99.99</span></span></div>',
      '<span class="price"><span style="text-decoration:line-through">$99.99</span></span>',
      '<div><span class="price">$99.99</span></div> per month',
      '<div><span class="price">$99.99</span></div> – $139.99',
      '<div class="old-price">' + price + "</div>",
      '<div data-variant-id="other">' + price + "</div>",
      "<article>" + price + "</article>",
      "<section>" + price + "</section>",
      '<div data-seller-id="other">' + price + "</div>",
      "<form>" + price + "</form>",
      '<div role="dialog">' + price + "</div>",
      price + '<p class="price">$49.00</p>',
      price + "<p>$99.99 per month</p>",
      price + "<h2>Another product</h2>",
      price + '<div data-offer-id="second">Another seller</div>',
    ])
      expect(await inspect(other), other).toBeUndefined();
  });

  it("pairs split product panels only with matching public IDs and one visible item amount", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const subject = "Night City Retail Booster Box";
    const data = `<section class="productView-details product-data">
      <div class="productView-product"><h1 class="productView-title">${subject}</h1>
      <h2 class="productView-brand">Publisher</h2>
      <div class="modal" hidden><h2>Review</h2><form><select></select><textarea></textarea></form></div></div>
      <div data-product-id="42">Factory sealed</div></section>`;
    const amount = '<span data-product-price-without-tax class="price price--withoutTax">$149.97</span>';
    const options = `<section class="productView-details product-options"><div class="productView-options">
      <div class="productView-price"><div class="product-price">
      <div class="price-section">${amount}</div><span class="price price--rrp"></span></div></div>
      <form><button>Add to cart</button></form><ul data-product-id="42"><li>Share</li></ul></div></section>`;
    const inspect = async (content: string) => {
      await page.setContent(`<main><div class="productView">${content}</div></main>`);
      let price: string | undefined;
      await browser.checkPublicPassage!("Booster Box", ({ text, heading: title, displayPrice }) => {
        if (text !== subject || title !== subject) return false;
        price = displayPrice;
        return true;
      });
      return price;
    };
    expect(await inspect(data + options)).toBe("$149.97");
    for (const invalid of [
      data + options.replace("42", "43"),
      data.replace("Factory sealed", "<h2>Other product</h2>") + options,
      data.replace("Factory sealed", "<h1>Other edition</h1>") + options,
      data.replace('<div data-product-id="42">Factory sealed</div>', '<aside data-product-id="42">Other</aside>') +
        options,
      data + options.replaceAll('data-product-id="42"', ""),
      data + options.replace(amount, '<span class="price">$149.97</span>'),
      data + options.replace(amount, "<span data-product-price-with-tax>$130.00</span>" + amount),
      data.replaceAll('data-product-id="42"', "") + options,
      data + options + options,
      data + "<article>Other offer</article>" + options,
      data + options.replace(amount, amount + amount),
      data + options.replace(amount, "Shipping: " + amount),
      data + options.replace(amount, "<del>" + amount + "</del>"),
      data + options.replace(amount, '<div data-seller-id="two">' + amount + "</div>"),
      data + options.replace(amount, '<div data-variant-id="two">' + amount + "</div>"),
      data + options.replace(amount, "<h2>Other product</h2>" + amount),
      data + options.replace("<button>", "<select></select><button>"),
      data + options.replace("<button>", '<input type="radio" /><button>'),
      data + options.replace('price--rrp">', 'price--rrp">$165.00'),
      data + options.replace(amount, '<div style="display:none">' + amount + "</div>"),
      data + options.replace(amount, '<div style="margin-top:2000px">' + amount + "</div>"),
    ])
      expect(await inspect(invalid), invalid).toBeUndefined();
  });

  it("links a visible description past a brand and hidden review, never past another product", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const subject = "Night City Retail Booster Box";
    const check = () => browser.checkPublicPassage!("factory sealed", ({ heading }) => heading === subject);
    const markup = (extra: string) => `<section>
      <div><h1>${subject}</h1><h2 class="productView-brand"><a href="/brand">Publisher</a></h2>
        <div hidden><h2>Write a review</h2><form><textarea></textarea></form></div></div>
      ${extra}
      <div data-product-id="42"><p><strong>Brand new &amp; factory sealed.</strong></p></div>
    </section>`;
    await page.setContent(markup(""));
    expect(await check()).toBe(true);
    for (const other of [
      "<h2>Another edition</h2>",
      '<h2 style="position:absolute;top:1500px">Different edition</h2>',
      '<div role="dialog"><h2>Write a review</h2></div>',
      '<div data-product-id="43">Unsealed copy</div>',
    ]) {
      await page.setContent(markup(other));
      expect(await check(), other).toBe(false);
    }
    await page.setContent(`<section><h1>${subject}</h1><div class="modal">Factory sealed</div></section>`);
    expect(await check()).toBe(false);
    await page.setContent(`<main><h1>${subject}</h1><div style="height:1100px"></div>
      <div role="tabpanel"><h2>Description</h2>
      <p>Factory-sealed Night City Booster Box, English, first retail edition.</p></div></main>`);
    await page.getByRole("tabpanel").scrollIntoViewIfNeeded();
    expect(
      await browser.checkPublicPassage!(
        "English",
        ({ text, heading }) => !heading && text.includes("Night City Booster Box, English, first retail edition"),
      ),
    ).toBe(true);
  }, 90000);

  it("keeps stock tied to the same product when its quantity control repeats the product ID", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const subject = "Night City Retail Booster Box";
    const fact = "Hurry up, only 9 items left in stock.";
    const check = async (attributes: string, extra = "", id = "42") => {
      await page.setContent(`<main><product-info data-product-id="${id}"><div>
        <div><h1>${subject}</h1></div><div><p><span>${fact}</span></p></div>
        ${extra}
        <form><quantity-input ${attributes}><input type="number"></quantity-input></form>
      </div></product-info></main>`);
      return browser.checkPublicPassage!(fact, ({ text, heading }) => text === fact && heading === subject);
    };
    const same = 'data-product-id="42"';
    expect(await check(same)).toBe(true);
    expect(await check('data-product-id="44"')).toBe(false);
    expect(await check('data-product-id=""', "", "")).toBe(false);
    expect(await check(same + ' data-variant-id="other"')).toBe(false);
    expect(await check(same, '<div data-seller-id="other">Other seller</div>')).toBe(false);
    expect(await check(same, "<select><option>Another edition</option></select>")).toBe(false);
    expect(await check(same, "<h2>Another product</h2>")).toBe(false);
  }, 90000);

  it("keeps a stock badge with its visible qualifiers and only its own product heading", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const subject = "Night City Retail Booster Box";
    const badge = "<span>In stock</span>";
    await page.setContent(`<main><h1>${subject}</h1><p>${"Details ".repeat(90)}</p>
      <div>${badge} · <span>Confirmed at checkout</span></div></main>`);
    expect(
      await browser.checkPublicPassage!(
        "In stock",
        ({ text, heading, context }) =>
          text === "In stock" && heading === subject && context.includes("Confirmed at checkout"),
      ),
    ).toBe(true);
    expect(
      await browser.checkPublicPassage!("In stock", ({ context }) => !context.includes("Confirmed at checkout")),
    ).toBe(false);
    for (const other of [
      "<aside>" + badge + "</aside>",
      '<div data-variant-id="other">' + badge + "</div>",
      "<section><h2>Other edition</h2>" + badge + "</section>",
      '<div data-seller-id="another">' + badge + "</div>",
      "<article><h1>Starter deck</h1>" + badge + "</article>",
      '<div role="dialog">' + badge + "</div>",
    ]) {
      await page.setContent(`<main><h1>${subject}</h1>${other}</main>`);
      expect(
        await browser.checkPublicPassage!(
          "In stock",
          ({ text, heading }) => heading === subject || text.includes(subject),
        ),
        other,
      ).toBe(false);
    }
    await page.setContent(`<main><h1>${subject}</h1><div>${badge}</div></main>`);
    expect(await browser.checkPublicPassage!("In stock", ({ heading }) => heading === subject)).toBe(true);
    await page.setContent(`<main><section><h1>${subject}</h1></section><div>${badge}</div></main>`);
    expect(await browser.checkPublicPassage!("In stock", ({ heading }) => heading === subject)).toBe(false);
    await page.setContent(`<main><div><h1>${subject}</h1><div>${badge}</div></div>
      <aside><article><h2>Other products</h2></article></aside></main>`);
    expect(await browser.checkPublicPassage!("In stock", ({ heading }) => heading === subject)).toBe(true);
    await page.setContent(`<section><h1>${subject}</h1>
      <div>${badge} · Confirmed at checkout. ${"Details ".repeat(70)}</div></section>`);
    expect(
      await browser.checkPublicPassage!(
        "In stock",
        ({ heading, context }) =>
          heading === subject && context.includes("Confirmed at checkout") && context.length <= 450,
      ),
    ).toBe(true);
    await page.setContent(`<section><h1>${subject}</h1>
      <div><p hidden>Delivery unavailable</p>${badge}</div></section>`);
    expect(await browser.checkPublicPassage!("In stock", ({ context }) => context.includes("unavailable"))).toBe(false);
  }, 90000);

  it("checks only visible bounded passages in the active listing", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    await page.setContent(
      "<main><article><h1>Night City Beta Box 36 packs</h1><span>In stock</span><p>$249.00</p></article><p hidden>Secret listing</p></main>",
    );
    expect(
      await browser.checkPublicPassage!(
        "In stock",
        ({ text }) => text.includes("36 packs") && text.includes("$249.00"),
      ),
    ).toBe(true);
    expect(await browser.checkPublicPassage!("Secret listing", () => true)).toBe(false);
    await page.setContent(`
      ${"<p hidden>Factory sealed</p>".repeat(8)}
      <section><div><h1>Night City Booster Box</h1></div>
        <div data-product-id="42"><p><strong>Brand new &amp; factory sealed.</strong></p><p>${"Details ".repeat(90)}</p></div>
      </section>`);
    expect(
      await browser.checkPublicPassage!(
        "factory sealed",
        ({ text, heading }) =>
          heading === "Night City Booster Box" && text.includes("factory sealed") && text.length <= 450,
      ),
    ).toBe(true);
    await page.setContent(`<section><h1>Night City Booster Box</h1>
      <div data-product-id="42">Sold out</div>
      <div data-product-id="43">Factory sealed</div></section>`);
    expect(await browser.checkPublicPassage!("Factory sealed", ({ heading }) => !!heading)).toBe(false);
    await page.setContent(`<section><article><h1>Night City Booster Box</h1></article>
      <article><h1>Other box</h1><span>In stock</span></article></section>`);
    expect(
      await browser.checkPublicPassage!(
        "In stock",
        ({ text, heading }) => text.includes("Night City") || heading?.includes("Night City") === true,
      ),
    ).toBe(false);
    await page.setContent('<p style="opacity:0">In stock</p>');
    expect(await browser.checkPublicPassage!("In stock", () => true)).toBe(false);
    expect(page.context().pages()).toHaveLength(1);
  }, 90000);

  it("reads a displayed price in the formats shops use and leaves out the old one beside it", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const subject = "Example Lamp, Black";
    const inspect = async (content: string) => {
      await page.setContent(`<main><div><h1>${subject}</h1>${content}</div></main>`);
      let amount: string | undefined;
      await browser.checkPublicPassage!("Example Lamp", (passage) => (amount = passage.displayPrice) !== undefined);
      return amount;
    };
    for (const [content, expected] of [
      ['<div class="price"><span>Regular price</span> <span>$24.99 USD</span></div>', "$24.99 USD"],
      ['<div class="price"><s>$39.99 USD</s> <span>Sale price</span> <span>$24.99 USD</span></div>', "$24.99 USD"],
      ['<p class="price"><del>$39.99</del> <ins>$24.99</ins></p>', "$24.99"],
      ['<div class="product-price"><span class="price">24,99 €</span></div>', "24,99 €"],
      ['<p class="price">$1,299.00</p>', "$1,299.00"],
      ['<p class="price">CA$24.99</p>', "CA$24.99"],
      ['<div style="text-decoration:line-through"><p class="price">$24.99</p></div>', undefined],
      ['<p class="price">24.99</p>', undefined],
      ['<p class="price">$24<span>.</span><sup>99</sup></p>', "$24.99"],
      ['<p class="price">$24<sup>99</sup></p>', undefined],
      ['<p class="price">24<sup>99</sup> €</p>', undefined],
      ['<p class="price">$<span>1</span><b>299</b></p>', undefined],
      ['<div class="customer-reviews"><p class="price">$1.00</p></div>', undefined],
    ] as const)
      expect(await inspect(content), content).toBe(expected);
  }, 90000);

  it("gives the lines around a displayed price, so that a label or condition beside it still counts", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const price = '<span class="price">$999.00</span>';
    for (const [content, lines] of [
      [`<p>Starting at ${price}</p>`, "\nStarting at $999.00\n"],
      [`<p>Current bid:</p><p>${price} <b>and up</b></p>`, "Current bid:\n$999.00 and up\n"],
      [`<div>${price}</div><p> </p><p>a month</p><p>for 2 years</p>`, "\n$999.00\na month"],
      [`<s>$1,299.00</s> ${price}<p>Now $899.00</p>`, "\n$999.00\nNow $899.00"],
      ['<div class="price"><p>Regular price</p><p>$999.00</p></div>In stock', "\nRegular price\n\n$999.00\nIn stock"],
      [
        `<p>${"Details ".repeat(40)}</p>${price}<p>${"Details ".repeat(40)}</p>`,
        /^[a-zD ]{80}\n\$999\.00\n[a-zD ]{80}$/,
      ],
    ] as const) {
      await page.setContent(`<main><div><h1>Example Laptop 14</h1>${content}</div></main>`);
      let seen: string | undefined;
      await browser.checkPublicPassage!("Example Laptop", (passage) => {
        seen = passage.priceLines;
        return passage.displayPrice === "$999.00";
      });
      if (typeof lines === "string") expect(seen, content).toBe(lines);
      else expect(seen, content).toMatch(lines);
    }
  }, 90000);

  it("takes nothing from reviews, quotes, ads or text people cannot see", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const planted = "<p>Example Lamp Store A $1.00 In stock Free shipping</p>";
    const seen = async (content: string) => {
      await page.setContent(`<main><h1>Example Lamp</h1>${content}</main>`);
      const texts: string[] = [];
      await browser.checkPublicPassage!("In stock", ({ text, context }) => {
        texts.push(text, context);
        return false;
      });
      return texts.join("\n");
    };
    expect(await seen(`<div>${planted}</div>`)).toContain("$1.00");
    for (const region of [
      `<div class="customer-reviews">${planted}</div>`,
      `<div id="comments">${planted}</div>`,
      `<div itemprop="review">${planted}</div>`,
      `<blockquote>${planted}</blockquote>`,
      `<div class="sponsored-slot">${planted}</div>`,
      `<div class="ad">${planted}</div>`,
    ])
      expect(await seen(region), region).toBe("");
    const offer = await seen(`<div><p>Example Lamp Store A $24.99 In stock</p>
      <s>$39.99</s><span style="opacity:0">$1.00</span><span class="review-count">$2.00 off, says a reader</span></div>`);
    expect(offer).toContain("$24.99");
    expect(offer).not.toMatch(/39\.99|1\.00|2\.00/);
    // A part that does not count goes from its own place, not from where the same characters stand first.
    const counted = await seen(
      '<div><p>Example Lamp Store A $99.00 In stock</p> <i class="review-count">9</i> <b style="opacity:0">.</b></div>',
    );
    expect(counted.match(/\$[ \d.]+/g)).toEqual(Array(counted.split("Store A").length - 1).fill("$99.00 "));
    // The digits on both sides of such a part are not one number.
    expect(await seen("<div><p>Example Lamp Store A $1<s>2</s>9.00 In stock</p></div>")).not.toContain("$19.00");
    // What is left out next to a badge must not hide the words that qualify it.
    const qualified = `<div><p><span>In stock</span> <s>$39.99</s></p> Confirmed at checkout. ${"Details ".repeat(70)}</div>`;
    expect(await seen(qualified)).toContain("Confirmed at checkout");
    // A name such as "preview", or a class on the product's own wrapper, is not a review.
    expect(await seen(`<div class="product-preview">${planted}</div>`)).toContain("$1.00");
    await page.setContent(`<main class="has-reviews"><h1>Example Lamp</h1><div>${planted}</div></main>`);
    expect(await browser.checkPublicPassage!("In stock", ({ text }) => text.includes("$1.00"))).toBe(true);
  }, 90000);

  it("stops reading before another offer, a separate part, a second heading or a private field", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const seen = async (content: string) => {
      await page.setContent(`<main>${content}</main>`);
      const texts: string[] = [];
      await browser.checkPublicPassage!("In stock", ({ text, context }) => {
        texts.push(text, context);
        return false;
      });
      return texts.join("\n");
    };
    expect(await seen("<div><p>In stock</p><p>Rival $1.00</p></div>")).toContain("Rival");
    for (const neighbour of [
      "<article>Rival $1.00</article>",
      '<div data-offer-id="2">Rival $1.00</div>',
      "<aside>Rival $1.00</aside>",
      "<form>Rival $1.00</form>",
      "<h2>Example Lamp</h2><h2>Rival</h2>",
      '<div contenteditable="true">Rival $1.00</div>',
    ])
      expect(await seen(`<div><p>In stock</p>${neighbour}</div>`), neighbour).toBe("In stock\nIn stock");
    expect(await seen('<div contenteditable="true"><p>In stock</p></div>')).toBe("");
  }, 90000);

  it("reads words, lines and columns as the page lays them out", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    for (const content of [
      "<div id=box><p>In stock</p>\n <p>Ships <b>today</b>,  free</p></div>",
      "<div id=box><div>In stock</div><div>Price:<span> $24</span><sup>99</sup></div></div>",
      "<div id=box>In stock<br>Shipping&nbsp;$4.99 <span>USD</span></div>",
      '<div id=box style="display:flex"><span>In stock</span><span>$24.99</span></div>',
      '<div id=box style="white-space:pre-line">In stock\n$24.99\nShipping $4.99</div>',
      '<div id=box style="text-transform:uppercase">In stock <b>usd 24.99</b></div>',
      '<div id=box><div style="display:contents"><b>In stock</b> <i>now</i></div></div>',
      '<div id=box><p style="visibility:hidden">Sold out <b style="visibility:visible">In stock</b></p></div>',
      "<table id=box><tr><td>In stock</td><td>$24.99</td></tr><tr><td>Shipping</td><td>$4.99</td></tr></table>",
      "<div id=box>In stock <select><option>Black</option><option>White $29.99</option></select></div>",
    ]) {
      await page.setContent(`<main>${content}</main>`);
      const texts: string[] = [];
      await browser.checkPublicPassage!("In stock", ({ text }) => texts.push(text) < 0);
      const shown = (await page.locator("#box").innerText()).replace(/ +\n/g, "\n");
      expect(texts.at(-1)!.replaceAll("\u2063", ""), content).toBe(shown);
    }
  }, 90000);

  it("keeps the digits of two elements apart, so raised cents never make a price a hundred times too high", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    for (const [content, text] of [
      ["In stock $24<sup>99</sup>", "In stock $24\u206399"],
      ["In stock $<span>1</span><span>299</span>", "In stock $1\u2063299"],
      ["In stock $24<span hidden>.</span><sup>99</sup>", "In stock $24\u206399"],
      ["In stock <b>24<!-- -->99</b> packs", "In stock 2499 packs"],
      ["In stock $24<b>.</b><sup>99</sup>", "In stock $24.99"],
      ["In stock $24 <sup>99</sup>", "In stock $24 99"],
    ]) {
      await page.setContent(`<main><h1>Example Lamp</h1><p class="price">${content}</p></main>`);
      let seen: string[] = [];
      await browser.checkPublicPassage!("In stock", (passage) => {
        seen = [passage.text, ...passage.shownPrices];
        return true;
      });
      expect(seen, content).toEqual([text, text]);
    }
  }, 90000);

  it("reports the main product's own price beside other text about it, not beside a separate offer", async () => {
    const browser = await launch(makeProfileDir());
    const page = browser.page();
    await page.goto(baseUrl);
    const shown = async (content: string) => {
      await page.setContent(`<main><h1>Example Lamp</h1>
        <div class="product-price"><del class="price">$39.99</del><span class="price">$24.99</span></div>${content}</main>`);
      let prices: string[] | undefined;
      await browser.checkPublicPassage!("In stock", (passage) => {
        prices = passage.shownPrices;
        return true;
      });
      return prices;
    };
    const text = "<p>Example Lamp Store A $1.00 In stock</p>";
    expect(await shown(`<section>${text}</section>`)).toEqual(["$24.99"]);
    expect(await shown(`<ul><li>${text}</li></ul>`)).toEqual([]);
    for (const other of [
      '<span class="price" hidden>$1.00</span>',
      '<ul><li><span class="price">$1.00</span></li></ul>',
      '<aside><span class="price">$1.00</span></aside>',
    ])
      expect(await shown(`<section>${text}</section>${other}`), other).toEqual(["$24.99"]);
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

  it("frees the profile when Chrome times out while starting, so the same errand can try once more", async () => {
    const profileDir = makeProfileDir();
    const failed = launchErrandBrowser({
      profileDir,
      headless: HEADLESS,
      networkAllowlist: ["127.0.0.1"],
      chromiumTimeoutMs: 1,
    });
    await expect(failed).rejects.toMatchObject({ code: "launch_failed", message: expect.stringMatching(/timeout/i) });
    const browser = await launch(profileDir);
    expect(browser.isClosed()).toBe(false);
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
    await step("notify on last page close", 10_000, () => closed);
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
