import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertIntegrationDialogBounds } from "./cockpit-integration-connections-proof.mjs";

/**
 * Shell-level observer traffic Cockpit sends from every page: the notification-presence lease and
 * the ephemeral event-bridge token. Neither writes first-run settings, so the "no owner write"
 * guards ignore them (matching the shell-controls and observer-request proofs).
 */
const FIRST_RUN_OBSERVER_PATHS = new Set(["/api/v1/auth/sse-token", "/api/v1/notifications/presence"]);
const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
export function isFirstRunOwnerWrite(method, pathname) {
  return MUTATING_METHODS.has(method) && pathname.startsWith("/api/") && !FIRST_RUN_OBSERVER_PATHS.has(pathname);
}

export function assertFirstRunPreserved({ before, after, writes, forwarded }) {
  assert.equal(before.completed, false, "First-run negative proof must begin with an incomplete real owner.");
  assert.equal(after.completed, false, "The negative fixture changed the actual setup marker.");
  assert.equal(after.completedAt, before.completedAt);
  assert.equal(after.completedBy, before.completedBy);
  assert.deepEqual(after.settings, before.settings, "The negative fixture changed actual installation settings.");
  assert.equal(after.firstTask?.status, before.firstTask?.status, "Negative setup proof created inference evidence.");
  assert.deepEqual(writes, [
    { method: "POST", path: "/api/v1/onboarding/complete", body: { completedBy: "operator" } },
  ]);
  assert.equal(forwarded, 0, "A negative completion request reached the Gateway.");
}

const ONBOARDING_STATE_PATH = "/api/v1/onboarding/state";
/** Mirrors STARTUP_READ_BATCH_PATH in packages/contracts/src/gateway-startup-reads.ts. */
const STARTUP_READ_BATCH_PATH = "/api/v1/startup-reads";

/**
 * Diagnostic only: the onboarding-state bodies one browser response carried, whether read directly or
 * inside a startup-read batch (the Cockpit batches startup reads for about 10 s after load).
 */
export function onboardingStateReadsFromResponse(url, body) {
  const parsed = new URL(url);
  if (parsed.pathname === ONBOARDING_STATE_PATH) return [{ transport: "direct", body }];
  if (parsed.pathname !== STARTUP_READ_BATCH_PATH) return [];
  let reads;
  try {
    reads = JSON.parse(parsed.searchParams.get("reads") ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(reads)) return [];
  return reads.flatMap((read, index) => {
    const item = body?.items?.[index];
    if (typeof read?.path !== "string" || new URL(read.path, parsed.origin).pathname !== ONBOARDING_STATE_PATH) return [];
    if (!item || item.status !== 200 || typeof item.bodyText !== "string") return [{ transport: "batched", unanswered: true }];
    try {
      return [{ transport: "batched", body: JSON.parse(item.bodyText) }];
    } catch {
      return [{ transport: "batched", unanswered: true }];
    }
  });
}

/**
 * Diagnostic only: JSON paths that differ between two onboarding states within the fields the
 * Cockpit's completion binding hashes (`settings` and the provider readiness item).
 */
export function onboardingBindingDifferences(left, right) {
  const project = (state) => ({
    settings: state?.settings ?? null,
    provider: state?.setupReadiness?.items?.find((item) => item.id === "provider") ?? null,
  });
  const differences = [];
  const walk = (a, b, at) => {
    if (Object.is(a, b)) return;
    const objects = a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b);
    if (!objects) {
      differences.push(at);
      return;
    }
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[key], b[key], `${at}.${key}`);
  };
  walk(project(left), project(right), "$");
  return differences;
}

/** Real incomplete owner reads; stale-read and lost-response fixtures never change the owner. */
export async function runCockpitFirstRunGuardProof({ context, stack, requestJson, runScenario }) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  const read = async () => {
    const response = await requestJson(stack.gatewayUrl, "/api/v1/onboarding/state");
    assert.ok(response.ok, "The actual onboarding owner is unavailable.");
    return response.body;
  };
  try {
    for (const { variant, viewport } of [
      { variant: "desktop", viewport: { width: 1280, height: 900 } },
      { variant: "mobile", viewport: { width: 390, height: 844 } },
    ]) {
      await runScenario(
        context,
        {
          id: `install.ui.first-run-guards.${variant}`,
          lane: "install-smoke",
          title: `Native first-run review, stale preflight and retained uncertainty ${variant}`,
          subsystem: "mission-control",
        },
        async () => {
          const before = await read();
          assert.equal(before.completed, false);
          assert.notEqual(before.firstTask?.status, "verified");
          assert.equal(before.setupReadiness?.items.find((item) => item.id === "provider")?.status, "ready");
          const browserContext = await browser.newContext({
            viewport,
            colorScheme: variant === "mobile" ? "light" : "dark",
          });
          let page,
            staleRead = false,
            staleReads = 0,
            intercepted = 0,
            navigations = 0;
          const writes = [],
            screenshots = [],
            diagnostics = [],
            onboardingReads = [];
          try {
            await browserContext.addInitScript(() => window.localStorage.setItem("goatcitadel.ui.shell.v1", "cockpit"));
            page = await browserContext.newPage();
            // Diagnostic only: keep every onboarding-state body the page received so a failure can name the
            // field that moved.
            page.on("response", (response) => {
              const pathname = new URL(response.url()).pathname;
              if (response.request().method() !== "GET" || response.status() !== 200) return;
              if (pathname !== ONBOARDING_STATE_PATH && pathname !== STARTUP_READ_BATCH_PATH) return;
              const at = new Date().toISOString();
              const injectedStaleReadsSoFar = staleReads;
              response
                .json()
                .then((body) => {
                  for (const read of onboardingStateReadsFromResponse(response.url(), body))
                    onboardingReads.push({ at, injectedStaleReadsSoFar, ...read });
                })
                .catch(() => {
                  /* Diagnostics never change the scenario outcome. */
                });
            });
            page.on("request", (request) => {
              if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++;
              const pathname = new URL(request.url()).pathname;
              if (isFirstRunOwnerWrite(request.method(), pathname))
                writes.push({ method: request.method(), path: pathname, body: request.postDataJSON() });
            });
            await page.route("**/api/v1/onboarding/state", async (route) => {
              if (!staleRead || route.request().method() !== "GET") return route.continue();
              staleRead = false;
              staleReads++;
              const actual = await route.fetch(),
                body = await actual.json();
              // An explicit contradictory response fixture, not a mutation or claimed canonical owner revision.
              await route.fulfill({
                response: actual,
                json: { ...body, settings: { ...body.settings, revision: body.settings.revision + 1 } },
              });
            });
            await page.route("**/api/v1/onboarding/complete", async (route) => {
              if (route.request().method() !== "POST") return route.continue();
              intercepted++;
              await route.abort("failed");
            });
            await page.goto(`${stack.uiUrl}/settings/first-run?shell=cockpit`, { waitUntil: "domcontentloaded" });
            const area = page.getByRole("region", { name: "First-run setup", exact: true });
            await area.getByRole("heading", { name: "Get started", exact: true }).waitFor({ timeout: 30_000 });
            const navigationBaseline = navigations;
            assert.equal(
              await area.getByRole("button", { name: "Finish setup and open Chat", exact: true }).isDisabled(),
              true,
            );
            await area.getByRole("button", { name: /Step 2.*Set up web search/u }).click();
            await area.getByRole("button", { name: "Skip web search setup", exact: true }).click();
            await area.getByRole("button", { name: "Skip tutorial", exact: true }).click();
            const approval = area.getByRole("combobox", { name: "Approval rule", exact: true });
            await approval.selectOption("approve_risky");
            await area.getByRole("button", { name: "Exit setup", exact: true }).click();
            const leave = page.getByRole("dialog", { name: "Unsaved changes", exact: true });
            await leave.waitFor();
            const directory = path.join(context.artifactRoot, "screenshots");
            await mkdir(directory, { recursive: true });
            const capture = async (name) => {
              const overflow = await page.evaluate(
                () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
              );
              assert.ok(overflow <= 1, `First-run view overflowed by ${overflow}px.`);
              const file = path.join(directory, `install-first-run-${variant}-${name}.png`);
              await page.screenshot({ path: file, fullPage: false });
              screenshots.push(`screenshots/${path.basename(file)}`);
            };
            const buttons = {};
            for (const name of ["Keep draft and close", "Discard changes", "Cancel"])
              buttons[name] = await leave.getByRole("button", { name, exact: true }).boundingBox();
            assertIntegrationDialogBounds({ viewport, dialog: await leave.boundingBox(), buttons });
            await capture("cancel-review");
            await leave.getByRole("button", { name: "Cancel", exact: true }).click();
            assert.deepEqual(writes, [], "Leaving or cancelling review wrote settings.");
            await approval.selectOption("approve_all");
            await area.getByRole("button", { name: "Keep current rule", exact: true }).click();
            // Keep current rule re-reads the owner before it confirms the review. Arm the stale fixture only
            // after that read, or it answers Keep instead of the Finish preflight and Finish stays disabled.
            await area.getByRole("status").filter({ hasText: "Current approval rule reviewed." }).waitFor();
            // Keep moves on to "Choose what's on". Skipping it changes nothing, so the proof still writes no settings.
            await area.getByRole("heading", { name: "Choose what's on", exact: true }).waitFor();
            await area.getByRole("switch", { name: "Hands-free talk", exact: true }).waitFor();
            await capture("features");
            await area.getByRole("button", { name: "Skip for now", exact: true }).click();
            assert.deepEqual(writes, [], "Skipping the features step wrote settings.");
            const finish = area.getByRole("button", { name: "Finish setup and open Chat", exact: true });
            // Finish is always rendered; arm only once it is enabled, so the click sends the preflight at once.
            await area.getByRole("button", { name: "Finish setup and open Chat", exact: true, disabled: false }).waitFor();
            staleRead = true;
            await finish.click();
            // The Finish preflight's own refusal, not Keep current rule's "Setup changed. Review …".
            await area.getByRole("status").filter({ hasText: "Setup changed. Refresh the checks" }).waitFor();
            assert.equal(staleReads, 1);
            assert.deepEqual(writes, [], "A contradictory preflight dispatched completion.");
            await finish.click();
            await area.getByRole("alert").filter({ hasText: "Setup completion is uncertain" }).waitFor();
            assert.equal(await finish.isDisabled(), true);
            assert.equal(intercepted, 1);
            await capture("unknown");
            await area.getByRole("button", { name: "Exit setup", exact: true }).click();
            await page.getByRole("link", { name: "Get started", exact: true }).click();
            await area.getByRole("alert").filter({ hasText: "Setup completion is uncertain" }).waitFor();
            assert.equal(await finish.isDisabled(), true);
            assert.equal(navigations, navigationBaseline, "First-run remount reloaded the document and lost the lock.");
            assertFirstRunPreserved({ before, after: await read(), writes, forwarded: 0 });
            return {
              status: "passed",
              metrics: {
                incompleteActualOwner: true,
                nativeDraftCancelNoWrite: true,
                featuresStepSkippedNoWrite: true,
                injectedStaleReadResponses: staleReads,
                stalePreflightNoWrite: true,
                interceptedCompletionRequests: intercepted,
                forwardedCompletionRequests: 0,
                nativeUnknownLockRetained: true,
                documentReloads: 0,
                actualSettingsPreserved: true,
                providerInferenceExercised: false,
              },
              artifacts: { screenshots, diagnostics: [], traces: [], logs: [], perf: [], playwright: [] },
            };
          } catch (error) {
            if (page && !page.isClosed()) {
              try {
                const directory = path.join(context.artifactRoot, "screenshots");
                await mkdir(directory, { recursive: true });
                const file = path.join(directory, `install-first-run-${variant}-failure.png`);
                await page.screenshot({ path: file });
                screenshots.push(`screenshots/${path.basename(file)}`);
              } catch {
                /* Preserve the original failure. */
              }
            }
            try {
              const setupChangedVisible =
                Boolean(page && !page.isClosed()) &&
                (await page
                  .getByRole("region", { name: "First-run setup", exact: true })
                  .getByRole("status")
                  .filter({ hasText: "Setup changed." })
                  .isVisible()
                  .catch(() => false));
              const gatewayNow = await read().catch((readError) => ({ error: String(readError) }));
              const answered = onboardingReads.filter((entry) => entry.body);
              const directory = path.join(context.artifactRoot, "diagnostics");
              await mkdir(directory, { recursive: true });
              const file = path.join(directory, `install-first-run-${variant}-onboarding-reads.json`);
              await writeFile(
                file,
                JSON.stringify(
                  {
                    setupChangedVisible,
                    injectedStaleReads: staleReads,
                    differencesFromFirstPageRead: answered
                      .slice(1)
                      .map((entry) => ({ at: entry.at, paths: onboardingBindingDifferences(answered[0].body, entry.body) })),
                    differencesFromScenarioStart: answered.map((entry) => ({
                      at: entry.at,
                      paths: onboardingBindingDifferences(before, entry.body),
                    })),
                    scenarioStart: before,
                    pageReads: onboardingReads,
                    gatewayAtFailure: gatewayNow,
                  },
                  null,
                  2,
                ),
              );
              diagnostics.push(`diagnostics/${path.basename(file)}`);
            } catch {
              /* Preserve the original failure. */
            }
            return {
              status: "failed",
              error: String(error?.stack ?? error),
              artifacts: { screenshots, diagnostics, traces: [], logs: [], perf: [], playwright: [] },
            };
          } finally {
            await browserContext.close();
          }
        },
      );
    }
  } finally {
    await browser.close();
  }
}
