import assert from "node:assert/strict";

/** Navigate only through the native Settings owner while retaining document and selected scope. */
export async function selectCockpitSettingsPage(page, { label, href }) {
  const before = await page.evaluate(() => {
    document.documentElement.dataset.settingsNavigationProof = "retained";
    return { timeOrigin: performance.timeOrigin, sentinel: document.documentElement.dataset.settingsNavigationProof,
      workspace: window.localStorage.getItem("goatcitadel.ui.workspace_id.v1"), citadel: window.localStorage.getItem("goatcitadel.ui.citadel_id.v1") };
  });
  assert.ok(typeof before.workspace === "string" && before.workspace.length > 0 && typeof before.citadel === "string" && before.citadel.length > 0, "Selected Settings scope must be available");
  await requestCockpitSettingsPage(page, { label, href });
  await page.waitForURL(url => url.pathname === href && url.search === "?shell=cockpit" && url.hash === "");
  const after = await page.evaluate(() => ({ timeOrigin: performance.timeOrigin, sentinel: document.documentElement.dataset.settingsNavigationProof,
    workspace: window.localStorage.getItem("goatcitadel.ui.workspace_id.v1"), citadel: window.localStorage.getItem("goatcitadel.ui.citadel_id.v1") }));
  assert.deepEqual(after, before, "Settings page navigation replaced the document or selected scope");
}

/** Trigger navigation so callers can resolve any unsaved-changes dialog before waiting for the URL. */
export async function requestCockpitSettingsPage(page, { label, href }) {
  assert.equal(({ General: "/settings/general", Models: "/settings/models", Safety: "/settings/safety", Access: "/settings/access", Citadel: "/settings/citadel", Advanced: "/settings/advanced" })[label], href);
  const nav = page.getByRole("navigation", { name: "Settings pages", exact: true });
  assert.equal(await nav.count(), 1);
  const picker = nav.getByRole("combobox", { name: "Settings pages: choose a section", exact: true });
  const link = nav.getByRole("link", { name: label, exact: true });
  const pickerCount = await picker.count(), linkCount = await link.count();
  assert.ok(pickerCount <= 1 && linkCount <= 1, "Ambiguous Settings page controls");
  const pickerVisible = pickerCount === 1 && await picker.isVisible(), linkVisible = linkCount === 1 && await link.isVisible();
  assert.equal(Number(pickerVisible) + Number(linkVisible), 1, "Expected one visible native Settings page control");
  if (pickerVisible) {
    const option = picker.getByRole("option", { name: label, exact: true });
    assert.equal(await option.count(), 1);assert.equal(await option.getAttribute("value"), href);
    await picker.selectOption(href);
  } else { assert.equal(await link.getAttribute("href"), href);await link.click(); }
}

/**
 * One section of the open Settings page: a tab on wider screens, an option of the header's section picker on a phone.
 * The name is the visible one, including " · Experimental".
 */
export function settingsSection(page, name) {
  const tab = page.getByRole("tab", { name, exact: true });
  const picker = page.locator("[data-header-controls] select").filter({ has: page.getByRole("option", { name, exact: true }) });
  const waitFor = () => tab.or(picker).first().waitFor();
  const onPhone = async () => (await tab.count()) === 0;
  return {
    waitFor,
    click: async () => {
      await waitFor();
      if (await onPhone()) await picker.selectOption({ label: name });
      else await tab.click();
    },
    isSelected: async () =>
      (await onPhone())
        ? (await picker.locator("option:checked").textContent()) === name
        : (await tab.getAttribute("aria-selected")) === "true",
  };
}

/** Settings search: always open on wider screens, behind an icon on a phone. */
export async function openSettingsSearch(page) {
  const field = page.getByRole("searchbox", { name: "Search settings", exact: true });
  const open = page.getByRole("button", { name: "Search settings", exact: true });
  await field.or(open).first().waitFor();
  if ((await field.count()) === 0) await open.click();
  return field;
}

/** Reads the page's description: on the page on wider screens, behind its "About this page" button on a phone. */
export async function assertPageDescription(page, text) {
  const shown = page.getByText(text, { exact: true });
  const about = page.getByRole("button", { name: "About this page", exact: true });
  await shown.or(about).first().waitFor();
  if ((await about.count()) === 0) return;
  await about.click();
  await page.getByRole("dialog", { name: "About this page", exact: true }).getByText(text, { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await shown.waitFor({ state: "detached" });
}

/** Open one section of an area through the control shown at this width: a tab link, or the phone's section picker. */
export async function chooseAreaSection(page, navigationName, name) {
  const navigation = page.getByRole("navigation", { name: navigationName, exact: true });
  await navigation.waitFor({ state: "visible" });
  const picker = navigation.getByRole("combobox", { name: `${navigationName}: choose a section`, exact: true });
  if (await picker.isVisible()) await picker.selectOption({ label: name });
  else await navigation.getByRole("link", { name, exact: true }).click();
}
