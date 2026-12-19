import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { chromium } from "playwright";
import { tsImport } from "tsx/esm/api";

const { CanvasWidgetService } = await tsImport(
  "../../apps/gateway/src/services/canvas-widget-service.ts",
  import.meta.url,
);
const relay = await readFile(
  new URL("../../apps/mission-control-next/public/canvas-widget-frame.html", import.meta.url),
);
const source = await readFile(new URL("../../packages/policy-engine/src/html-render.ts", import.meta.url), "utf8");
const shellCsp = source.match(/MISSION_CONTROL_SHELL_CSP\s*=\s*"([^"]+)"/u)?.[1];
assert.ok(shellCsp);
const visits = [];
const scope = { workspaceId: "workspace", sessionId: "session" };
let stored;
const service = new CanvasWidgetService({
  enabled: async () => true,
  getTurnScope: async () => scope,
  create: async (record) => (stored = record),
  read: async () => stored,
});
const show = (html) =>
  service.show({
    ...scope,
    toolName: "canvas.show",
    toolRunId: "run",
    turnId: "turn",
    agentId: "agent",
    args: { kind: "html_sandboxed", title: "Frame proof", html, capabilities: { prompt: true } },
  });
const unlisted = '<script>document.body.dataset.unlisted = "true";</script\t\n bar>';
await assert.rejects(show(unlisted), { statusCode: 400 });
assert.equal(stored, undefined);
const { widgetId } = await show(`
<button id="suggest">Suggest a follow-up</button>
<a href="/navigation-check">Open local fixture</a>
<template id="card"><script>document.body.dataset.cardReady = "true";</script></template>
<script>
  addEventListener("securitypolicyviolation", (event) => {
    if (event.blockedURI === "inline" && event.effectiveDirective.startsWith("script-src")) {
      document.body.dataset.scriptBlocked = "true";
    }
  });
  try { parent.document.title; } catch { document.body.dataset.isolated = "true"; }
  document.body.append(document.querySelector("#card").content.cloneNode(true));
  fetch("/fetch-check").catch(() => {});
  prompt("Without a click");
  document.querySelector("#suggest").onclick = () => prompt("Compare with last month");
</script>`);
// Append a harmless marker after hashing to test the frame policy independently of input validation.
const html = (await service.document(widgetId, scope)) + unlisted;
const shell = `<!doctype html><script src="/fixture.js"></script><iframe sandbox="allow-scripts" src="/canvas-widget-frame.html"></iframe>`;
const fixture = `
  window.canvasMessages = [];
  addEventListener("load", () => document.querySelector("iframe").contentWindow.postMessage("canvas:hello", "*"));
  addEventListener("message", (event) => {
    if (event.source !== document.querySelector("iframe").contentWindow || event.data !== "canvas:offer") return;
    const port = event.ports[0];
    port.onmessage = ({ data }) => window.canvasMessages.push(data);
    port.postMessage({ document: ${JSON.stringify(html)}, allowPrompt: true });
  });
`;
const server = http.createServer((req, res) => {
  visits.push(req.url);
  if (req.url === "/canvas-widget-frame.html") {
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end(relay);
  }
  if (req.url === "/fixture.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    return res.end(fixture);
  }
  res.writeHead(200, { "Content-Type": "text/html", "Content-Security-Policy": shellCsp });
  res.end(shell);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
let browser;
try {
  browser = await chromium.launch(process.env.GOATCITADEL_CANVAS_EDGE === "1" ? { channel: "msedge" } : {});
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const widget = page.frameLocator("iframe").frameLocator("iframe");
  await widget.getByRole("button", { name: "Suggest a follow-up" }).waitFor();
  await widget.locator('body[data-script-blocked="true"]').waitFor();
  assert.equal(await widget.locator("body").getAttribute("data-card-ready"), "true", "template script allowed");
  assert.equal(await widget.locator("body").getAttribute("data-unlisted"), null, "unlisted script blocked");
  assert.equal(await widget.locator("body").getAttribute("data-isolated"), "true", "parent document unreadable");
  assert.ok(!visits.includes("/fetch-check"), "fetch blocked");
  assert.deepEqual(
    await page.evaluate(() => globalThis.canvasMessages.filter((message) => message.prompt)),
    [],
    "prompt without a click ignored",
  );
  await widget.getByRole("button", { name: "Suggest a follow-up" }).click();
  await page.waitForFunction(() =>
    globalThis.canvasMessages.some(({ prompt }) => prompt === "Compare with last month"),
  );
  await widget.getByRole("link", { name: "Open local fixture" }).click();
  assert.ok(!visits.includes("/navigation-check"), "navigation blocked");
  process.stdout.write(
    "Canvas frame proof passed: malformed script rejected, unlisted script blocked, parent isolated, fetch and navigation blocked, prompt requires a click.\n",
  );
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
