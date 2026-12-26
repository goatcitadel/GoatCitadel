import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { classifyCockpitProofWrite } from "./cockpit-proof-writes.mjs";
import { settingsSection } from "./cockpit-settings-page-navigation.mjs";
import { retainOwnerReadDiagnostic } from "./cockpit-approval-mode-proof.mjs";

export function projectLocalAiAuditDiagnostic(input) {
  let gap = Boolean(input?.diagnosticGap), dropped = 0;
  const rows = Array.isArray(input?.violations) ? input.violations : [];
  if (!Array.isArray(input?.violations)) gap = true;
  const stage = ["readiness", "hardware", "memory-search"].includes(input?.stage) ? input.stage : "other";
  if (stage === "other") gap = true;
  const number = value => { if (!Number.isFinite(value) || Math.abs(value) > 100_000) { gap = true;return null; }return value; };
  const rect = value => Object.fromEntries(["x", "y", "width", "height"].map(key => { const result = number(value?.[key]);if (["width", "height"].includes(key) && result !== null && result < 0) { gap = true;return [key, null]; }return [key, result]; }));
  const violationCount = Number.isSafeInteger(input?.violationCount) && input.violationCount >= rows.length ? input.violationCount : rows.length;
  dropped += Math.max(0, violationCount - 16);
  const violations = rows.slice(0, 16).map(row => {
    const id = ["link-in-text-block", "target-size", "color-contrast"].includes(row?.id) ? row.id : "other";
    const impact = ["minor", "moderate", "serious", "critical"].includes(row?.impact) ? row.impact : "other";
    if (id === "other" || impact === "other") gap = true;
    const rawNodes = Array.isArray(row?.nodes) ? row.nodes : [];if (!Array.isArray(row?.nodes)) gap = true;
    const nodeCount = Number.isSafeInteger(row?.nodeCount) && row.nodeCount >= rawNodes.length ? row.nodeCount : rawNodes.length;
    dropped += Math.max(0, nodeCount - 8);
    return { id, impact, nodeCount: Math.min(10_000, nodeCount), nodes: rawNodes.slice(0, 8).map(node => {
      const role = ["local_ai_setup_link", "local_ai_owner_link"].includes(node?.role) ? node.role : "other";
      if (role === "other") gap = true;return { role, rect: rect(node?.rect) };
    }) };
  });
  if (dropped) gap = true;
  return { format: "local-ai-audit-diagnostic.v1", stage, violationCount: Math.min(10_000, violationCount), violations, dropped: Math.min(10_000, dropped), diagnosticGap: gap };
}
export async function retainLocalAiAuditDiagnostic(input, filePath, options) {
  try { return await retainOwnerReadDiagnostic(projectLocalAiAuditDiagnostic(input), filePath, options); }
  catch { return { retained: false, writeFailure: true }; }
}

export async function captureLocalAiAuditDiagnostic(page, audit, stage) {
  const rules = Array.isArray(audit?.violations) ? audit.violations : [];
  const selected = rules.slice(0, 16), targets = selected.flatMap(rule => (Array.isArray(rule.nodes) ? rule.nodes : []).slice(0, 8).map(node =>
    Array.isArray(node.target) && node.target.length === 1 && typeof node.target[0] === "string" && node.target[0].length <= 512 ? node.target[0] : null));
  let classified = [], diagnosticGap = !Array.isArray(audit?.violations);
  try {
    classified = await page.evaluate(targets => targets.map(target => {
      let element;
      try { element = typeof target === "string" ? document.querySelector(target) : null; } catch { element = null; }
      let role = "other";
      if (element instanceof window.HTMLAnchorElement && element.closest('[aria-label="Local AI readiness"]')) {
        const url = new URL(element.href);
        if (url.origin === location.origin && url.pathname === "/settings/models" && url.search === "?shell=cockpit" && url.hash === "#onboarding") role = "local_ai_setup_link";
        else if (url.origin === location.origin && url.pathname === "/inbox" && url.searchParams.get("shell") === "cockpit" && url.searchParams.getAll("approvalId").length === 1) role = "local_ai_owner_link";
      }
      const box = element?.getBoundingClientRect();
      return { role, rect: box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null };
    }), targets);
  } catch { diagnosticGap = true; }
  let index = 0;
  const violations = selected.map(rule => {
    const nodes = Array.isArray(rule.nodes) ? rule.nodes : [];
    if (!Array.isArray(rule.nodes)) diagnosticGap = true;
    return { id: rule.id, impact: rule.impact, nodeCount: nodes.length, nodes: nodes.slice(0, 8).map(() => classified[index++] ?? { role: "other", rect: null }) };
  });
  return { stage, diagnosticGap, violationCount: rules.length, violations };
}

/** Settings › Models › Memory must say what the Gateway's embeddings status says: the match mode and its words. */
export function assertMemorySearchStatusLine({ status, text }) {
  assert.ok(["meaning", "word_match_only"].includes(status?.matchMode), "embeddings status names a match mode");
  const expected = status.matchMode === "meaning" ? "Finds memories by meaning" : "Word match only";
  const other = status.matchMode === "meaning" ? "Word match only" : "Finds memories by meaning";
  assert.ok(text.includes(expected), `Memory search shows "${expected}"`);
  assert.ok(!text.includes(other), `Memory search does not also show "${other}"`);
  if (status.matchMode === "word_match_only" && status.reason === "off") assert.ok(text.includes("Search by meaning is turned off."));
}

/** Uses real installation-scoped owners in the disposable stack. Read only: it starts no model work. */
export async function runCockpitLocalAiProof({ context, browser, stack, citadelId, viewports, deps }) {
  const { assertOk, auditPageAccessibility, axeSourcePath, buildVerificationUiUrl, emptyArtifacts,
    installMissionControlNextBrowserState, path, relativeToRun, requestJson, runScenario } = deps;
  assert.ok(stack.runtimeRoot && /goatcitadel-/i.test(path.basename(stack.runtimeRoot)), "Local AI proof needs an isolated runtime");
  const api = async (route, init) => { const result = await requestJson(stack.gatewayUrl, route, init); assertOk(result, route); return result.body; };
  for (const { variant, viewport } of viewports) {
    await runScenario(context, { id: `ux-budgets.cockpit-local-ai.${variant}`, lane: "ux-budgets",
      title: `Cockpit Local AI readiness ${variant}`, subsystem: "mission-control-ux" }, async () => {
      let stage = "prepare isolated browser";
      let browserContext, page;
      const screenshots = [], diagnostics = [], writes = [];
      let diagnosticWriteFailure = false;
      const screenshotDir = path.join(context.artifactRoot, "screenshots");
      try {
        const suffix = randomUUID().slice(0, 8);
        const workspace = await api("/api/v1/workspaces", { method: "POST", body: { citadelId, name: `Local AI proof ${suffix}`, slug: `local-ai-proof-${suffix}` } });
        const before = await api("/api/v1/local-ai/readiness");
        const selected = before.recommendations[0];
        assert.ok(selected && before.catalog.some((model) => model.modelId === selected.modelId && model.preferredBackends.includes(selected.backend)));
        const theme = variant === "mobile" ? "light" : "dark";
        browserContext = await browser.newContext({ viewport, colorScheme: theme });
        await browserContext.addInitScript((value) => {
          window.localStorage.setItem("goatcitadel.ui.shell.v1", "cockpit"); window.localStorage.setItem("goatcitadel.ui.theme.v1", value);
        }, theme);
        await installMissionControlNextBrowserState(browserContext, workspace.workspaceId, citadelId);
        page = await browserContext.newPage();
        page.on("request", (request) => {
          const pathname = new URL(request.url()).pathname;
          if (classifyCockpitProofWrite(request.method(), pathname) !== "owner") return;
          writes.push(`${request.method()} ${pathname}`);
        });
        stage = "compare readiness and fit";
        await page.goto(buildVerificationUiUrl(stack.uiUrl, "/settings/models?shell=cockpit#local-ai"), { waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-cockpit-ready="true"]', { timeout: 30_000 });
        const panel = page.getByRole("region", { name: "Local AI readiness", exact: true });
        const choice = panel.getByRole("combobox", { name: /^Model and backend(?:\s|$)/ });
        await choice.selectOption(JSON.stringify([selected.modelId, selected.backend]));
        assert.equal(await choice.inputValue(), JSON.stringify([selected.modelId, selected.backend]));
        for (const text of [...selected.reasons, ...selected.limitations].slice(0, 12)) assert.ok((await panel.innerText()).includes(text.slice(0, 1600)));
        assert.ok((await panel.innerText()).includes(String(before.hardware.cpu.logicalCores)));
        await capture("readiness");
        await panel.getByRole("button", { name: "Hardware details", exact: true }).click();
        const hardware = page.getByRole("dialog", { name: "Local hardware", exact: true });
        await hardware.waitFor();
        await hardware.getByText("Hardware measurements", { exact: true }).click();
        assert.ok((await hardware.innerText()).includes(before.hardware.os.platform));
        await capture("hardware"); await hardware.getByRole("button", { name: "Close sheet", exact: true }).click();
        stage = "offer no request that would start nothing";
        assert.equal(await panel.getByRole("button", { name: /approval/i }).count(), 0);
        stage = "memory search shows the match mode with no write";
        const embeddings = await api("/api/v1/memory/embeddings/status");
        await settingsSection(page, "Memory").click();
        const memory = page.getByRole("region", { name: "Memory search", exact: true });
        await memory.getByText(embeddings.matchMode === "meaning" ? "Finds memories by meaning" : "Word match only", { exact: true }).waitFor();
        assertMemorySearchStatusLine({ status: embeddings, text: await memory.innerText() });
        assert.equal(await memory.getByRole("button", { name: "Review change", exact: true }).isDisabled(), true);
        assert.deepEqual(writes, []);
        await capture("memory-search");
        return { status: "passed", metrics: { modelId: selected.modelId, backend: selected.backend, ownerWrites: 0,
          memorySearchMatchMode: "checked", blockingAxe: 0,
          diagnosticWriteFailure, limitation: "Actual host scan in an isolated runtime. No model download, server start, provider configuration or inference." }, artifacts: emptyArtifacts({ screenshots, diagnostics }) };
      } catch (error) {
        if (page && !page.isClosed()) { try { await mkdir(screenshotDir, { recursive: true }); const screenshot = path.join(screenshotDir, `ux-budgets-cockpit-local-ai-${variant}-failure.png`);
          await page.screenshot({ path: screenshot, fullPage: false }); screenshots.push(relativeToRun(context, screenshot)); } catch { /* Preserve the original failure. */ } }
        return { status: "failed", error: `${stage}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
          metrics: { failedStage: stage, ownerWrites: writes.length, diagnosticWriteFailure }, artifacts: emptyArtifacts({ screenshots, diagnostics }) };
      } finally { await browserContext?.close(); }
      async function capture(name) {
        await mkdir(screenshotDir, { recursive: true }); await page.addScriptTag({ path: axeSourcePath });
        const audit = await auditPageAccessibility(page); const blocking = audit.violations.filter((item) => ["serious", "critical"].includes(item.impact));
        const diagnosticPath = path.join(context.artifactRoot, "diagnostics", `cockpit-local-ai-${variant}-${name}.json`);
        let snapshot;
        try { snapshot = await captureLocalAiAuditDiagnostic(page, audit, name); }
        catch { snapshot = { stage: name, diagnosticGap: true }; }
        const retained = await retainLocalAiAuditDiagnostic(snapshot, diagnosticPath);
        diagnosticWriteFailure ||= retained.writeFailure;
        if (retained.retained) diagnostics.push(relativeToRun(context, diagnosticPath));
        assert.deepEqual(blocking.map((item) => item.id), []);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1);
        const screenshot = path.join(screenshotDir, `ux-budgets-cockpit-local-ai-${variant}-${name}.png`);
        await page.screenshot({ path: screenshot, fullPage: false }); screenshots.push(relativeToRun(context, screenshot));
      }
    });
  }
}
