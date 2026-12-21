import { CHAT_VIEWPORTS, measureLayout } from "./ux-budget-measurements.mjs";
import { evaluateHorizontalOverflow } from "../ux-budgets.mjs";
import { mkdir } from "node:fs/promises";
import { captureAccessibilityEvidence } from "./ux-budget-accessibility-evidence.mjs";

export async function runUxBudgetInboxChanges(environment) {
  const { context, browser, stack, fixture, deps } = environment;
  const {
    assertOk,
    auditPageAccessibility,
    axeSourcePath,
    buildVerificationUiUrl,
    emptyArtifacts,
    installMissionControlNextBrowserState,
    path,
    relativeToRun,
    requestJson,
    runScenario,
    writeJson,
  } = deps;
  for (const { variant, viewport } of CHAT_VIEWPORTS) {
    await runScenario(
      context,
      {
        id: `ux-budgets.cockpit-inbox-change-plan.${variant}`,
        lane: "ux-budgets",
        title: `Cockpit Inbox change plan ${variant}`,
        subsystem: "mission-control-ux",
      },
      async () => {
        const mode = variant === "desktop" ? "saver" : "power";
        const created = await requestJson(stack.gatewayUrl, "/api/v1/change-plans", {
          method: "POST",
          body: {
            workspaceId: fixture.workspaceId,
            surface: "settings",
            request: { kind: "runtime_configuration", change: { operation: "budget_mode", mode } },
          },
        });
        assertOk(created, `seed ${variant} Inbox change plan`);
        const seeded = created.body;
        if (
          !seeded?.planId ||
          seeded.status !== "awaiting_confirmation" ||
          seeded.requiredAction?.kind !== "confirmation"
        ) {
          throw new Error("Seeded Inbox change plan is not awaiting its canonical confirmation.");
        }
        const ownerUrl = `/api/v1/change-plans/${encodeURIComponent(seeded.planId)}?workspaceId=${encodeURIComponent(fixture.workspaceId)}`;
        const inboxUrl = `/api/v1/inbox?workspaceId=${encodeURIComponent(fixture.workspaceId)}`;
        const projected = await requestJson(stack.gatewayUrl, inboxUrl);
        assertOk(projected, `read ${variant} Inbox change plan`);
        const item = projected.body?.items?.find((entry) => entry.id === `change_plan:${seeded.planId}`);
        if (
          !item ||
          item.source?.workspaceId !== fixture.workspaceId ||
          item.source?.planRevision !== seeded.revision ||
          item.source?.planStatus !== seeded.status ||
          item.riskLevel !== seeded.risk
        ) {
          throw new Error("Inbox change plan did not preserve its exact owner revision, status, and risk.");
        }
        const browserContext = await browser.newContext({ viewport, colorScheme: "dark" });
        try {
          await browserContext.addInitScript(() => window.localStorage.setItem("goatcitadel.ui.shell.v1", "cockpit"));
          await installMissionControlNextBrowserState(browserContext, fixture.workspaceId, fixture.citadelId);
          const page = await browserContext.newPage();
          await page.goto(buildVerificationUiUrl(stack.uiUrl, "/inbox"), { waitUntil: "domcontentloaded" });
          await page.waitForSelector('[data-cockpit-ready="true"]', { timeout: 30_000 });
          const row = page.locator("li[data-inbox-item]").filter({ hasText: item.summary });
          await row.getByRole("button", { name: "Details" }).click();
          const detail = page.getByRole("region", { name: "Current change plan" });
          await detail.getByText(seeded.impact).waitFor();
          await page.waitForFunction(() => {
            const rect = document.querySelector('[aria-label="Current change plan"]')?.getBoundingClientRect();
            return Boolean(rect && rect.width > 0 && rect.top < window.innerHeight - 100 && rect.bottom > 100);
          });
          const screenshotDir = path.join(context.artifactRoot, "screenshots");
          await mkdir(screenshotDir, { recursive: true });
          const reviewShot = path.join(screenshotDir, `ux-budgets-inbox-change-plan-review-${variant}.png`);
          const confirmShot = path.join(screenshotDir, `ux-budgets-inbox-change-plan-confirm-${variant}.png`);
          await page.waitForTimeout(250);
          await page.screenshot({ path: reviewShot, fullPage: false });
          await page.addScriptTag({ path: axeSourcePath });
          const axe = await auditPageAccessibility(page);
          const blockingAxe = axe.violations.filter(
            (violation) => violation.impact === "serious" || violation.impact === "critical",
          );
          const overflow = evaluateHorizontalOverflow(await page.evaluate(measureLayout));
          if (blockingAxe.length || !overflow.pass) {
            throw new Error(
              `Inbox change plan ${variant}: accessibility ${blockingAxe.map((violation) => violation.id).join(", ") || "clear"}; overflow ${overflow.overflow}px`,
            );
          }
          await detail.getByRole("button", { name: "Review confirmation" }).click();
          await page.getByRole("dialog", { name: "Confirm change plan" }).waitFor();
          await page.screenshot({ path: confirmShot, fullPage: false });
          const before = await requestJson(stack.gatewayUrl, ownerUrl);
          assertOk(before, `read ${variant} unconfirmed change plan`);
          if (before.body?.revision !== seeded.revision || before.body?.status !== "awaiting_confirmation") {
            throw new Error("Reviewing the Inbox confirmation changed the canonical plan.");
          }
          await page.getByRole("button", { name: "Confirm change" }).click();
          await detail.getByText("Confirmation recorded", { exact: false }).waitFor();
          const after = await requestJson(stack.gatewayUrl, ownerUrl);
          assertOk(after, `read ${variant} confirmed change plan`);
          if (after.body?.revision <= seeded.revision || after.body?.status === "awaiting_confirmation") {
            throw new Error("The canonical change plan did not advance after confirmation.");
          }
          const currentInbox = await requestJson(stack.gatewayUrl, inboxUrl);
          assertOk(currentInbox, `read ${variant} confirmed Inbox change plan`);
          if (
            ["completed", "applied"].includes(after.body?.status) &&
            currentInbox.body?.items?.some((entry) => entry.id === item.id)
          ) {
            throw new Error("A completed change plan remained in the current Inbox projection.");
          }
          return {
            status: "passed",
            metrics: { blockingAxe: 0, overflow: overflow.overflow, canonicalStatus: after.body.status },
            artifacts: emptyArtifacts({
              screenshots: [reviewShot, confirmShot].map((shot) => relativeToRun(context, shot)),
            }),
          };
        } finally {
          await browserContext.close();
        }
      },
    );
  }

  for (const { variant, viewport } of CHAT_VIEWPORTS) {
    await runScenario(
      context,
      {
        id: `ux-budgets.cockpit-inbox-document-proposal.${variant}`,
        lane: "ux-budgets",
        title: `Cockpit Inbox document proposal ${variant}`,
        subsystem: "mission-control-ux",
      },
      async () => {
        const beforeBody = `Before ${variant} review`;
        const afterBody = `After ${variant} review`;
        const note = await requestJson(stack.gatewayUrl, "/api/v1/notes", {
          method: "POST",
          body: { workspaceId: fixture.workspaceId, title: `Inbox document ${variant}`, body: beforeBody },
        });
        assertOk(note, `seed ${variant} Inbox document target`);
        if (!note.body?.noteId || !note.body?.revision)
          throw new Error("Seeded Inbox document has no owner ID or revision.");
        const created = await requestJson(stack.gatewayUrl, "/api/v1/chat/document-patch-proposals", {
          method: "POST",
          body: {
            workspaceId: fixture.workspaceId,
            targetKind: "personal_note",
            targetId: note.body.noteId,
            baseRevision: note.body.revision,
            proposedContent: afterBody,
          },
        });
        assertOk(created, `seed ${variant} Inbox document proposal`);
        const proposal = created.body?.item;
        if (!proposal?.proposalId || proposal.state !== "pending" || !proposal.derivedDiff?.includes(afterBody)) {
          throw new Error("Seeded Inbox document proposal lacks a pending owner diff.");
        }
        const inboxUrl = `/api/v1/inbox?workspaceId=${encodeURIComponent(fixture.workspaceId)}`;
        const proposalUrl = `/api/v1/chat/document-patch-proposals?workspaceId=${encodeURIComponent(fixture.workspaceId)}`;
        const projected = await requestJson(stack.gatewayUrl, inboxUrl);
        assertOk(projected, `read ${variant} Inbox document proposal`);
        const item = projected.body?.items?.find((entry) => entry.id === `document_proposal:${proposal.proposalId}`);
        if (
          !item ||
          item.source?.proposalId !== proposal.proposalId ||
          item.source?.workspaceId !== fixture.workspaceId
        ) {
          throw new Error("Inbox document proposal did not preserve its exact owner and workspace.");
        }
        const decision = variant === "desktop" ? "apply" : "reject";
        const browserContext = await browser.newContext({ viewport, colorScheme: "dark" });
        try {
          await browserContext.addInitScript(() => window.localStorage.setItem("goatcitadel.ui.shell.v1", "cockpit"));
          await installMissionControlNextBrowserState(browserContext, fixture.workspaceId, fixture.citadelId);
          const page = await browserContext.newPage();
          await page.goto(buildVerificationUiUrl(stack.uiUrl, "/inbox"), { waitUntil: "domcontentloaded" });
          await page.waitForSelector('[data-cockpit-ready="true"]', { timeout: 30_000 });
          await openInboxDocumentProposalRow(page, item, fixture.workspaceId);
          const detail = page.getByRole("region", { name: "Current document proposal" });
          await detail.getByText(afterBody, { exact: false }).waitFor();
          await page.waitForFunction(() => {
            const rect = document.querySelector('[aria-label="Current document proposal"]')?.getBoundingClientRect();
            return Boolean(rect && rect.width > 0 && rect.top < window.innerHeight - 100 && rect.bottom > 100);
          });
          const screenshotDir = path.join(context.artifactRoot, "screenshots");
          await mkdir(screenshotDir, { recursive: true });
          const reviewShot = path.join(screenshotDir, `ux-budgets-inbox-document-review-${variant}.png`);
          const confirmShot = path.join(screenshotDir, `ux-budgets-inbox-document-confirm-${variant}.png`);
          await page.waitForTimeout(250);
          await page.screenshot({ path: reviewShot, fullPage: false });
          await page.addScriptTag({ path: axeSourcePath });
          const axe = await auditPageAccessibility(page);
          const overflow = evaluateHorizontalOverflow(await page.evaluate(measureLayout));
          // Capture THIS result before deciding the unchanged blocking rules; do not rerun axe for diagnostics.
          const evidence = await captureAccessibilityEvidence({ artifactRoot: context.artifactRoot,
            scenarioId: `ux-budgets.cockpit-inbox-document-proposal.${variant}`, variant, phase: "document-review",
            workspaceId: fixture.workspaceId, proposalId: proposal.proposalId, viewport, overflow, audit: axe,
            sensitiveValues: fixture.sensitiveValues ?? [],
          }, { writeJson });
          const blockingAxe = axe.violations.filter(
            (violation) => violation.impact === "serious" || violation.impact === "critical",
          );
          if (blockingAxe.length || !overflow.pass || !evidence.complete) {
            const originalFailure = `Inbox document ${variant}: accessibility ${blockingAxe.map((violation) => violation.id).join(", ") || "clear"}; overflow ${overflow.overflow}px`;
            return { status: "failed",
              error: blockingAxe.length || !overflow.pass ? originalFailure : `Inbox document ${variant}: accessibility evidence incomplete.`,
              notes: evidence.complete ? [] : [`Accessibility evidence gap: ${evidence.gapReason}; no document decision attempted.`],
              metrics: { blockingAxe: blockingAxe.length, overflow: overflow.overflow, evidenceComplete: evidence.complete },
              artifacts: emptyArtifacts({ diagnostics: evidence.relativePath ? [evidence.relativePath] : [],
                screenshots: [relativeToRun(context, reviewShot)] }),
            };
          }
          // Existing axe/overflow failures take precedence. Their same-audit evidence is already saved.
          let linkInteraction;
          try {
            linkInteraction = await inspectDocumentLibraryLink(detail);
          } catch {
            linkInteraction = { pass: false, error: "Document Library link interaction could not be measured." };
          }
          if (!linkInteraction.pass) {
            return { status: "failed", error: `Inbox document ${variant}: Library link target or keyboard focus failed.`,
              metrics: { blockingAxe: 0, overflow: overflow.overflow, evidenceComplete: true, libraryLink: linkInteraction },
              artifacts: emptyArtifacts({ diagnostics: [evidence.relativePath], screenshots: [relativeToRun(context, reviewShot)] }),
            };
          }
          const decisionButton = detail.getByRole("button", {
            name: decision === "apply" ? "Apply change" : "Reject change",
          });
          await decisionButton.waitFor();
          await page.screenshot({ path: confirmShot, fullPage: false });
          const before = await requestJson(stack.gatewayUrl, proposalUrl);
          assertOk(before, `read ${variant} unmodified document proposal`);
          await assertSelectedDocumentProposalRow(page, item.id);
          const currentProposal = before.body?.items?.find((entry) => entry.proposalId === proposal.proposalId);
          if (currentProposal?.state !== "pending" || currentProposal.workspaceId !== fixture.workspaceId ||
            currentProposal.targetKind !== "personal_note" || currentProposal.targetId !== note.body.noteId ||
            currentProposal.proposedContent !== afterBody) {
            throw new Error("Opening the Inbox document decision changed its canonical owner state.");
          }
          await decisionButton.click();
          await detail
            .getByText(`Proposal ${decision === "apply" ? "applied" : "rejected"}.`, {
              exact: false,
            })
            .waitFor();
          const after = await requestJson(stack.gatewayUrl, proposalUrl);
          assertOk(after, `read ${variant} settled document proposal`);
          if (
            after.body?.items?.find((entry) => entry.proposalId === proposal.proposalId)?.state !==
            (decision === "apply" ? "applied" : "rejected")
          ) {
            throw new Error("The canonical document proposal did not record the Inbox decision.");
          }
          const notes = await requestJson(
            stack.gatewayUrl,
            `/api/v1/notes?workspaceId=${encodeURIComponent(fixture.workspaceId)}`,
          );
          assertOk(notes, `read ${variant} document target`);
          if (
            notes.body?.items?.find((entry) => entry.noteId === note.body.noteId)?.body !==
            (decision === "apply" ? afterBody : beforeBody)
          ) {
            throw new Error("The document target did not match the canonical Inbox decision.");
          }
          const currentInbox = await requestJson(stack.gatewayUrl, inboxUrl);
          assertOk(currentInbox, `read ${variant} settled Inbox proposal`);
          if (currentInbox.body?.items?.some((entry) => entry.id === item.id)) {
            throw new Error("A settled document proposal remained in the Inbox projection.");
          }
          return {
            status: "passed",
            metrics: {
              blockingAxe: 0,
              overflow: overflow.overflow,
              canonicalState: decision === "apply" ? "applied" : "rejected",
              evidenceComplete: true,
              libraryLink: linkInteraction,
            },
            artifacts: emptyArtifacts({
              diagnostics: [evidence.relativePath],
              screenshots: [reviewShot, confirmShot].map((shot) => relativeToRun(context, shot)),
            }),
          };
        } finally {
          await browserContext.close();
        }
      },
    );
  }
}

/** Real layout and native keyboard checks; no navigation or decision is activated. */
async function inspectDocumentLibraryLink(detail) {
  const link = detail.getByRole("link", { name: "Open notes", exact: true });
  if (await link.count() !== 1) return { pass: false, error: "Expected one note Library link." };
  const apply = detail.getByRole("button", { name: "Apply change", exact: true });
  const reject = detail.getByRole("button", { name: "Reject change", exact: true });
  const refresh = detail.getByRole("button", { name: "Refresh", exact: true });
  const focused = (element) => element === document.activeElement;
  await refresh.focus();
  const refreshFocusable = await refresh.evaluate(focused);
  await apply.focus();
  await apply.press("Shift+Tab");
  const geometry = await link.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const center = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return { width: rect.width, height: rect.height,
      inViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
      unobscured: Boolean(center && element.contains(center)),
      visible: style.visibility === "visible" && style.display !== "none",
      keyboardFocused: element === document.activeElement && element.matches(":focus-visible"),
      href: element.getAttribute("href"),
    };
  });
  await link.press("Tab");
  const applyReachable = await apply.evaluate(focused);
  await apply.press("Tab");
  const rejectReachable = await reject.evaluate(focused);
  return { ...geometry, refreshFocusable, applyReachable, rejectReachable,
    pass: geometry.width >= 24 && geometry.height >= 24 && geometry.inViewport && geometry.unobscured &&
      geometry.visible && geometry.keyboardFocused && geometry.href === "/library/notes?shell=cockpit" &&
      refreshFocusable && applyReachable && rejectReachable,
  };
}

/** The projection identity, not a repeated review title, selects the semantic Inbox row. */
export async function openInboxDocumentProposalRow(page, item, workspaceId) {
  if (!item?.source?.proposalId || item.id !== "document_proposal:" + item.source.proposalId || item.source.workspaceId !== workspaceId) {
    throw new Error("Inbox document row lacks its canonical owner and workspace.");
  }
  const escapedId = await page.evaluate((id) => window.CSS.escape(id), item.id);
  const row = page.locator(`[data-inbox-row="${escapedId}"][data-inbox-item]`);
  await row.waitFor({ state: "visible", timeout: 30_000 });
  if (await row.count() !== 1 || await row.getAttribute("data-inbox-row") !== item.id) throw new Error("Inbox document row identity is missing or duplicated.");
  const details = row.getByRole("button", { name: "Details", exact: true });
  await details.waitFor({ state: "visible", timeout: 30_000 });
  if (await details.count() !== 1) throw new Error("Inbox document row has ambiguous Details controls.");
  // Opening the inspector can move the entire list. Measure the title relative to its own row.
  const titleInset = () => row.evaluate((element) => {
    const title = element.querySelector("article h3");
    if (!title) throw new Error("Inbox document row has no title.");
    return title.getBoundingClientRect().left - element.getBoundingClientRect().left;
  });
  const initialInset = await titleInset();
  await details.click();
  await assertSelectedDocumentProposalRow(page, item.id);
  const selectedInset = await titleInset();
  if (Math.abs(selectedInset - initialInset) > 0.5) {
    throw new Error(`Selecting the Inbox row moved its title from ${initialInset}px to ${selectedInset}px.`);
  }
}

async function assertSelectedDocumentProposalRow(page, itemId) {
  await page.waitForFunction((id) => {
    const rows = [...document.querySelectorAll("[data-inbox-row]")].filter((row) => row.getAttribute("data-inbox-row") === id);
    return rows.length === 1 && rows[0].getAttribute("data-selected") === "true";
  }, itemId, { timeout: 30_000 });
}
