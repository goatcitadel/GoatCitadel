import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";

const timeout = 15_000;
const expired = "Expired · Memory truth";

export function matchesMemoryRead(response, expected, stage) {
  const url = new URL(response.url());
  const params = url.searchParams;
  if (
    response.request().method() !== "GET" ||
    url.origin !== new URL(expected.gatewayUrl).origin ||
    url.pathname !== "/api/v1/memory/items" ||
    params.get("workspaceId") !== expected.workspaceId ||
    params.get("status") !== "all"
  )
    return false;
  if (stage === "search") return params.get("query") === expected.title;
  // The editor performs an independent, unfiltered canonical lookup through the lifecycle owner.
  return stage === "editor" && !params.has("query") && params.get("limit") === "500";
}

export function assertExpiredResponse(body, expected) {
  assert.ok(Array.isArray(body?.items), "Expected the memory directory response");
  assert.ok(
    !body.items.some((item) => item.itemId === expected.foreignItemId || item.title === expected.foreignTitle),
    "Memory response contained the foreign fixture",
  );
  const matches = body.items.filter((item) => item.itemId === expected.itemId);
  assert.equal(matches.length, 1, "Expected exactly one matching memory item");
  assert.ok(
    matches[0].workspaceId === expected.workspaceId && matches[0].title === expected.title,
    "Memory response had the wrong workspace or title",
  );
  assert.equal(matches[0].lifecycleState, "expired");
}

export async function proveExpiredMemory(page, expected, state) {
  const directory = page.getByRole("region", { name: "Library Memory", exact: true });
  const dialog = page.getByRole("dialog", { name: "Memory item", exact: true });
  const open = page.getByRole("button", { name: `Open ${expected.title}`, exact: true });
  const row = directory.getByRole("listitem").filter({ has: open });
  const foreign = page.getByText(expected.foreignTitle, { exact: false });
  async function observeRead(stage, action) {
    state.stage = stage;
    const [response] = await Promise.all([
      page.waitForResponse((reply) => matchesMemoryRead(reply, expected, stage), { timeout }),
      action(),
    ]);
    state[stage] = response.status();
    assert.equal(response.status(), 200, `Memory ${stage} read failed`);
    assertExpiredResponse(await response.json(), expected);
  }

  // A workspace with no active records exposes a button in place of the filters.
  state.stage = "select all statuses";
  const showAll = directory.getByRole("button", { name: "Show all statuses", exact: true });
  const status = directory.getByRole("combobox", { name: "Memory status", exact: true });
  await showAll.or(status).first().waitFor({ timeout });
  if (await showAll.isVisible()) await showAll.click({ timeout });
  await status.selectOption("all", { timeout });
  const search = directory.getByRole("textbox", { name: "Search memory", exact: true });
  await observeRead("search", async () => {
    // Typing can start a debounced search before Enter, so arm the listener before filling.
    await search.fill(expected.title, { timeout });
    await search.press("Enter", { timeout });
  });
  await row.getByText(expired, { exact: false }).waitFor({ timeout });
  assert.equal(await foreign.count(), 0, "Memory list exposed the foreign workspace item");

  await observeRead("editor", () => open.click({ timeout }));
  state.stage = "verify selected item";
  await page.waitForURL((url) => url.searchParams.get("itemId") === expected.itemId, { timeout });
  await dialog.getByRole("heading", { name: expected.title, exact: true }).waitFor({ timeout });
  await dialog.getByText(expired, { exact: false }).waitFor({ timeout });
  assert.equal(await foreign.count(), 0, "Memory editor exposed the foreign workspace item");

  state.stage = "verify list after closing";
  await dialog.getByRole("button", { name: "Close memory item", exact: true }).click({ timeout });
  await dialog.waitFor({ state: "hidden", timeout });
  await open.waitFor({ timeout });
  await row.getByText(expired, { exact: false }).waitFor({ timeout });
  assert.equal(await foreign.count(), 0, "Refreshed memory list exposed the foreign workspace item");
  state.stage = "verified";
}

export async function captureMemoryFailure(page, state, itemId, root) {
  if (page.isClosed()) return;
  const dialog = page.getByRole("dialog", { name: "Memory item", exact: true });
  const directory = page.getByRole("region", { name: "Library Memory", exact: true });
  const dialogVisible = await dialog.isVisible();
  const target = dialogVisible ? dialog : directory;
  const selection = new URL(page.url()).searchParams.get("itemId");
  const diagnostic = {
    ...state,
    dialogVisible,
    selected: !selection ? "none" : selection === itemId ? "expected" : "other",
    focus: await page.evaluate(() => document.activeElement?.tagName),
    directoryVisible: await directory.isVisible(),
    expiredVisible: await target.getByText(expired, { exact: false }).first().isVisible(),
    alertCount: await target.getByRole("alert").count(),
  };
  await writeFile(
    path.join(root, "diagnostics", "memory-truth-ttl-failure-state.json"),
    JSON.stringify(diagnostic, null, 2),
  );
  if (await target.isVisible()) {
    await target.screenshot({
      path: path.join(root, "screenshots", "memory-truth-ttl-failure-region.png"),
      timeout: 3000,
    });
  }
}
