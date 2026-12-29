import assert from "node:assert/strict";
import test from "node:test";
import { buildClassicOwnerUrl, clickClassicOwnerNavigation, inboxOwnerHref, switchToClassicView } from "./classic-owner-navigation.mjs";

for (const variant of ["desktop", "tablet", "mobile"]) {
  test(`switches to Classic through the ${variant} layout controls`, async () => {
    const clicks = [];
    const page = {
      getByRole: (role, { name, exact }) => ({ click: async () => clicks.push([role, name, exact]) }),
    };
    await switchToClassicView(page, variant);
    assert.deepEqual(clicks, [
      ["button", variant === "mobile" ? "More areas and settings" : "Appearance and layout", true],
      [variant === "mobile" ? "button" : "menuitem", "Switch to the classic view", true],
    ]);
  });
}

for (const posture of ["desktop", "mobile", "collapsed"]) {
  test(`waits for lazy classic chrome before ${posture} navigation`, async () => {
    let hydrated = false, visible = false, toggles = 0, clicked = false;
    const topbar = {
      waitFor: async () => { hydrated = true; visible = posture === "desktop"; },
      getByRole(role, { name }) {
        assert.equal(role, "button");
        const actualName = posture === "mobile" ? "Open navigation" : "Expand sidebar";
        assert.ok(name.test(actualName));
        return { click: async () => { assert.ok(hydrated); toggles++; visible = true; } };
      },
    };
    const page = { locator: selector => {
      assert.equal(selector, ".mc-next-shell .mc-next-topbar");
      return topbar;
    } };
    const target = {
      isVisible: async () => { assert.ok(hydrated, "Visibility was checked before chrome mounted."); return visible; },
      waitFor: async () => assert.ok(visible),
      click: async () => { assert.ok(visible); clicked = true; },
    };
    await clickClassicOwnerNavigation(page, target);
    assert.equal(clicked, true);
    assert.equal(toggles, posture === "desktop" ? 0 : 1);
  });
}

test("a failed classic mount cannot trigger a guessed drawer click", async () => {
  let inspected = false;
  await assert.rejects(clickClassicOwnerNavigation({ locator: () => ({ waitFor: async () => { throw new Error("classic mount failed"); } }) }, {
    isVisible: async () => { inspected = true; return false; },
  }), /classic mount failed/u);
  assert.equal(inspected, false);
});

test("expected owner hrefs match the product's temporary classic visit", () => {
  assert.equal(buildClassicOwnerUrl("/ops/approvals?approvalId=a-1&shell=classic"),
    "/ops/approvals?approvalId=a-1&shell=classic&shellScope=visit");
  assert.equal(buildClassicOwnerUrl("/library/capabilities"), "/library/capabilities?shell=classic&shellScope=visit");
});

test("Inbox rows only rewrite classic owner destinations", () => {
  assert.equal(inboxOwnerHref("/chat?sessionId=s-1&shell=classic"), "/chat?sessionId=s-1&shell=classic&shellScope=visit");
  assert.equal(inboxOwnerHref("/work/runs/run-1"), "/work/runs/run-1");
});
