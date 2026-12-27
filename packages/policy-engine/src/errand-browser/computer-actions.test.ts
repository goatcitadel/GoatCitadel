import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { finishBrowserCleanup } from "./browser-cleanup.test-support.js";
import { normalizeComputerActions, type ComputerAction } from "./computer-actions.js";
import { loadPlaywright } from "../playwright-runtime.js";
import { createErrandOverlay } from "./errand-overlay.js";
import { hasGatewayErrandEgress, launchErrandBrowser, type ErrandBrowser } from "./errand-browser.js";

const HEADLESS = process.env.ERRAND_BROWSER_HEADED !== "1";

const PAGE = `<html><body style="margin:0">
<input id="pw" type="password" style="position:absolute;left:20px;top:20px;width:200px;height:30px">
<input id="otp" name="verification_code" autocomplete="one-time-code" style="position:absolute;left:20px;top:70px;width:200px;height:30px">
<form onsubmit="return false" style="position:absolute;left:20px;top:120px">
  <input id="plain" style="width:200px;height:30px"><button id="buy" type="submit" style="width:200px;height:40px">Place your order</button>
</form>
<input id="keys" style="position:absolute;left:20px;top:250px;width:200px;height:30px">
<div id="msg" contenteditable="true" style="position:absolute;left:20px;top:300px;width:200px;height:30px"><p id="msgp">hi</p></div>
<script>
window.__keys = [];
document.addEventListener("keydown", function (e) { window.__keys.push(e.key); }, true);
</script>
</body></html>`;

const FORMS_PAGE = `<html><body style="margin:0">
<form method="post" onsubmit="return false" style="position:absolute;left:20px;top:20px">
  <input id="name" style="width:200px;height:30px"><button id="send" style="width:200px;height:40px">Submit</button>
</form>
<form action="/find" onsubmit="return false" style="position:absolute;left:20px;top:120px">
  <input id="q" name="q" style="width:200px;height:30px"><input type="submit" value="Go" style="width:200px;height:40px">
</form>
<a href="/somewhere" style="position:absolute;left:20px;top:220px;width:200px;height:30px;display:block">Elsewhere</a>
<form action="/find" onsubmit="return false" style="position:absolute;left:20px;top:320px">
  <input id="q2" name="q" style="width:200px;height:30px"><button formmethod="post" style="width:200px;height:40px">Go</button>
</form>
<form method="post" onsubmit="return false" style="position:absolute;left:20px;top:420px">
  <button type="buton" style="width:200px;height:40px">Continue</button>
</form>
<form action="/find" onsubmit="return false" style="position:absolute;left:20px;top:520px">
  <input name="q" style="width:200px;height:30px"><input type="image" formmethod="post" alt="Go" style="width:40px;height:30px">
</form>
</body></html>`;

const DECOY_PAGE = `<html><body style="margin:0">
<button id="buy" style="position:absolute;left:20px;top:20px;width:200px;height:40px">Place your order</button>
<div style="position:absolute;left:0;top:0;width:400px;height:200px;pointer-events:none;background:transparent">
  <button style="width:300px;height:100px">Add to cart</button>
</div>
</body></html>`;

const SHADOW_PAGE = `<html><body style="margin:0">
<div id="host" style="position:absolute;left:20px;top:300px;width:220px;height:40px"></div>
<script>
var root = document.getElementById("host").attachShadow({ mode: "open" });
root.innerHTML = '<input class="sp" type="password" style="width:200px;height:30px;margin:0">';
</script>
</body></html>`;

const CLOSED_PAGE = `<html><body style="margin:0">
<div id="closed" style="position:absolute;left:20px;top:300px;width:220px;height:40px"></div>
<fancy-box id="fancy" style="position:absolute;left:20px;top:360px;width:220px;height:60px;display:block"><span>slotted</span></fancy-box>
<script>
var a = document.getElementById("closed").attachShadow({ mode: "closed" });
a.innerHTML = '<input type="password" style="width:200px;height:30px;margin:0">';
var b = document.getElementById("fancy").attachShadow({ mode: "closed" });
b.innerHTML = '<input type="password" style="width:200px;height:30px;margin:0;display:block"><slot></slot>';
</script>
</body></html>`;

const INNER_CLOSED_PAGE = `<html><body style="margin:0">
<div id="h" style="width:220px;height:40px"></div>
<script>
document.getElementById("h").attachShadow({ mode: "closed" }).innerHTML = '<input type="password" style="width:200px;height:30px;margin:0">';
</script>
</body></html>`;

const FRAME_CLOSED_PAGE = `<html><body style="margin:0">
<iframe id="f" src="/innerclosed" style="position:absolute;left:20px;top:400px;width:300px;height:100px;border:0"></iframe>
</body></html>`;

const COMPONENTS_PAGE = `<html><head><style>
body { margin: 0 }
body > * { position: absolute; left: 20px }
</style><script>
function define(name, html, mode) {
  customElements.define(name, class extends HTMLElement {
    constructor() { super(); this.attachShadow({ mode: mode || "open" }).innerHTML = html; }
  });
}
var svg = '<svg style="display:block;width:30px;height:30px"><rect width="30" height="30"/></svg>';
define("x-icon", '<style>:host{display:inline-block}</style>' + svg);
define("x-closed-icon", '<style>:host{display:inline-block}</style>' + svg, "closed");
define("x-button", '<button style="width:200px;height:40px;padding:0;text-align:left"><slot></slot></button>');
define("x-wrapped", '<x-button><b><slot></slot></b></x-button>');
define("x-item", '<div role="menuitem" style="width:200px;height:40px"></div>');
define("x-words", '<div style="width:100px;height:30px"></div>');
</script></head><body>
<button style="top:20px;width:200px;height:40px;padding:0;text-align:left"><x-icon></x-icon> Send</button>
<button style="top:80px;width:200px;height:40px;padding:0;text-align:left"><x-closed-icon></x-closed-icon> Send</button>
<x-button id="order" style="top:140px">Place order</x-button>
<x-button style="top:200px"><x-icon></x-icon> Send</x-button>
<x-button aria-label="Send" style="top:260px"><x-icon></x-icon></x-button>
<x-wrapped style="top:460px">Place order</x-wrapped>
<x-item title="Send" style="top:520px"></x-item>
<a href="#lamp" style="top:320px;display:block"><x-words id="buy"></x-words>Example Lamp</a>
<main tabindex="-1" style="top:400px"><x-words id="post"></x-words>Welcome back</main>
<script>
document.getElementById("buy").shadowRoot.querySelector("div").textContent = "Buy now";
document.getElementById("post").shadowRoot.querySelector("div").textContent = "Post";
</script>
</body></html>`;

const INNER_PAGE = `<html><body style="margin:0"><input id="ipw" type="password" style="width:200px;height:30px;margin:0"></body></html>`;

const FRAME_PAGE = `<html><body style="margin:0">
<iframe id="f" src="/inner" style="position:absolute;left:20px;top:400px;width:300px;height:100px;border:0"></iframe>
</body></html>`;

function crossOriginPage(otherOrigin: string): string {
  return `<html><body style="margin:0">
<iframe id="x" src="${otherOrigin}inner" style="position:absolute;left:20px;top:400px;width:300px;height:100px;border:0"></iframe>
</body></html>`;
}

describe("normalizeComputerActions", () => {
  it("ignores irrelevant fields", () => {
    const result = normalizeComputerActions([
      { type: "click", x: 10, y: 20, button: "left", text: "", keys: [], scroll_x: 0, path: [] },
    ]);
    expect(result.errors).toEqual([]);
    expect(result.actions).toEqual([{ type: "click", x: 10, y: 20, button: "left" }]);
  });

  it("reads a navigate action's http(s) address and rejects other schemes, sign-in details and junk", () => {
    expect(normalizeComputerActions([{ type: "navigate", url: " https://example.com/a?b=1 " }])).toEqual({
      actions: [{ type: "navigate", url: "https://example.com/a?b=1" }],
      errors: [],
    });
    const bad = normalizeComputerActions([
      { type: "navigate" },
      { type: "navigate", url: "example.com" },
      { type: "navigate", url: "file:///C:/secrets.txt" },
      { type: "navigate", url: "javascript:alert(1)" },
      { type: "navigate", url: "https://user:pass@example.com/" },
      { type: "navigate", url: `https://example.com/${"a".repeat(2_100)}` },
    ]);
    expect(bad.actions).toEqual([]);
    expect(bad.errors).toEqual([
      "action 1 needs a url to open.",
      "action 2 needs a full web address such as https://example.com.",
      "action 3 can open only http and https addresses.",
      "action 4 can open only http and https addresses.",
      "action 5 must not carry a user name or password in the address.",
      "action 6 has a url longer than 2048 characters.",
    ]);
  });

  it("rejects out-of-range coordinates", () => {
    const result = normalizeComputerActions([{ type: "click", x: 1400, y: 20 }]);
    expect(result.actions).toEqual([]);
    expect(result.errors[0]).toContain("action 1");
    expect(result.errors[0]).toContain("outside the 1280x800 screen");
  });

  it("drops unknown types, maps wheel to middle and reads OpenAI scroll fields", () => {
    const result = normalizeComputerActions([
      { type: "teleport" },
      { type: "click", x: 1, y: 2, button: "wheel" },
      { type: "scroll", x: 5, y: 6, scroll_x: 0, scroll_y: 300 },
    ]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("action 1");
    expect(result.actions).toEqual([
      { type: "click", x: 1, y: 2, button: "middle" },
      { type: "scroll", x: 5, y: 6, scrollX: 0, scrollY: 300 },
    ]);
  });

  it("rejects typed text with new lines, tabs or other control characters", () => {
    const result = normalizeComputerActions([
      { type: "type", text: "Hi\n" },
      { type: "type", text: "user\tsecret" },
      { type: "type", text: "line\r" },
      { type: "type", text: `bell${String.fromCharCode(7)}` },
      { type: "type", text: "plain text, ok" },
    ]);
    expect(result.actions).toEqual([{ type: "type", text: "plain text, ok" }]);
    expect(result.errors).toHaveLength(4);
    expect(result.errors[0]).toContain("action 1");
    expect(result.errors[0]).toContain("keypress");
    expect(result.errors[1]).toContain("action 2");
  });

  it("splits chord strings into keys and keeps the plus key itself", () => {
    const result = normalizeComputerActions([
      { type: "keypress", keys: ["ctrl+Enter"] },
      { type: "keypress", keys: ["Ctrl + Shift + t"] },
      { type: "keypress", keys: ["+"] },
      { type: "keypress", keys: ["Ctrl++"] },
      { type: "keypress", keys: ["++"] },
      { type: "keypress", keys: ["a+b+c+d+e", "f+g+h+i"] },
    ]);
    expect(result.actions).toEqual([
      { type: "keypress", keys: ["Control", "Enter"] },
      { type: "keypress", keys: ["Control", "Shift", "t"] },
      { type: "keypress", keys: ["+"] },
      { type: "keypress", keys: ["Control", "+"] },
    ]);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("action 5");
    expect(result.errors[1]).toContain("action 6");
  });

  it("rejects a chord whose last key still ends in a plus", () => {
    const result = normalizeComputerActions([
      { type: "keypress", keys: ["a+b+"] },
      { type: "keypress", keys: ["Ctrl+"] },
      { type: "keypress", keys: ["Control", "Shift+"] },
    ]);
    expect(result.actions).toEqual([]);
    expect(result.errors).toHaveLength(3);
    expect(result.errors[0]).toContain("action 1");
    expect(result.errors[0]).toContain("malformed key combination");
  });

  it("keeps a literal space key, alone and in a chord", () => {
    const result = normalizeComputerActions([
      { type: "keypress", keys: [" "] },
      { type: "keypress", keys: ["Control", " "] },
      { type: "keypress", keys: ["Ctrl+ "] },
      { type: "keypress", keys: ["SPACE"] },
    ]);
    expect(result.errors).toEqual([]);
    expect(result.actions).toEqual([
      { type: "keypress", keys: [" "] },
      { type: "keypress", keys: ["Control", " "] },
      { type: "keypress", keys: ["Control", " "] },
      { type: "keypress", keys: [" "] },
    ]);
  });
});

describe("errand browser computer actions", () => {
  let server: http.Server;
  let otherServer: http.Server;
  let baseUrl: string;
  let otherUrl: string;
  let slowRequest: ((response: http.ServerResponse) => void) | undefined;
  const openBrowsers: ErrandBrowser[] = [];
  const profileDirs: string[] = [];

  beforeAll(async () => {
    otherServer = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(INNER_PAGE);
    });
    await new Promise<void>((resolve) => otherServer.listen(0, "127.0.0.1", resolve));
    otherUrl = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}/`;
    server = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      const route = req.url ?? "/";
      if (route === "/slow" && slowRequest) {
        slowRequest(res);
        return;
      }
      if (route.startsWith("/innerclosed")) res.end(INNER_CLOSED_PAGE);
      else if (route.startsWith("/framec")) res.end(FRAME_CLOSED_PAGE);
      else if (route.startsWith("/closed")) res.end(CLOSED_PAGE);
      else if (route.startsWith("/shadow")) res.end(SHADOW_PAGE);
      else if (route.startsWith("/decoy")) res.end(DECOY_PAGE);
      else if (route.startsWith("/components")) res.end(COMPONENTS_PAGE);
      else if (route.startsWith("/forms")) res.end(FORMS_PAGE);
      else if (route.startsWith("/inner")) res.end(INNER_PAGE);
      else if (route.startsWith("/frame")) res.end(FRAME_PAGE);
      else if (route.startsWith("/xorigin")) res.end(crossOriginPage(otherUrl));
      else res.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => otherServer.close(() => resolve()));
  });

  afterEach(async () => {
    await finishBrowserCleanup(
      openBrowsers.splice(0).map((browser) => browser.close()),
      profileDirs.splice(0),
    );
  });

  async function launch(route = ""): Promise<ErrandBrowser> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "errand-actions-"));
    profileDirs.push(dir);
    const started = performance.now();
    const browser = await launchErrandBrowser({
      profileDir: dir,
      headless: HEADLESS,
      networkAllowlist: ["127.0.0.1"],
    });
    openBrowsers.push(browser);
    const ready = performance.now();
    try {
      const response = await browser.page().goto(baseUrl + route);
      expect(response?.status()).toBe(200);
    } catch (cause) {
      const state = {
        proxyListening: hasGatewayErrandEgress(browser),
        fixtureListening: server.listening,
        closed: browser.isClosed(),
        launchMs: Math.round(ready - started),
        navigationMs: Math.round(performance.now() - ready),
      };
      throw new Error(`Computer action fixture navigation failed ${JSON.stringify(state)}: ${String(cause)}`, {
        cause,
      });
    }
    return browser;
  }

  it("distinguishes a scrolled product link from its adjacent cart button", async () => {
    const browser = await launch();
    const page = browser.page();
    await page.setContent(`<body style="margin:0;width:5000px;height:5000px">
      <div style="position:absolute;left:2020px;top:2100px;display:flex;width:400px">
        <a href="#product" style="display:inline-block;width:200px;height:40px">Retail Booster Box</a>
        <button style="width:150px;height:40px">Add to cart</button>
      </div></body>`);
    await page.evaluate(() => window.scrollTo(2000, 2000));
    expect(await browser.describeTarget(40, 118)).toMatchObject({
      role: "link",
      text: "Retail Booster Box",
      isOpaque: false,
    });
    expect(await browser.describeTarget(260, 118)).toMatchObject({
      role: "button",
      text: "Add to cart",
      isOpaque: false,
    });
    await browser.runActions([{ type: "click", x: 40, y: 118, button: "left" }], async () => "proceed");
    await page.waitForURL("**/#product", { timeout: 5000 });
  }, 60_000);

  it("describeTarget reads what CSS draws as part of its element", async () => {
    const browser = await launch();
    await browser.page().setContent(`<style>
      .card a::after { content: ""; position: absolute; inset: 0 }
      i::before { content: "+"; display: block; width: 30px; height: 30px }
    </style><body style="margin:0">
      <div class="card" style="position:relative;width:300px;height:200px"><a href="#lamp">Example Lamp</a></div>
      <button style="width:200px;height:40px;padding:0;text-align:left"><i style="display:inline-block"></i> Add to cart</button>
    </body>`);
    expect(await browser.describeTarget(250, 150)).toMatchObject({
      role: "link",
      text: "Example Lamp",
      isOpaque: false,
    });
    expect(await browser.describeTarget(15, 220)).toMatchObject({
      role: "button",
      text: "Add to cart",
      isOpaque: false,
    });
  }, 60_000);

  it("describeTarget finds the button and its label across a component's shadow root", async () => {
    const browser = await launch("components");
    const button = (text: string) => ({ role: "button", text, isOpaque: false });
    // An icon component inside a button.
    expect(await browser.describeTarget(35, 40)).toMatchObject(button("Send"));
    expect(await browser.describeTarget(35, 100)).toMatchObject(button("Send"));
    // A component's own button, beside the label the page gives it, and on an icon the page puts into it.
    expect(await browser.describeTarget(200, 160)).toMatchObject(button("Place order"));
    expect(await browser.describeTarget(35, 220)).toMatchObject(button("Send"));
    expect(await browser.describeTarget(200, 480)).toMatchObject(button("Place order"));
    // The page names the component, not the button in it.
    expect(await browser.describeTarget(200, 280)).toMatchObject(button("Send"));
    expect(await browser.describeTarget(200, 540)).toMatchObject({ role: "menuitem", text: "Send" });
    await browser.page().evaluate(() => {
      document.getElementById("order")!.shadowRoot!.querySelector("button")!.focus();
    });
    expect(await browser.describeFocused()).toMatchObject(button("Place order"));
  }, 60_000);

  it("describeTarget keeps the words of a component inside a link or a focusable page area", async () => {
    const browser = await launch("components");
    expect(await browser.describeTarget(35, 335)).toMatchObject({ role: "link", text: "Buy now Example Lamp" });
    expect(await browser.describeTarget(35, 415)).toMatchObject({ role: "generic", text: "Post" });
  }, 60_000);

  it("maps keys", async () => {
    const browser = await launch();
    const { actions } = normalizeComputerActions([
      { type: "click", x: 30, y: 260, button: "left" },
      { type: "keypress", keys: ["CTRL", "a"] },
    ]);
    await browser.runActions(actions, async () => "proceed");
    const keys = await browser.page().evaluate(() => (window as unknown as { __keys: string[] }).__keys);
    expect(keys).toEqual(["Control", "a"]);
  }, 60_000);

  it("describeTarget finds a password field", async () => {
    const browser = await launch();
    const info = await browser.describeTarget(30, 30);
    expect(info?.isPasswordLike).toBe(true);
    expect(info?.isOneTimeCode).toBe(false);
    expect(info?.tagName).toBe("input");
  }, 60_000);

  it("describeTarget finds a one-time-code field", async () => {
    const browser = await launch();
    const info = await browser.describeTarget(30, 80);
    expect(info?.isOneTimeCode).toBe(true);
    expect(info?.isPasswordLike).toBe(false);
  }, 60_000);

  it("describeTarget finds the submit button text", async () => {
    const browser = await launch();
    const info = await browser.describeTarget(320, 140);
    expect(info?.tagName).toBe("button");
    expect(info?.text).toBe("Place your order");
    const field = await browser.describeTarget(30, 130);
    expect(field?.formSubmitText).toBe("Place your order");
  }, 60_000);

  it("describeTarget reports a form's method, whether it looks like a search, and its submit controls", async () => {
    const browser = await launch("forms");
    const send = await browser.describeTarget(320, 40);
    expect(send).toMatchObject({
      text: "Submit",
      isSubmitControl: true,
      formMethod: "post",
      formLooksLikeSearch: false,
    });
    const field = await browser.describeTarget(30, 35);
    expect(field).toMatchObject({ formMethod: "post", formLooksLikeSearch: false });
    expect(field?.isSubmitControl).toBeUndefined();
    const go = await browser.describeTarget(320, 140);
    expect(go).toMatchObject({ text: "Go", isSubmitControl: true, formMethod: "get", formLooksLikeSearch: true });
    const link = await browser.describeTarget(30, 235);
    expect(link?.formMethod).toBeUndefined();
    expect(link?.isSubmitControl).toBeUndefined();
    // Enter in a search field submits through the default button, whose formmethod is post.
    const postingSearch = await browser.describeTarget(30, 335);
    expect(postingSearch).toMatchObject({ formMethod: "post", formLooksLikeSearch: true });
    // A button with an invalid type still submits its form.
    const mistyped = await browser.describeTarget(30, 440);
    expect(mistyped).toMatchObject({ text: "Continue", isSubmitControl: true, formMethod: "post" });
    // An image button is left out of form.elements but is still the default button Enter submits through.
    const imageSubmit = await browser.describeTarget(30, 535);
    expect(imageSubmit).toMatchObject({ formMethod: "post", formLooksLikeSearch: true });
  }, 60_000);

  it("describeTarget sees through pointer-events:none layers to the element a click would reach", async () => {
    const browser = await launch("decoy");
    const info = await browser.describeTarget(100, 40);
    expect(info?.text).toBe("Place your order");
  }, 60_000);

  it("describeTargetBeneathOverlay reads the real target while the approval card covers the page", async () => {
    const browser = await launch();
    await browser.overlay.render({
      mode: "driving",
      bannerText: "GoatCitadel is using this browser",
      cursor: { x: 640, y: 400 },
    });
    const before = await browser.describeTarget(320, 140);
    expect(before?.text).toBe("Place your order");
    await browser.overlay.render({
      mode: "approval",
      bannerText: "Waiting for your OK",
      cursor: { x: 320, y: 140 },
      requestId: "r1",
      title: 'Click "Place your order"',
      body: "Place the order",
      targetRect: before!.rect,
    });
    // The card's blocker covers the viewport, so a plain read hits GoatCitadel's own overlay, not the page.
    const covered = await browser.describeTarget(320, 140);
    expect(covered?.text).not.toBe("Place your order");
    const beneath = await browser.describeTargetBeneathOverlay(320, 140);
    expect(beneath).toMatchObject({ tagName: "button", role: before!.role, text: "Place your order" });
    expect(beneath!.rect).toEqual(before!.rect);
    // The card is back once the read is done.
    expect((await browser.overlay.snapshot()).mode).toBe("approval");
    expect((await browser.overlay.snapshot()).displayed).toBe(true);
  }, 60_000);

  it("describeTarget is not fooled by page script overriding elementFromPoint", async () => {
    const browser = await launch();
    await browser.page().evaluate(() => {
      document.elementFromPoint = () => document.getElementById("plain");
    });
    const info = await browser.describeTarget(30, 30);
    expect(info?.isPasswordLike).toBe(true);
  }, 60_000);

  it("describeFocused describes the focused element", async () => {
    const browser = await launch();
    await browser.page().focus("#pw");
    const info = await browser.describeFocused();
    expect(info?.isPasswordLike).toBe(true);
  }, 60_000);

  it("describeFocused and describeTarget mark contenteditable message boxes, and plain inputs are not", async () => {
    const browser = await launch();
    await browser.page().focus("#msg");
    const focused = await browser.describeFocused();
    expect(focused?.isContentEditable).toBe(true);
    const target = await browser.describeTarget(40, 310);
    expect(target?.isContentEditable).toBe(true);
    await browser.page().focus("#keys");
    expect((await browser.describeFocused())?.isContentEditable).toBeUndefined();
  }, 60_000);

  it("describeTarget and describeFocused see a password field inside an open shadow root", async () => {
    const browser = await launch("shadow");
    const byPoint = await browser.describeTarget(30, 310);
    expect(byPoint?.isPasswordLike).toBe(true);
    expect(byPoint?.isOpaque).toBe(false);
    await browser.page().evaluate(() => {
      (document.getElementById("host")!.shadowRoot!.querySelector("input") as HTMLInputElement).focus();
    });
    const focused = await browser.describeFocused();
    expect(focused?.isPasswordLike).toBe(true);
    expect(focused?.rect.y).toBe(300);
  }, 60_000);

  it("describeTarget and describeFocused see a password field inside a same-origin iframe", async () => {
    const browser = await launch("frame");
    await browser.page().waitForLoadState("load");
    const byPoint = await browser.describeTarget(30, 410);
    expect(byPoint?.isPasswordLike).toBe(true);
    expect(byPoint?.isOpaque).toBe(false);
    await browser.page().frames()[1]!.focus("#ipw");
    const focused = await browser.describeFocused();
    expect(focused?.isPasswordLike).toBe(true);
    expect(focused?.rect).toMatchObject({ x: 20, y: 400 });
  }, 60_000);

  it("flags a cross-origin iframe as opaque", async () => {
    const browser = await launch("xorigin");
    await browser.page().waitForLoadState("load");
    const byPoint = await browser.describeTarget(30, 410);
    expect(byPoint?.tagName).toBe("iframe");
    expect(byPoint?.isOpaque).toBe(true);
    await browser.page().evaluate(() => document.getElementById("x")!.focus());
    const focused = await browser.describeFocused();
    expect(focused?.tagName).toBe("iframe");
    expect(focused?.isOpaque).toBe(true);
  }, 60_000);

  it("sees a password field inside a closed shadow root on a div host", async () => {
    const browser = await launch("closed");
    const byPoint = await browser.describeTarget(30, 310);
    expect(byPoint?.isPasswordLike).toBe(true);
    await browser.page().mouse.click(30, 310);
    const focused = await browser.describeFocused();
    expect(focused?.isPasswordLike).toBe(true);
  }, 60_000);

  it("sees a password field inside a closed root of a custom element with slotted children", async () => {
    const browser = await launch("closed");
    const byPoint = await browser.describeTarget(30, 370);
    expect(byPoint?.isPasswordLike).toBe(true);
    await browser.page().mouse.click(30, 370);
    const focused = await browser.describeFocused();
    expect(focused?.isPasswordLike).toBe(true);
  }, 60_000);

  it("sees a password field in a closed shadow root inside a same-origin iframe", async () => {
    const browser = await launch("framec");
    await browser.page().waitForLoadState("load");
    const byPoint = await browser.describeTarget(30, 410);
    expect(byPoint?.isPasswordLike).toBe(true);
    expect(byPoint?.rect.y).toBe(400);
    await browser.page().mouse.click(30, 410);
    const focused = await browser.describeFocused();
    expect(focused?.isPasswordLike).toBe(true);
  }, 60_000);

  it("unwinds the automation depth when the overlay cannot be reached", async () => {
    const playwright = await loadPlaywright<typeof import("playwright")>();
    const chromium = await playwright.chromium.launch({ headless: true });
    try {
      const page = await chromium.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(baseUrl);
      let broken = false;
      const overlay = createErrandOverlay(() => {
        if (broken) throw new Error("page unavailable");
        return page;
      });
      await overlay.attach(page);
      const events: string[] = [];
      overlay.onEvent((event) => events.push(event.type));
      await overlay.render({ mode: "driving", bannerText: "Working", cursor: { x: 5, y: 5 } });
      broken = true;
      await expect(overlay.withAutomationInput(async () => undefined)).rejects.toThrow("page unavailable");
      broken = false;
      await new Promise((resolve) => setTimeout(resolve, 400));
      await page.keyboard.press("Escape");
      await expect.poll(() => events, { timeout: 5_000 }).toEqual(["stop"]);
    } finally {
      await chromium.close().catch(() => undefined);
    }
  }, 60_000);

  it("restores operator input after an automation callback throws", async () => {
    const browser = await launch();
    const events: string[] = [];
    browser.overlay.onEvent((event) => events.push(event.type));
    await browser.overlay.render({ mode: "driving", bannerText: "Working", cursor: { x: 5, y: 5 } });
    await expect(
      browser.overlay.withAutomationInput(async () => {
        throw new Error("dispatch failed");
      }),
    ).rejects.toThrow("dispatch failed");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await browser.page().keyboard.press("Escape");
    await expect.poll(() => events, { timeout: 5_000 }).toEqual(["stop"]);
  }, 60_000);

  it("accepts case-insensitive named keys", async () => {
    const browser = await launch();
    const { actions } = normalizeComputerActions([{ type: "keypress", keys: ["arrowdown"] }]);
    const result = await browser.runActions(actions, async () => "proceed");
    expect(result).toEqual({ ran: 1, halted: false });
    const keys = await browser.page().evaluate(() => (window as unknown as { __keys: string[] }).__keys);
    expect(keys).toEqual(["ArrowDown"]);
  }, 60_000);

  it("returns a dispatch error instead of throwing and stops at the bad action", async () => {
    const browser = await launch();
    const actions: ComputerAction[] = [
      { type: "move", x: 10, y: 10 },
      { type: "keypress", keys: ["NotAKey"] },
      { type: "move", x: 20, y: 20 },
    ];
    const result = await browser.runActions(actions, async () => "proceed");
    expect(result.ran).toBe(1);
    expect(result.halted).toBe(false);
    expect(result.error).toContain("action 2");
  }, 60_000);

  it("navigate opens a web address through the errand network proxy", async () => {
    const browser = await launch();
    const { actions, errors } = normalizeComputerActions([{ type: "navigate", url: otherUrl + "inner" }]);
    expect(errors).toEqual([]);
    const result = await browser.runActions(actions, async () => "proceed");
    expect(result).toEqual({ ran: 1, halted: false });
    expect(browser.currentUrl()).toBe(otherUrl + "inner");
  }, 60_000);

  it("navigate to a host outside the network allowlist fails as an action error, not a crash", async () => {
    const browser = await launch();
    const port = (server.address() as AddressInfo).port;
    // "localhost" is not on the allowlist (only 127.0.0.1 is), so the proxy refuses it.
    const { actions } = normalizeComputerActions([{ type: "navigate", url: `http://localhost:${port}/` }]);
    const result = await browser.runActions(actions, async () => "proceed");
    expect(result.ran).toBe(0);
    expect(result.error).toContain("action 1 (navigate) failed");
  }, 60_000);

  it("keeps the operator's Stop working while a navigate waits for the page to load", async () => {
    const browser = await launch();
    const events: string[] = [];
    browser.overlay.onEvent((event) => events.push(event.type));
    await browser.overlay.render({ mode: "driving", bannerText: "Working", cursor: { x: 5, y: 5 } });
    const { actions } = normalizeComputerActions([{ type: "navigate", url: baseUrl + "slow" }]);
    // Hold the actual HTTP response until Stop is observed. A sleep could land before dispatch
    // or after the page loaded and would miss a regression in operator control during navigation.
    const arrived = new Promise<http.ServerResponse>((resolve) => {
      slowRequest = resolve;
    });
    const running = browser.runActions(actions, async () => "proceed");
    try {
      const response = await Promise.race([
        arrived,
        running.then((result) => {
          throw new Error(`Navigation ended before the slow request: ${JSON.stringify(result)}`);
        }),
      ]);
      try {
        await browser.page().keyboard.press("Escape");
        await expect.poll(() => events, { timeout: 2_000 }).toContain("stop");
        expect(response.writableEnded).toBe(false);
      } finally {
        response.end(INNER_PAGE);
      }
    } finally {
      slowRequest = undefined;
      await running;
    }
    expect(await running).toEqual({ ran: 1, halted: false });
  }, 60_000);

  it("runActions halts before the second action", async () => {
    const browser = await launch();
    const actions: ComputerAction[] = [
      { type: "move", x: 10, y: 10 },
      { type: "move", x: 20, y: 20 },
    ];
    const seen: number[] = [];
    const result = await browser.runActions(actions, async (_action, index) => {
      seen.push(index);
      return index === 1 ? "halt" : "proceed";
    });
    expect(result).toEqual({ ran: 1, halted: true });
    expect(seen).toEqual([0, 1]);
  }, 60_000);
});
