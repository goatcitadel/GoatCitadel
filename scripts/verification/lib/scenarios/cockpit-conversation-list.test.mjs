import assert from "node:assert/strict";
import { test } from "node:test";
import {
  closeConversationList,
  conversationRowName,
  conversationRows,
  openConversationList,
  readCurrentConversation,
  selectConversation,
} from "./cockpit-conversation-list.mjs";

/** A role-path fake: desktop shows the rail; a phone shows the Conversations button, which opens the sheet. */
function fakeConversationPage(layout, { currentLabel = "Alpha 2m ago" } = {}) {
  const calls = [];
  let sheetOpen = false;
  const visible = (key) => {
    if (key === "complementary:Cockpit sidebar") return layout === "desktop";
    if (key === "dialog:Conversations") return layout === "phone" && sheetOpen;
    if (key === "button:Conversations") return layout === "phone" && !sheetOpen;
    return true;
  };
  const describe = (role, options) => `${role}:${options?.name ?? ""}`;
  function locator(path) {
    const key = path[0];
    const self = {
      or: () => locator([...path, "or"]),
      and: (other) => locator([...path, other.description.split(" > ").at(-1)]),
      description: path.join(" > "),
      filter: () => self,
      first: () => self,
      waitFor: async (options) => calls.push(["waitFor", path.join(" > "), options?.state ?? "visible"]),
      isVisible: async () => visible(key),
      getAttribute: async (name) => {
        assert.equal(name, "data-state");
        assert.equal(key, "dialog:Conversations");
        return sheetOpen ? "open" : "closed";
      },
      count: async () => 1,
      textContent: async () => currentLabel,
      getByRole: (role, options) => locator([...path, describe(role, options)]),
      locator: (selector) => locator([...path, selector]),
      click: async () => {
        const target = path.join(" > ");
        calls.push(["click", target]);
        if (target === "button:Conversations") sheetOpen = true;
        else if (key === "dialog:Conversations" && path.at(-1).startsWith("button:")) sheetOpen = false;
      },
    };
    return self;
  }
  return {
    calls,
    page: { getByRole: (role, options) => locator([describe(role, options)]), waitForTimeout: async () => {} },
  };
}

test("row names match the literal label before the metadata separator", () => {
  const name = conversationRowName("Composer [literal].title");
  assert.ok(name.test("Composer [literal].title, 2m ago"));
  assert.ok(name.test("Composer [literal].title"));
  assert.ok(!conversationRowName("Plan").test("Planning, 2m ago"));
  assert.ok(!conversationRowName("Plan").test("Plan review, 2m ago"));
  assert.ok(!name.test("Composer ltitle"));
  assert.ok(!name.test("Other Composer [literal].title"));
});

test("desktop chooses a conversation from the rail without opening a sheet", async () => {
  const { page, calls } = fakeConversationPage("desktop");
  await selectConversation(page, "Alpha");
  const clicks = calls.filter(([kind]) => kind === "click").map(([, target]) => target);
  assert.deepEqual(clicks, [
    "complementary:Cockpit sidebar > navigation:Conversations > button[data-current-row] > button:/^Alpha(?:, |$)/u",
  ]);
});

test("a phone opens the Conversations sheet and chooses the row inside it", async () => {
  const { page, calls } = fakeConversationPage("phone");
  await selectConversation(page, "Alpha");
  const clicks = calls.filter(([kind]) => kind === "click").map(([, target]) => target);
  assert.deepEqual(clicks, [
    "button:Conversations",
    "dialog:Conversations > navigation:Conversations > button[data-current-row] > button:/^Alpha(?:, |$)/u",
  ]);
});

test("counts only visible marked conversation rows", () => {
  const rows = { filter: (options) => {
    assert.deepEqual(options, { visible: true });
    return rows;
  } };
  const list = { getByRole: (role, options) => {
    assert.equal(role, "navigation");
    assert.deepEqual(options, { name: "Conversations", exact: true });
    return { locator: (selector) => {
      assert.equal(selector, "button[data-current-row]");
      return rows;
    } };
  } };
  assert.equal(conversationRows(list), rows);
});

test("reading the current row opens and then closes the phone sheet", async () => {
  const { page, calls } = fakeConversationPage("phone", { currentLabel: "  Alpha 2m ago " });
  assert.equal(await readCurrentConversation(page, { expectedTitle: "Alpha" }), "Alpha 2m ago");
  const clicks = calls.filter(([kind]) => kind === "click").map(([, target]) => target);
  assert.deepEqual(clicks, ["button:Conversations", "dialog:Conversations > button:Close sheet"]);
  // Already closed: closing again is a no-op.
  await closeConversationList(page);
  assert.equal(calls.filter(([kind]) => kind === "click").length, 2);
});

test("an open phone sheet is reused rather than toggled", async () => {
  const { page, calls } = fakeConversationPage("phone");
  await openConversationList(page);
  await openConversationList(page);
  assert.equal(calls.filter(([kind, target]) => kind === "click" && target === "button:Conversations").length, 1);
});
