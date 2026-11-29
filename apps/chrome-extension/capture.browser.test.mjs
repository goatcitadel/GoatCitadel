/* global document, window */
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { capturePage } from "./capture.js";

async function withPage(html, verify) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    const url = "https://capture.test/";
    await page.route(url, (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(url);
    await verify(page);
  } finally {
    await browser.close();
  }
}

test("excludes CSS-clipped text while preserving visible text", async () => {
  await withPage(
    `<p>Visible first</p>
    <p style="clip-path: inset(100%)">Clip path fixture</p>
    <div style="position:absolute; clip:rect(0px,0px,0px,0px)">Legacy clip fixture</div>
    <div style="height:0;overflow:hidden"><p>Collapsed fixture</p></div>
    <div style="height:48px;overflow:hidden"><p>Visible inside a clipped container</p></div>
    <p>Visible last</p>`,
    async (page) => {
      const capture = await page.evaluate(capturePage);
      assert.equal(capture.text, "Visible first\nVisible inside a clipped container\nVisible last");
    },
  );
});

test("captures a selected text node after the page scan budget", async () => {
  await withPage(
    "<div>Earlier text</div>".repeat(30_001) + "<p id='selected'>The intended passage today</p>",
    async (page) => {
      await page.locator("#selected").evaluate((element) => {
        const range = document.createRange();
        range.setStart(element.firstChild, 4);
        range.setEnd(element.firstChild, 20);
        window.getSelection().addRange(range);
      });
      const capture = await page.evaluate(capturePage);
      assert.equal(capture.text, "intended passage");
      assert.equal(capture.selected, true);
      assert.equal(capture.limited, false);
    },
  );
});
