import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolPolicyConfig } from "@goatcitadel/contracts";
import { executeBrowserTool } from "./browser-tools.js";
import { resetFirecrawlReachabilityForTests } from "./firecrawl-reachability.js";

const config: ToolPolicyConfig = {
  tools: { approvalMode: "bypass", allow: ["*"], deny: [] },
  agents: {},
  sandbox: {
    writeJailRoots: [],
    readOnlyRoots: [],
    networkAllowlist: ["example.com"],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
};

const reached: string[] = [];
const local = http.createServer((request, response) => {
  reached.push(request.url ?? "");
  response.setHeader("content-type", "application/json");
  response.end('{"from":"this computer"}');
});

beforeEach(async () => {
  reached.length = 0;
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
});
afterEach(async () => {
  resetFirecrawlReachabilityForTests();
  vi.unstubAllGlobals();
  local.closeAllConnections();
  await new Promise((resolve) => local.close(resolve));
});

// Real Chromium: Firecrawl returns the site's own HTML, and the site is not trusted.
it.each([
  ["a refresh", (target: string) => `<meta http-equiv="refresh" content="0;url=${target}">`],
  ["a script", (target: string) => `<script>location.href = "${target}"</script>`],
  ["an image and a frame", (target: string) => `<img src="${target}"><iframe src="${target}"></iframe>`],
])(
  "reads a fetched page without letting %s call this computer",
  async (_name, escape) => {
    const html = `<html><body>${escape(`http://127.0.0.1:${(local.address() as AddressInfo).port}/api`)}<pre>page text</pre></body></html>`;
    vi.stubGlobal("fetch", async () =>
      Response.json({ data: { html, metadata: { sourceURL: "https://example.com/page", statusCode: 200 } } }),
    );

    const result = await executeBrowserTool(
      "browser.extract",
      {
        url: "https://example.com/page",
        selector: "pre",
        backend: "firecrawl",
        firecrawlBaseUrl: "http://127.0.0.1:3002",
      },
      config,
    );

    expect(result).toMatchObject({ text: "page text", extractionMode: "firecrawl-html-selector" });
    expect(reached).toEqual([]);
  },
  120_000,
);
