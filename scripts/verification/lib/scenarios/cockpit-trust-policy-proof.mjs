import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { classifyCockpitProofWrite } from "./cockpit-proof-writes.mjs";

const trustSettingsHref = "/settings/safety?shell=cockpit#trust-policy";

export async function assertTrustProofOwnerLink(dialog, capability) {
  const destination = ({ "capabilities.catalog": ["Open Library / Suggested skills and tools", "/library/shared?shell=cockpit#trust-policy"],
    "skills.lifecycle": ["Open Capabilities / Skills", "/capabilities/skills?shell=cockpit"] })[capability.source];
  assert.ok(destination, "Unknown Trust record owner source");
  const [label, href] = destination;
  const expected = new URL(href, "http://cockpit.invalid");
  expected.hash ||= new URL(trustSettingsHref, expected.origin).hash;
  const ownerLink = dialog.getByRole("link", { name: label, exact: true });
  assert.equal(await ownerLink.count(), 1, "Expected one exact selected-record owner link");
  assert.equal(
    await ownerLink.getAttribute("href"),
    expected.pathname + expected.search + expected.hash,
    "Trust owner link left its exact native destination",
  );
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function selectTrustProofCapability(snapshot) {
  assert.equal(snapshot.readOnly, true);
  assert.equal(snapshot.mutationSemantics, "none");
  const capabilitiesById = new Map(
    [...snapshot.capabilities.inspectable, ...snapshot.capabilities.callable].map((item) => [item.capabilityId, item]),
  );
  const candidates = [...capabilitiesById.values()];
  const callableIds = new Set(snapshot.capabilities.callable.map((item) => item.capabilityId));
  const unique = candidates.filter((candidate) => {
    const label = candidate.title ?? candidate.capabilityId;
    return label && candidates.filter((other) => (other.title ?? other.capabilityId) === label).length === 1;
  });
  const item = unique.find((candidate) => callableIds.has(candidate.capabilityId)) ?? unique[0];
  assert.ok(item, "The live snapshot must provide a uniquely named capability to inspect.");
  return item;
}

export async function runCockpitTrustPolicyProof({ context, browser, stack, citadelId, viewports, deps }) {
  const {
    auditPageAccessibility,
    axeSourcePath,
    buildVerificationUiUrl,
    emptyArtifacts,
    installMissionControlNextBrowserState,
    path,
    relativeToRun,
    runScenario,
  } = deps;
  for (const { variant, viewport } of viewports) {
    await runScenario(
      context,
      {
        id: `ux-budgets.cockpit-trust-policy.${variant}`,
        lane: "ux-budgets",
        title: `Native Trust snapshot filtering and exact evidence ${variant}`,
        subsystem: "mission-control-ux",
      },
      async () => {
        const theme = variant === "mobile" ? "light" : "dark";
        const browserContext = await browser.newContext({ viewport, colorScheme: theme });
        const screenshots = [],
          writes = [];
        let page;
        try {
          await browserContext.addInitScript((value) => {
            window.localStorage.setItem("goatcitadel.ui.shell.v1", "cockpit");
            window.localStorage.setItem("goatcitadel.ui.theme.v1", value);
          }, theme);
          await installMissionControlNextBrowserState(browserContext, "default", citadelId);
          page = await browserContext.newPage();
          page.on("request", (request) => {
            const pathname = new URL(request.url()).pathname;
            if (classifyCockpitProofWrite(request.method(), pathname) === "owner")
              writes.push({ method: request.method(), path: pathname });
          });
          const isSnapshot = (response) =>
            response.request().method() === "GET" &&
            new URL(response.url()).pathname === "/api/v1/trust/policy-snapshot";
          const firstRead = page.waitForResponse(isSnapshot);
          await page.goto(buildVerificationUiUrl(stack.uiUrl, trustSettingsHref), {
            waitUntil: "domcontentloaded",
          });
          await page.waitForSelector('[data-cockpit-ready="true"]', { timeout: 30_000 });
          const firstResponse = await firstRead;
          assert.equal(firstResponse.status(), 200);
          const snapshot = await firstResponse.json();
          const capability = selectTrustProofCapability(snapshot);
          const label = capability.title ?? capability.capabilityId;
          const panel = page.getByRole("region", { name: "Trust and policy", exact: true });
          await panel.getByRole("searchbox", { name: "Search trust records", exact: true }).waitFor();
          assert.ok((await panel.innerText()).includes("Read-only view of recorded trust."));
          await panel.getByRole("combobox", { name: "Type", exact: true }).selectOption("capability");
          await panel.getByRole("searchbox", { name: "Search trust records", exact: true }).fill(label);
          // The row button is named by its visible text: the label, then "Capability · <state> · <owner>".
          await panel.getByRole("button", { name: new RegExp(`^${escapeRegExp(label)}\\s*Capability · `) }).click();
          const dialog = page.getByRole("dialog", { name: `Trust record: ${label}`, exact: true });
          // The loading dialog already has the title. Wait for the record body before checking its values.
          await dialog.getByText("Record ID", { exact: true }).waitFor();
          const detail = await dialog.innerText();
          assert.ok(
            detail.includes(`capability:${capability.capabilityId}`),
            "Trust detail substituted the selected owner ID.",
          );
          assert.ok(detail.includes(capability.source), "Trust detail omitted the owner source.");
          assert.ok(detail.includes(capability.trustLabel ?? capability.lifecycleState ?? "Unknown"));
          if (capability.reviewWarning) assert.ok(detail.includes(capability.reviewWarning));
          for (const required of capability.requires ?? []) assert.ok(detail.includes(`Requires ${required}`));
          // The owner link opens the native Library page that manages this capability (never the classic view).
          await assertTrustProofOwnerLink(dialog, capability);
          await page.addScriptTag({ path: axeSourcePath });
          const screenshotDir = path.join(context.artifactRoot, "screenshots");
          await mkdir(screenshotDir, { recursive: true });
          const audit = async (stage) => {
            const axe = await auditPageAccessibility(page);
            const blocking = axe.violations.filter((item) => ["serious", "critical"].includes(item.impact));
            assert.equal(blocking.length, 0, `Trust accessibility: ${blocking.map((item) => item.id).join(", ")}`);
            const overflow = await page.evaluate(
              () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
            );
            assert.ok(overflow <= 1, `Trust overflow ${overflow}px`);
            const screenshot = path.join(screenshotDir, `ux-budgets-cockpit-trust-policy-${variant}-${stage}.png`);
            await page.screenshot({ path: screenshot, fullPage: false });
            screenshots.push(relativeToRun(context, screenshot));
          };
          await audit("detail");
          await dialog.getByRole("button", { name: "Close dialog", exact: true }).click();
          const search = panel.getByRole("searchbox", { name: "Search trust records", exact: true });
          await search.fill("verification-no-match-b015e925-543f-4e10");
          await panel.getByText("No trust records match these filters.", { exact: true }).waitFor();
          await search.fill("");
          const refresh = page.waitForResponse(isSnapshot);
          await panel.getByRole("button", { name: "Refresh trust records", exact: true }).click();
          assert.equal((await refresh).status(), 200);
          await panel.getByRole("button", { name: "Refresh trust records", exact: true }).waitFor();
          await panel.scrollIntoViewIfNeeded();
          await audit("filtered");
          assert.deepEqual(writes, [], "Inspecting Trust evidence mutated a runtime owner.");
          return {
            status: "passed",
            metrics: {
              exactOwnerCapabilityId: capability.capabilityId,
              ownerSnapshotObserved: snapshot.generatedAt,
              readOnly: true,
              filterAndRefresh: true,
              browserMutations: 0,
              blockingAxe: 0,
              overflow: 0,
            },
            artifacts: emptyArtifacts({ screenshots }),
          };
        } catch (error) {
          if (page && !page.isClosed()) {
            try {
              const dir = path.join(context.artifactRoot, "screenshots");
              await mkdir(dir, { recursive: true });
              const screenshot = path.join(dir, `ux-budgets-cockpit-trust-policy-${variant}-failure.png`);
              await page.screenshot({ path: screenshot, fullPage: false });
              screenshots.push(relativeToRun(context, screenshot));
            } catch {
              /* Preserve the original read-only proof failure. */
            }
          }
          return {
            status: "failed",
            error: error instanceof Error ? (error.stack ?? error.message) : String(error),
            artifacts: emptyArtifacts({ screenshots }),
          };
        } finally {
          await browserContext.close();
        }
      },
    );
  }
}
