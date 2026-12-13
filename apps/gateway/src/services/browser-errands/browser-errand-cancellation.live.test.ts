import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { hasGatewayErrandEgress, launchErrandBrowser, type ErrandBrowser } from "@goatcitadel/policy-engine";
import { buildService, errandRequest } from "./browser-errand-test-fixtures.js";

// Opt in where Playwright Chromium is installed. The model and operator are scripted.
// Only in-memory documents are opened, in a new profile with the production proxy and request guards.
it.runIf(process.env.GOATCITADEL_LIVE_ERRAND_CANCELLATION === "1")(
  "isolates an approved click interrupted in a managed browser from the next errand",
  async () => {
    const profileDir = await mkdtemp(path.join(tmpdir(), "gc-interrupted-errand-"));
    const browsers: ErrandBrowser[] = [];
    const clicked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const captures: number[] = [];
    const closed: number[] = [];
    const launchBrowser = async (signal: AbortSignal) => {
      const browser = await launchErrandBrowser({
        profileDir,
        signal,
        headless: true,
        networkAllowlist: ["errand.invalid"],
      });
      const id = browsers.push(browser);
      browser
        .page()
        .context()
        .on("close", () => closed.push(id));
      const capture = browser.captureForPeople.bind(browser);
      browser.captureForPeople = async () => {
        captures.push(id);
        return capture();
      };
      if (id === 1) {
        await browser
          .page()
          .setContent(
            '<button style="position:fixed;top:300px;left:300px;width:200px;height:80px" onclick="this.textContent=\'Clicked\'">Send</button>',
          );
        const dispatch = browser.runActions.bind(browser);
        browser.runActions = async (actions, before) => {
          const result = await dispatch(actions, before);
          // Hold the completion after the real click to reproduce a late dispatch deterministically.
          if (result.ran === 1 && (await browser.page().locator("button").textContent()) === "Clicked") {
            clicked.resolve();
            await release.promise;
          }
          return result;
        };
      } else {
        await browser.page().setContent("<main>Second errand only</main>");
      }
      return browser;
    };
    const args = JSON.stringify({ actions: [{ type: "click", x: 400, y: 340, button: "left" }], about_to: "Send" });
    const callModel = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{ id: "click", type: "function", function: { name: "computer", arguments: args } }],
            },
          },
        ],
      })
      .mockResolvedValue({ choices: [{ message: { role: "assistant", content: "Done" } }] });
    const { service, gate } = buildService(vi.fn, {
      launchBrowser,
      hasGatewayEgress: hasGatewayErrandEgress,
      callModel,
      runLoop: undefined,
    });
    try {
      const first = service.run(errandRequest());
      const dispatched = await Promise.race([clicked.promise.then(() => "clicked"), first]);
      expect(dispatched).toBe("clicked");
      expect(gate.request).toHaveBeenCalledOnce();
      await service.stop(service.getStatus("tool-run-1")!.errandId, "operator");
      await expect(first).resolves.toMatchObject({
        outcome: "stopped",
        summary: expect.stringContaining("The approved action may have run."),
      });
      await expect(service.run(errandRequest({ toolRunId: "second", turnId: "turn-2" }))).resolves.toMatchObject({
        outcome: "done",
      });
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(browsers).toHaveLength(2);
      expect(closed).toEqual([1]);
      expect(captures).toEqual([1, 2]);
      expect(gate.recordAfterScreenshot).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await service.dispose();
      for (const browser of browsers) if (!browser.isClosed()) await browser.close();
      await rm(profileDir, { force: true, recursive: true, maxRetries: 5, retryDelay: 150 });
    }
    expect(closed).toEqual([1, 2]);
  },
  180_000,
);
