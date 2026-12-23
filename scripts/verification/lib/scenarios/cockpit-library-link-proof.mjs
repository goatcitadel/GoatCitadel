import { proveCatalogDraftNavigation } from "./cockpit-navigation-draft-proof.mjs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";

// The kinds the Library catalog still lists. Skills and tools are listed in Capabilities, so a Library skill record
// lands there and the Library's Type filter offers only these (see library-catalog-kinds.ts).
const LIBRARY_KINDS = ["code_mode", "proposal", "candidate_skill", "mesh_tool", "mesh_mcp_server", "mesh_skill"];

export async function runCockpitLibraryLinkProof({ context, browser, stack, citadelId, viewports, deps }) {
  const { assertOk, auditPageAccessibility, axeSourcePath, buildVerificationUiUrl, emptyArtifacts,
    installMissionControlNextBrowserState, path, relativeToRun, requestJson, runScenario } = deps;
  for (const { variant, viewport } of viewports) {
    await runScenario(context, { id: `ux-budgets.cockpit-library-link.${variant}`, lane: "ux-budgets",
      title: `Cockpit Library saved links ${variant}`, subsystem: "mission-control-ux" }, async () => {
      const seeded = await requestJson(stack.gatewayUrl, "/api/v1/dev/verification/seed", {
        method: "POST", body: { workspaceName: `Library links ${variant}`, sessionTitle: "Library link owner", sessionCount: 1, longThreadTurns: 2 },
      });
      assertOk(seeded, "seed Library workspace");
      const owner = await requestJson(stack.gatewayUrl, "/api/v1/capabilities/catalog?scope=inspectable");
      assertOk(owner, "read Library owner catalog");
      const item = owner.body?.items?.filter((entry) => entry.kind === "skill" && entry.title && entry.summary).at(-1);
      if (!item || !seeded.body?.workspaceId) throw new Error("Library proof needs a named skill and scoped workspace.");
      // A Library skill record is `skill:<skillId>`, which is also the value of the Skills tab's `?item=`.
      const skillId = item.capabilityId.replace(/^skill:/u, "");
      const panelItem = `skill:${skillId}`;
      // The panel is titled with the name the Skills tab's owner list gives the skill, so read that name from the owner.
      const skills = await requestJson(stack.gatewayUrl, `/api/v1/capabilities/skills?${new URLSearchParams({ workspaceId: seeded.body.workspaceId })}`);
      assertOk(skills, "read Skills tab owner list");
      const skill = skills.body?.items?.find((entry) => entry.skillId === skillId);
      if (!skill?.name) throw new Error("Library proof needs the skill in the Skills tab's list.");
      // The Type filter offers a kind only when the catalog holds one. Use a kind the seed provides; with none, the
      // Library shows its empty state, which is asserted instead.
      const libraryKind = owner.body.items.find((entry) => LIBRARY_KINDS.includes(entry.kind))?.kind;
      const browserContext = await browser.newContext({ viewport });
      try {
        await browserContext.addInitScript((theme) => {
          window.localStorage.setItem("goatcitadel.ui.shell.v1", "cockpit");
          window.localStorage.setItem("goatcitadel.ui.theme.v1", theme);
        }, variant === "mobile" ? "light" : "dark");
        await installMissionControlNextBrowserState(browserContext, seeded.body.workspaceId, citadelId);
        const page = await browserContext.newPage();
        const href = `/library/${encodeURIComponent(item.kind)}/${encodeURIComponent(item.capabilityId)}?shell=cockpit&type=skill`;
        await page.goto(buildVerificationUiUrl(stack.uiUrl, href), { waitUntil: "domcontentloaded" });
        // The old Library address lands on the skill's panel in Capabilities; the Library's catalog filter stays behind.
        const atSkillPanel = (url) => url.pathname === "/capabilities/skills" && url.searchParams.get("item") === panelItem
          && url.searchParams.get("shell") === "cockpit" && !url.searchParams.has("type");
        await page.waitForURL(atSkillPanel, { timeout: 30_000 });
        // The inspector's body is a region named "Inspector: <skill name>", docked on a wide screen and in the phone
        // sheet. The name proves the address opened this skill, before and after a reload.
        const detail = page.getByRole("region", { name: `Inspector: ${skill.name}`, exact: true });
        await detail.getByRole("heading", { name: "Uses", exact: true }).waitFor({ timeout: 30_000 });
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForURL(atSkillPanel, { timeout: 30_000 });
        await detail.getByRole("heading", { name: "Uses", exact: true }).waitFor({ timeout: 30_000 });
        await page.addScriptTag({ path: axeSourcePath });
        const axe = await auditPageAccessibility(page);
        const blocking = axe.violations.filter((entry) => ["serious", "critical"].includes(entry.impact));
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (blocking.length || overflow > 1) throw new Error(`Library link ${variant}: accessibility ${blocking.map((entry) => entry.id).join(", ") || "clear"}; overflow ${overflow}px`);
        const screenshotDir = path.join(context.artifactRoot, "screenshots");
        await mkdir(screenshotDir, { recursive: true });
        const screenshot = path.join(screenshotDir, `ux-budgets-cockpit-library-link-${variant}.png`);
        await page.screenshot({ path: screenshot, fullPage: false });
        const pluginPanel = await provePluginPanel({ page, variant, workspaceId: seeded.body.workspaceId, screenshotDir });
        const claudeCodePanel = await proveClaudeCodePanel({ page, variant, workspaceId: seeded.body.workspaceId, screenshotDir });
        await page.goto(buildVerificationUiUrl(stack.uiUrl, "/library/shared?shell=cockpit"), { waitUntil: "domcontentloaded" });
        const typeFilter = page.getByRole("combobox", { name: /^Type(?:\s|$)/u });
        await typeFilter.waitFor({ timeout: 30_000 });
        if (libraryKind) {
          await typeFilter.selectOption(libraryKind);
          await page.waitForURL((url) => url.pathname === "/library/shared" && url.searchParams.get("type") === libraryKind);
        } else {
          await page.getByText("Nothing to review yet", { exact: true }).waitFor({ timeout: 30_000 });
        }
        await page.goto(buildVerificationUiUrl(stack.uiUrl, "/settings/safety?shell=cockpit#tool-grants"), { waitUntil: "domcontentloaded" });
        // Leaving Safety for the tools link ends on the Tools tab in Capabilities, which the draft proof waits for.
        const draftNavigation = await proveCatalogDraftNavigation({ page, readGrants: async () => {
          const response = await requestJson(stack.gatewayUrl, "/api/v1/tools/grants?limit=400");
          assertOk(response, "navigation tool-grant owner"); return response.body;
        } });
        await page.getByRole("heading", { name: "All tools", exact: true }).waitFor({ timeout: 30_000 });
        return { status: "passed", metrics: { capabilityId: item.capabilityId, libraryKind: libraryKind ?? "none", blockingAxe: 0, overflow, draftNavigation,
          pluginId: PLUGIN_ID, pluginOverflow: pluginPanel.overflow, claudeCodeCoverage: claudeCodePanel.coverage, claudeCodeOverflow: claudeCodePanel.overflow },
          artifacts: emptyArtifacts({ screenshots: [relativeToRun(context, screenshot), relativeToRun(context, pluginPanel.screenshot), relativeToRun(context, claudeCodePanel.screenshot)] }) };
      } finally { await browserContext.close(); }
    });
  }

  // A plugin's address opens its panel. On a fresh stack Browser checks ships but isn't installed, so the panel shows it
  // from the tab's list (no detail is read): what it is, where it comes from, and Install.
  async function provePluginPanel({ page, variant, workspaceId, screenshotDir }) {
    const plugins = await requestJson(stack.gatewayUrl, `/api/v1/capabilities/plugins?${new URLSearchParams({ workspaceId })}`);
    assertOk(plugins, "read Plugins tab owner list");
    const plugin = [...(plugins.body?.installed ?? []), ...(plugins.body?.builtIn ?? [])].find((entry) => entry.pluginId === PLUGIN_ID);
    if (!plugin?.name) throw new Error(`Library proof needs the built-in ${PLUGIN_ID} plugin in the Plugins tab's list.`);
    const panelItem = `plugin:${PLUGIN_ID}`;
    await page.goto(buildVerificationUiUrl(stack.uiUrl, `/capabilities/plugins?item=${encodeURIComponent(panelItem)}&shell=cockpit`), { waitUntil: "domcontentloaded" });
    const atPluginPanel = (url) => url.pathname === "/capabilities/plugins" && url.searchParams.get("item") === panelItem
      && url.searchParams.get("shell") === "cockpit";
    const panel = page.getByRole("region", { name: `Inspector: ${plugin.name}`, exact: true });
    const assertPanel = async () => {
      await page.waitForURL(atPluginPanel, { timeout: 30_000 });
      await panel.getByRole("heading", { name: "What it is", exact: true }).waitFor({ timeout: 30_000 });
      await panel.getByRole("heading", { name: "Where it comes from", exact: true }).waitFor({ timeout: 30_000 });
      if (plugin.state === "available") {
        await panel.getByRole("button", { name: `Install ${plugin.name}`, exact: true }).waitFor({ timeout: 30_000 });
      }
    };
    await assertPanel();
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertPanel();
    await page.addScriptTag({ path: axeSourcePath });
    const axe = await auditPageAccessibility(page);
    const blocking = axe.violations.filter((entry) => ["serious", "critical"].includes(entry.impact));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (blocking.length || overflow > 1) throw new Error(`Plugin link ${variant}: accessibility ${blocking.map((entry) => entry.id).join(", ") || "clear"}; overflow ${overflow}px`);
    const screenshot = path.join(screenshotDir, `ux-budgets-cockpit-plugin-link-${variant}.png`);
    await page.screenshot({ path: screenshot, fullPage: false });
    return { overflow, screenshot };
  }

  // A Claude Code plugin folder is checked (never installed): its panel leads with the format label, how many of its
  // parts GoatCitadel can use, and what it leaves out, as the Gateway wrote them.
  async function proveClaudeCodePanel({ page, variant, workspaceId, screenshotDir }) {
    const folder = await mkdtemp(path.join(os.tmpdir(), "goatcitadel-cc-proof-"));
    try {
      for (const [relativePath, text] of Object.entries(CLAUDE_CODE_FIXTURE)) {
        const target = path.join(folder, ...relativePath.split("/"));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, text, "utf8");
      }
      const checked = await requestJson(stack.gatewayUrl, "/api/v1/capabilities/plugins/inspections", {
        method: "POST", body: { workspaceId, source: { kind: "folder", path: folder } },
      });
      assertOk(checked, "check a Claude Code plugin folder");
      const coverage = checked.body?.claudeCode?.coverage;
      if (checked.body?.sourceFormat !== "claude_code" || !coverage || !checked.body.ignored?.length) {
        throw new Error("Library proof needs the fixture read as a Claude Code plugin with parts left out.");
      }
      const item = `plugin-install:${checked.body.inspectionId}`;
      await page.goto(buildVerificationUiUrl(stack.uiUrl, `/capabilities/plugins?item=${encodeURIComponent(item)}&shell=cockpit`), { waitUntil: "domcontentloaded" });
      const parts = coverage.total === 1 ? "part" : "parts";
      await page.getByText("Claude Code format · Unverified", { exact: true }).waitFor({ timeout: 30_000 });
      await page.getByText(`GoatCitadel can use ${coverage.usable} of this plugin's ${coverage.total} ${parts}.`, { exact: true }).waitFor({ timeout: 30_000 });
      await page.getByRole("heading", { name: "What it leaves out", exact: true }).waitFor({ timeout: 30_000 });
      await page.addScriptTag({ path: axeSourcePath });
      const axe = await auditPageAccessibility(page);
      const blocking = axe.violations.filter((entry) => ["serious", "critical"].includes(entry.impact));
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (blocking.length || overflow > 1) throw new Error(`Claude Code plugin ${variant}: accessibility ${blocking.map((entry) => entry.id).join(", ") || "clear"}; overflow ${overflow}px`);
      const screenshot = path.join(screenshotDir, `ux-budgets-cockpit-claude-code-plugin-${variant}.png`);
      await page.screenshot({ path: screenshot, fullPage: false });
      return { coverage, overflow, screenshot };
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
}

const PLUGIN_ID = "browser-checks";
/** A Claude Code plugin: one skill GoatCitadel takes, a command and a local server it leaves out. */
const CLAUDE_CODE_FIXTURE = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "cc-proof-notes", description: "Notes from Claude Code." }),
  "skills/cc-proof-notes/SKILL.md": [
    "---",
    "name: cc-proof-notes",
    "description: Takes short notes in meetings.",
    "allowed-tools: Read",
    "metadata:",
    "  version: 1.0.0",
    "  tools: [memory.read]",
    "---",
    "",
    "Take short notes and list the actions.",
    "",
  ].join("\n"),
  "commands/go.md": "Go.\n",
  ".mcp.json": JSON.stringify({ mcpServers: { local: { command: "node" } } }),
};
