import type { ChatCompletionRequest, ChatCompletionResponse, ChatMessageSourceAuthority } from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  ErrandBrowserLaunchError,
  ErrandOverlayError,
  type ComputerAction,
  type ErrandBrowserSession,
} from "@goatcitadel/policy-engine";
import {
  BROWSER_ERRAND_APPROVAL_UNRECORDED_SUMMARY,
  BROWSER_ERRAND_APPROVAL_WITHDRAWAL_UNCONFIRMED_SUMMARY,
  BROWSER_ERRAND_BUSY_MESSAGE,
  BROWSER_ERRAND_DISABLED_MESSAGE,
  BROWSER_ERRAND_OWNER_ONLY_MESSAGE,
  BROWSER_ERRAND_LAUNCH_FAILED_MESSAGE,
  BROWSER_ERRAND_PROFILE_LOCKED_MESSAGE,
  BROWSER_ERRAND_REMOTE_HARDENED_MESSAGE,
  BROWSER_ERRAND_SHUTTING_DOWN_MESSAGE,
  BROWSER_ERRAND_UNVERIFIED_EGRESS_MESSAGE,
  BROWSER_ERRAND_WINDOW_CLOSED_SUMMARY,
  ERRAND_PLANNED_BEFORE_TAKEOVER_MESSAGE,
} from "./browser-errand-service.js";
import {
  buildService,
  errandRequest,
  fakeBrowser,
  fakeGate,
  missionOrigin,
  outcome,
  untilAborted,
  type FakeBrowser,
} from "./browser-errand-test-fixtures.js";

function computerReply(
  actions: ComputerAction[],
  findings?: { subject: string; fact: string }[],
): ChatCompletionResponse {
  const args = JSON.stringify({ actions, findings, about_to: "Wait for the page" });
  return {
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "computer", arguments: args } }],
        },
      },
    ],
  };
}

describe("BrowserErrandService", () => {
  it.each(["In stock", "In stock · Confirmed at checkout"])(
    "keeps the browser's qualifier check when saving stock for a verified product (%s)",
    async (message) => {
      const url = "https://shop.example/products/box";
      const subject = "Night City Retail Booster Box";
      const callModel = vi
        .fn()
        .mockResolvedValueOnce(computerReply([{ type: "navigate", url }]))
        .mockResolvedValueOnce(
          computerReply(
            [{ type: "screenshot" }],
            [
              { subject, fact: "Retail Booster Box" },
              { subject, fact: "In stock" },
            ],
          ),
        )
        .mockResolvedValueOnce({ choices: [{ index: 0, message: { role: "assistant", content: "Done" } }] });
      const { service, browser } = buildService(vi.fn, { callModel, runLoop: undefined });
      let current = "about:blank";
      browser.currentUrl = () => current;
      browser.runActions = async () => {
        current = url;
        return { ran: 1, halted: false };
      };
      browser.checkPublicPassage = async (fact, matches) =>
        matches(
          fact === "In stock"
            ? { text: "In stock", heading: subject, context: message, shownPrices: [] }
            : { text: subject, heading: subject, context: subject, shownPrices: [] },
        );
      try {
        const result = await service.run(errandRequest({ args: { goal: "compare stock", scope: "read_only" } }));
        expect(result.outcome).toBe("done");
        const saved = service.getStatus("tool-run-1")?.research?.findings;
        expect(saved).toContainEqual(expect.objectContaining({ subject, fact: "Retail Booster Box" }));
        if (message === "In stock") {
          expect(saved).toContainEqual(expect.objectContaining({ subject, stock: "available" }));
        } else {
          expect(saved).toHaveLength(1);
          expect(JSON.stringify(callModel.mock.calls[2])).toContain("complete stock message");
        }
      } finally {
        await service.dispose();
      }
    },
  );

  it.each([
    ["gpt-6.3-astra", "gpt-6.3-astra"],
    [undefined, "gpt-6.1-sol"],
  ])(
    "uses the originating turn's own Codex model for every browser call, else the default (%s)",
    async (chosen, expected) => {
      const turnCodexModel = vi.fn(async () => chosen);
      const callModel = vi
        .fn()
        .mockResolvedValueOnce(computerReply([{ type: "screenshot" }]))
        .mockResolvedValueOnce({ choices: [{ index: 0, message: { role: "assistant", content: "Done" } }] });
      const origin = missionOrigin({ turnCodexModel });
      const { service } = buildService(vi.fn, { origin, callModel, runLoop: undefined });
      try {
        await expect(service.run(errandRequest())).resolves.toMatchObject({ outcome: "done" });
        expect(turnCodexModel).toHaveBeenCalledExactlyOnceWith("session-1", "turn-1");
        expect(callModel).toHaveBeenCalledTimes(2);
        for (const [request] of callModel.mock.calls) {
          expect(request).toMatchObject({ providerId: "openai-codex", model: expected });
        }
      } finally {
        await service.dispose();
      }
    },
  );

  it("refuses a turn of another session before opening the errand browser, and stays free for the next errand", async () => {
    const turnCodexModel = vi
      .fn(async () => undefined)
      .mockRejectedValueOnce(new Error("The browser errand turn does not belong to this session."));
    const { service, launchBrowser } = buildService(vi.fn, { origin: missionOrigin({ turnCodexModel }) });
    try {
      await expect(service.run(errandRequest())).rejects.toThrow(/turn does not belong/);
      expect(launchBrowser).not.toHaveBeenCalled();
      await expect(service.run(errandRequest({ toolRunId: "tool-run-2" }))).resolves.toMatchObject({ outcome: "done" });
    } finally {
      await service.dispose();
    }
  });

  it("saves the browser's displayed item price on the verified identity without inferring the seller or shipping", async () => {
    const url = "https://shop.example/products/box";
    const subject = "Night City Retail Booster Box";
    const callModel = vi
      .fn()
      .mockResolvedValueOnce(computerReply([{ type: "navigate", url }]))
      .mockResolvedValueOnce(computerReply([{ type: "screenshot" }], [{ subject, fact: "Booster Box" }]))
      .mockResolvedValueOnce({ choices: [{ index: 0, message: { role: "assistant", content: "Done" } }] });
    const { service, browser } = buildService(vi.fn, { callModel, runLoop: undefined });
    let current = "about:blank";
    browser.currentUrl = () => current;
    browser.runActions = async () => {
      current = url;
      return { ran: 1, halted: false };
    };
    browser.checkPublicPassage = async (_, matches) =>
      matches({ text: subject, heading: subject, context: subject, displayPrice: "$99.99", shownPrices: [] });
    try {
      const result = await service.run(errandRequest({ args: { goal: "compare prices", scope: "read_only" } }));
      expect(result.outcome).toBe("done");
      const finding = service.getStatus("tool-run-1")?.research?.findings[0];
      expect(finding).toMatchObject({ subject, fact: "Booster Box", price: 99.99, currency: "$" });
      expect(finding?.shipping).toBeUndefined();
      expect(finding?.seller).toBeUndefined();
      expect(finding?.subtotal).toBeUndefined();
    } finally {
      await service.dispose();
    }
  });

  it("keeps the final status when Take over arrives before the overlay listener is removed", async () => {
    const { service, browser } = buildService(vi.fn, { runLoop: async () => outcome("done") });
    const register = browser.overlay.onEvent;
    browser.overlay.onEvent = (listener) => {
      const remove = register(listener);
      return () => {
        listener({ type: "take_over" });
        remove();
      };
    };

    await expect(service.run(errandRequest())).resolves.toMatchObject({ outcome: "done" });
    expect(service.getStatus("tool-run-1")).toMatchObject({ state: "finished", outcome: "done" });
    await service.dispose();
  });

  it("refuses an unattested browser before capturing the page or dispatching actions", async () => {
    const runLoop = vi.fn();
    const { service, browser, createGate } = buildService(vi.fn, {
      hasGatewayEgress: () => false,
      runLoop,
    });
    const capture = vi.spyOn(browser, "captureForModel");
    const actions = vi.spyOn(browser, "runActions");
    await expect(service.run(errandRequest())).rejects.toThrow(BROWSER_ERRAND_UNVERIFIED_EGRESS_MESSAGE);
    expect(runLoop).not.toHaveBeenCalled();
    expect(createGate).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(actions).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it("runs the errand with the scope its start approval showed", async () => {
    const runLoop = vi.fn(async () => outcome("done"));
    const { service } = buildService(vi.fn, { runLoop });
    await service.run(errandRequest({ args: { goal: "compare prices", scope: "read_only" } }));
    await service.run(errandRequest({ toolRunId: "second-run" }));
    expect(runLoop.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { goal: "compare prices", scope: "read_only" },
      { goal: "find a USB-C hub under $40", scope: "act_with_approval" },
    ]);
  });

  it("retires a browser after an unsafe model capture without retrying the errand", async () => {
    const first = fakeBrowser(vi.fn);
    const next = fakeBrowser(vi.fn);
    first.captureForModel = vi.fn().mockRejectedValue(new ErrandOverlayError("Cannot hide controls"));
    const launchBrowser = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const callModel = vi.fn().mockResolvedValue({ choices: [{ message: { role: "assistant", content: "Done" } }] });
    const { service } = buildService(vi.fn, { runLoop: undefined, launchBrowser, callModel });
    try {
      await expect(service.run(errandRequest())).resolves.toMatchObject({ outcome: "failed", modelRequests: 0 });
      expect(first.captureForModel).toHaveBeenCalledTimes(2);
      expect(callModel).not.toHaveBeenCalled();
      expect(launchBrowser).toHaveBeenCalledOnce();
      expect(first.close).toHaveBeenCalledOnce();
      await expect(service.run(errandRequest({ toolRunId: "next" }))).resolves.toMatchObject({ outcome: "done" });
      expect(launchBrowser).toHaveBeenCalledTimes(2);
      expect(callModel).toHaveBeenCalledOnce();
    } finally {
      await service.dispose();
    }
  });

  it("keeps a browser when a single overlay capture retry succeeds", async () => {
    const browser = fakeBrowser(vi.fn);
    const capture = vi.spyOn(browser, "captureForModel").mockRejectedValueOnce(new ErrandOverlayError("Navigating"));
    const launchBrowser = vi.fn().mockResolvedValue(browser);
    const callModel = vi.fn().mockResolvedValue({ choices: [{ message: { role: "assistant", content: "Done" } }] });
    const { service } = buildService(vi.fn, { runLoop: undefined, launchBrowser, callModel });
    try {
      await expect(service.run(errandRequest())).resolves.toMatchObject({ outcome: "done" });
      expect(capture).toHaveBeenCalledTimes(2);
      await expect(service.run(errandRequest({ toolRunId: "next" }))).resolves.toMatchObject({ outcome: "done" });
      expect(launchBrowser).toHaveBeenCalledOnce();
      expect(browser.close).not.toHaveBeenCalled();
    } finally {
      await service.dispose();
    }
  });

  it("waits for idle Chrome to close before launching a new errand browser", async () => {
    let finishClose!: () => void;
    const first = fakeBrowser(vi.fn);
    const next = fakeBrowser(vi.fn);
    first.close = vi.fn(() => new Promise<void>((resolve) => (finishClose = resolve)));
    const launchBrowser = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const { service } = buildService(vi.fn, { idleCloseMs: 10, launchBrowser, runLoop: async () => outcome("done") });
    await service.run(errandRequest());
    await vi.waitFor(() => expect(first.close).toHaveBeenCalledOnce());

    const running = service.run(errandRequest({ toolRunId: "after-idle" }));
    await vi.waitFor(() => expect(service.getStatus("after-idle")).toBeDefined());
    expect(launchBrowser).toHaveBeenCalledOnce();
    finishClose();
    await expect(running).resolves.toMatchObject({ outcome: "done" });
    expect(launchBrowser).toHaveBeenCalledTimes(2);
    await service.dispose();
  });

  it.each(["closed", "failed", "disposed", "cancelled"])(
    "isolates a stopped approved click until its browser closes (%s)",
    async (mode) => {
      const first = fakeBrowser(vi.fn);
      const second = fakeBrowser(vi.fn);
      const launchBrowser = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const callModel = vi
        .fn()
        .mockResolvedValueOnce(computerReply([{ type: "click", x: 8, y: 8, button: "left" }]))
        .mockResolvedValue({ choices: [{ message: { role: "assistant", content: "Done" } }] });
      const { service, gate } = buildService(vi.fn, { runLoop: undefined, launchBrowser, callModel });
      const sent = Promise.withResolvers<void>();
      const action = Promise.withResolvers<void>();
      const closing = Promise.withResolvers<void>();
      const capture = vi.spyOn(first, "captureForPeople");
      first.runActions = async (actions, before) => {
        const decision = await before(actions[0]!, 0);
        if (decision === "halt" || (typeof decision === "object" && !decision.canDispatch?.())) {
          return { ran: 0, halted: true };
        }
        sent.resolve();
        await action.promise;
        return { ran: 1, halted: false };
      };
      first.close = vi.fn(async () => {
        await closing.promise;
        if (mode === "failed") throw new Error("close failed");
        first.fireClosed();
      });
      try {
        const running = service.run(errandRequest());
        await sent.promise;
        expect(gate.request).toHaveBeenCalledOnce();
        await service.stop(service.getStatus("tool-run-1")!.errandId, "operator");
        const summary = expect.stringContaining(
          "The approved action may have run. Check the result before trying again.",
        );
        await expect(running).resolves.toMatchObject({ outcome: "stopped", summary });
        expect(service.getStatus("tool-run-1")).toMatchObject({ outcome: "stopped", summary });
        expect(first.close).toHaveBeenCalledOnce();
        const next = mode === "disposed" ? service.dispose() : service.run(errandRequest({ toolRunId: "second" }));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(launchBrowser).toHaveBeenCalledOnce();
        if (mode === "cancelled") {
          const rejected = expect(next).rejects.toMatchObject({ name: "AbortError" });
          await service.stop(service.getStatus("second")!.errandId, "operator");
          await rejected;
          expect(launchBrowser).toHaveBeenCalledOnce();
        }
        closing.resolve();
        if (mode === "closed") {
          await expect(next).resolves.toMatchObject({ outcome: "done" });
          expect(launchBrowser).toHaveBeenCalledTimes(2);
        } else if (mode === "failed") {
          await expect(next).rejects.toThrow(BROWSER_ERRAND_PROFILE_LOCKED_MESSAGE);
          expect(launchBrowser).toHaveBeenCalledOnce();
        } else if (mode === "disposed") {
          await expect(next).resolves.toBeUndefined();
          expect(first.isClosed()).toBe(true);
        }
        action.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(capture).toHaveBeenCalledOnce();
        expect(gate.recordAfterScreenshot).not.toHaveBeenCalled();
      } finally {
        action.resolve();
        closing.resolve();
        await service.dispose();
      }
    },
  );

  it("refuses a reused browser after its network protection stops", async () => {
    let verified = true;
    const runLoop = vi.fn(async () => outcome("done"));
    const { service, browser, launchBrowser } = buildService(vi.fn, {
      hasGatewayEgress: () => verified,
      runLoop,
    });
    await expect(service.run(errandRequest())).resolves.toMatchObject({ outcome: "done" });
    verified = false;
    await expect(service.run(errandRequest({ toolRunId: "second-run" }))).rejects.toThrow(
      BROWSER_ERRAND_UNVERIFIED_EGRESS_MESSAGE,
    );
    expect(browser.close).toHaveBeenCalledOnce();
    expect(launchBrowser).toHaveBeenCalledOnce();
    expect(runLoop).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "dispatches after action review only when egress protection remains valid (%s)",
    async (remainsValid) => {
      let verified = true;
      const dispatch = vi.fn();
      const { service, browser } = buildService(vi.fn, {
        hasGatewayEgress: () => verified,
        runLoop: async (deps) => {
          await deps.browser.runActions([{ type: "wait" }], async () => {
            verified = remainsValid;
            return "proceed";
          });
          return outcome("done");
        },
      });
      browser.runActions = async ([action], beforeAction) => {
        const decision = await beforeAction(action!, 0);
        const allowed = decision === "proceed" || (typeof decision === "object" && decision.canDispatch?.() !== false);
        if (allowed) dispatch();
        return { ran: allowed ? 1 : 0, halted: !allowed };
      };
      const running = service.run(errandRequest());
      if (remainsValid) {
        await expect(running).resolves.toMatchObject({ outcome: "done" });
      } else {
        await expect(running).rejects.toThrow(BROWSER_ERRAND_UNVERIFIED_EGRESS_MESSAGE);
      }
      expect(dispatch).toHaveBeenCalledTimes(remainsValid ? 1 : 0);
      await service.dispose();
    },
  );

  it("refuses dispatch if network protection stops after the action review returns", async () => {
    let verified = true;
    const { service, browser } = buildService(vi.fn, {
      hasGatewayEgress: () => verified,
      runLoop: async (deps) => {
        await expect(deps.browser.runActions([{ type: "wait" }], async () => "proceed")).resolves.toMatchObject({
          ran: 0,
          halted: true,
        });
        return outcome("done");
      },
    });
    browser.runActions = async ([action], beforeAction) => {
      const decision = await beforeAction(action!, 0);
      expect(typeof decision).toBe("object");
      if (typeof decision !== "object") throw new Error("Dispatch guard missing");
      expect(decision.canDispatch?.()).toBe(true);
      verified = false;
      const allowed = decision.canDispatch?.() ?? false;
      return { ran: allowed ? 1 : 0, halted: !allowed };
    };
    await service.run(errandRequest());
    await service.dispose();
  });

  it("denies Chrome handoff reads when disposal starts during the availability check", async () => {
    let resolveAvailability!: (availability: "available") => void;
    const readAvailability = vi.fn(() => new Promise<"available">((resolve) => (resolveAvailability = resolve)));
    const { service } = buildService(vi.fn, { readAvailability });
    const pending = service.canReadChromeHandoff();
    expect(readAvailability).toHaveBeenCalledOnce();
    await service.dispose();
    resolveAvailability("available");
    await expect(pending).resolves.toBe(false);
    await expect(service.canReadChromeHandoff()).resolves.toBe(false);
    expect(readAvailability).toHaveBeenCalledOnce();
  });

  it("refuses when the flag is off", async () => {
    const { service, launchBrowser } = buildService(vi.fn, { readAvailability: async () => "disabled" });
    await expect(service.run(errandRequest())).rejects.toThrow(BROWSER_ERRAND_DISABLED_MESSAGE);
    expect(launchBrowser).not.toHaveBeenCalled();
  });

  it("refuses on remote_hardened", async () => {
    const { service, launchBrowser } = buildService(vi.fn, { readAvailability: async () => "remote_hardened" });
    await expect(service.run(errandRequest())).rejects.toThrow(BROWSER_ERRAND_REMOTE_HARDENED_MESSAGE);
    expect(launchBrowser).not.toHaveBeenCalled();
  });

  describe("who may start an errand", () => {
    const OWNER = "1001";
    const telegramOrigin = (sender: string, sourceAuthority: ChatMessageSourceAuthority = "external_channel") =>
      missionOrigin({
        sessionChannel: async () => "telegram",
        binding: async () => ({
          sessionId: "session-1",
          transport: "integration",
          connectionId: "conn-1",
          target: "chat-1001",
          conversation: { kind: "direct", counterpartActorId: OWNER },
          writable: true,
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-01T00:00:00.000Z",
        }),
        turnSender: async (sessionId, turnId) =>
          sessionId === "session-1" && turnId === "turn-1" ? { actorId: sender, sourceAuthority } : undefined,
        connection: async () => ({
          key: "telegram",
          config: {
            inboundAccessMode: "pairing",
            ownerActorIds: [OWNER],
            telegramPairing: {
              approved: [
                { actorId: OWNER, approvedAt: "2026-11-01T00:00:00.000Z" },
                { actorId: "2002", approvedAt: "2026-11-01T00:00:00.000Z" },
              ],
              pending: [],
            },
          },
        }),
      });

    it("lets the owner start an errand from their Telegram direct conversation", async () => {
      let originDuringRun: unknown;
      const built = buildService(vi.fn, {
        origin: telegramOrigin(OWNER),
        runLoop: async (deps) => {
          originDuringRun = built.service.getActiveOrigin();
          // Only an errand started on the PC saves findings from pages.
          expect(deps.verifyPage).toBeUndefined();
          return outcome("done", { answer: "Found one." });
        },
      });
      built.browser.checkPublicPassage = async () => true;
      await expect(built.service.run(errandRequest())).resolves.toMatchObject({ outcome: "done" });
      expect(originDuringRun).toEqual({
        kind: "channel",
        connectionId: "conn-1",
        channelKey: "telegram",
        target: "chat-1001",
        conversation: "direct",
        actorId: OWNER,
      });
      expect(built.service.getActiveOrigin()).toBeUndefined();
      await built.service.dispose();
    });

    it("refuses a paired sender who is not the owner", async () => {
      const { service, launchBrowser } = buildService(vi.fn, { origin: telegramOrigin("2002") });
      await expect(service.run(errandRequest())).rejects.toThrow(BROWSER_ERRAND_OWNER_ONLY_MESSAGE);
      expect(BROWSER_ERRAND_OWNER_ONLY_MESSAGE).toBe("Only the owner can start a browser errand here.");
      expect(launchBrowser).not.toHaveBeenCalled();
      expect(service.getStatus("tool-run-1")).toBeUndefined();
    });

    it("runs a desk turn typed in Mission Control on a channel-bound session, with origin pc", async () => {
      let originDuringRun: unknown;
      const built = buildService(vi.fn, {
        origin: telegramOrigin("operator", "operator"),
        runLoop: async () => {
          originDuringRun = built.service.getActiveOrigin();
          return outcome("done");
        },
      });
      await expect(built.service.run(errandRequest())).resolves.toMatchObject({ outcome: "done" });
      expect(originDuringRun).toEqual({ kind: "pc" });
      await built.service.dispose();
    });

    it("refuses a channel message whose actor id is 'operator' but which came in from the channel", async () => {
      const { service, launchBrowser } = buildService(vi.fn, { origin: telegramOrigin("operator") });
      await expect(service.run(errandRequest())).rejects.toThrow(BROWSER_ERRAND_OWNER_ONLY_MESSAGE);
      expect(launchBrowser).not.toHaveBeenCalled();
    });

    it("refuses when the session cannot be read", async () => {
      const { service, launchBrowser } = buildService(vi.fn, {
        origin: missionOrigin({ sessionChannel: async () => Promise.reject(new Error("missing")) }),
      });
      await expect(service.run(errandRequest())).rejects.toThrow(BROWSER_ERRAND_OWNER_ONLY_MESSAGE);
      expect(launchBrowser).not.toHaveBeenCalled();
    });

    it("still runs a Mission Control errand, with origin pc", async () => {
      let originDuringRun: unknown;
      const built = buildService(vi.fn, {
        runLoop: async () => {
          originDuringRun = built.service.getActiveOrigin();
          return outcome("done");
        },
      });
      await expect(built.service.run(errandRequest())).resolves.toMatchObject({ outcome: "done" });
      expect(originDuringRun).toEqual({ kind: "pc" });
      await built.service.dispose();
    });
  });

  it("refuses a second concurrent errand", async () => {
    let runs = 0;
    const { service } = buildService(vi.fn, {
      runLoop: async (deps) => ((runs += 1) === 1 ? await untilAborted(deps) : outcome("done")),
    });
    const first = service.run(errandRequest());
    await expect(service.run(errandRequest({ toolRunId: "tool-run-2" }))).rejects.toThrow(BROWSER_ERRAND_BUSY_MESSAGE);
    await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.state).toBe("running"));
    const errandId = service.getStatus("tool-run-1")!.errandId;
    await expect(service.stop(errandId, "operator")).resolves.toBe(true);
    await expect(first).resolves.toMatchObject({ outcome: "stopped" });
    // The window is free again once the first errand ends.
    await expect(service.run(errandRequest({ toolRunId: "tool-run-3" }))).resolves.toMatchObject({ outcome: "done" });
    await service.dispose();
  });

  it("reports window_closed when the browser closes mid-errand", async () => {
    let loopStarted!: () => void;
    const started = new Promise<void>((resolve) => (loopStarted = resolve));
    let runs = 0;
    const built = buildService(vi.fn, {
      runLoop: async (deps) => {
        if ((runs += 1) > 1) return outcome("done");
        loopStarted();
        return await untilAborted(deps);
      },
    });
    const { service, browser, launchBrowser } = built;
    const running = service.run(errandRequest());
    await started;
    browser.fireClosed();
    await expect(running).resolves.toMatchObject({
      outcome: "window_closed",
      summary: BROWSER_ERRAND_WINDOW_CLOSED_SUMMARY,
    });
    expect(service.getStatus("tool-run-1")).toMatchObject({ state: "finished", outcome: "window_closed" });
    // The next errand relaunches instead of reusing the closed window.
    await service.run(errandRequest({ toolRunId: "tool-run-2" }));
    expect(launchBrowser).toHaveBeenCalledTimes(2);
    await service.dispose();
  });

  it.each([
    ["runs", true],
    ["is taken over", false],
    ["was handed back and has no new screenshot yet", false],
    ["is finishing", false],
    ["is stopping", false],
    ["lost its network protection", BROWSER_ERRAND_UNVERIFIED_EGRESS_MESSAGE],
  ] as const)("confirms page details only while the errand has the page: it %s", async (moment, expected) => {
    const url = "https://shop.example/products/lamp";
    const subject = "Example Desk Lamp";
    const text = subject + ", solid brass";
    let verified = true;
    let confirmed: unknown;
    const { service, browser } = buildService(vi.fn, {
      hasGatewayEgress: () => verified,
      runLoop: async (deps) => {
        await deps.browser.captureForModel();
        const { errandId } = service.getStatus("tool-run-1")!;
        if (moment === "is taken over" || moment.startsWith("was handed back"))
          browser.fireOverlay({ type: "take_over" });
        if (moment.startsWith("was handed back")) browser.fireOverlay({ type: "hand_back" });
        if (moment === "is finishing") {
          await deps.onResearch!({ version: 1, searches: 0, findings: [], partial: false } as never, false);
          expect(service.finish(errandId)).toBe(true);
        }
        if (moment === "is stopping") void service.stop(errandId, "operator");
        verified = moment !== "lost its network protection";
        confirmed = await deps.verifyPage!(url, { subject, fact: "solid brass" }).then(
          Boolean,
          (error: Error) => error.message,
        );
        return outcome("done");
      },
    });
    browser.currentUrl = () => url;
    browser.checkPublicPassage = async (_, matches) =>
      matches({ text, heading: subject, context: text, shownPrices: [] });
    await service.run(errandRequest()).catch(() => undefined);
    expect(confirmed).toBe(expected);
    await service.dispose();
  });

  it("retries a transient startup failure before the first step only", async () => {
    const launchBrowser = vi
      .fn()
      .mockRejectedValueOnce(new ErrandBrowserLaunchError("launch_failed", "Timeout 30000ms exceeded"))
      .mockResolvedValueOnce(fakeBrowser(vi.fn));
    const runLoop = vi.fn(async () => outcome("done"));
    const { service } = buildService(vi.fn, { launchBrowser, runLoop });
    await service.run(errandRequest());
    expect(launchBrowser).toHaveBeenCalledTimes(2);
    expect(runLoop).toHaveBeenCalledTimes(1);
    await service.dispose();
  });
  it.each([
    ["profile_locked", "timeout", 1],
    ["chrome_missing", "timeout", 1],
    ["launch_failed", "timeout", 2],
    ["launch_failed", "spawn EACCES", 1],
  ] as const)("bounds startup attempts for %s (%s)", async (code, message, count) => {
    const launchBrowser = vi.fn().mockRejectedValue(new ErrandBrowserLaunchError(code, message + " private detail"));
    const { service } = buildService(vi.fn, { launchBrowser });
    await expect(service.run(errandRequest())).rejects.toThrow(/^(?!.*private detail)/);
    expect(launchBrowser).toHaveBeenCalledTimes(count);
    await service.dispose();
  });

  it.each(["Stop is pressed", "GoatCitadel shuts down"])(
    "does not start Chrome a second time when %s after a failed start",
    async (event) => {
      const launchBrowser = vi
        .fn()
        .mockRejectedValue(new ErrandBrowserLaunchError("launch_failed", "Timeout 30000ms exceeded"));
      const { service } = buildService(vi.fn, { launchBrowser });
      const refused = expect(service.run(errandRequest())).rejects.toThrow(BROWSER_ERRAND_LAUNCH_FAILED_MESSAGE);
      await vi.waitFor(() => expect(launchBrowser).toHaveBeenCalledOnce());
      if (event === "Stop is pressed") await service.stop(service.getStatus("tool-run-1")!.errandId, "operator");
      else await service.dispose();
      await refused;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(launchBrowser).toHaveBeenCalledOnce();
      await service.dispose();
    },
  );

  it("reports an errand whose turn was cancelled before it began as stopped", async () => {
    const callModel = vi
      .fn()
      .mockResolvedValue({ choices: [{ index: 0, message: { role: "assistant", content: "Done" } }] });
    const { service } = buildService(vi.fn, { callModel, runLoop: undefined });
    await service.run(errandRequest());
    callModel.mockClear();
    const cancelled = errandRequest({ toolRunId: "tool-run-2", signal: AbortSignal.abort() });
    await expect(service.run(cancelled)).resolves.toMatchObject({ outcome: "stopped" });
    expect(service.getStatus("tool-run-2")).toMatchObject({ state: "finished", outcome: "stopped" });
    expect(callModel).not.toHaveBeenCalled();
    await service.dispose();
  });

  it("maps profile_locked to the plain message", async () => {
    const { service } = buildService(vi.fn, {
      launchBrowser: async () => {
        throw new ErrandBrowserLaunchError("profile_locked", "ProcessSingleton: user data directory is already in use");
      },
    });
    const failure = await service.run(errandRequest()).catch((error: unknown) => error as Error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(BROWSER_ERRAND_PROFILE_LOCKED_MESSAGE);
    expect(service.getStatus("tool-run-1")).toMatchObject({ state: "finished", outcome: "failed" });
  });

  it("stops the errand and withdraws its approval when the Chat turn is cancelled", async () => {
    const turn = new AbortController();
    const { service, gate } = buildService(vi.fn, { runLoop: untilAborted });
    const running = service.run(errandRequest({ signal: turn.signal }));
    await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.state).toBe("running"));
    turn.abort();
    await expect(running).resolves.toMatchObject({ outcome: "stopped" });
    expect(gate.withdrawPending).toHaveBeenCalledWith("system:errand-stopped");
    await service.dispose();
  });

  it("treats an approval that cannot be recorded as a stop, logs it and says why", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { service } = buildService(vi.fn, {
      createGate: () =>
        fakeGate(vi.fn, {
          request: vi.fn(async () => {
            throw new Error("database is locked");
          }),
        }),
      runLoop: async (deps) => {
        const answer = await deps.requestApproval({} as never);
        return outcome(answer === "stopped" ? "stopped" : "done", { summary: answer });
      },
    });
    await expect(service.run(errandRequest())).resolves.toMatchObject({
      outcome: "stopped",
      summary: BROWSER_ERRAND_APPROVAL_UNRECORDED_SUMMARY,
    });
    expect(warn).toHaveBeenCalledWith(
      "[goatcitadel] browser errand approval could not be recorded",
      expect.objectContaining({ error: "database is locked" }),
    );
    warn.mockRestore();
    await service.dispose();
  });

  it("stops, logs it and says why when an approved action's after evidence cannot be recorded", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { service } = buildService(vi.fn, {
      createGate: () =>
        fakeGate(vi.fn, {
          recordAfterScreenshot: vi.fn(async () => {
            throw new Error("database is locked");
          }),
        }),
      runLoop: async (deps) => {
        const failure = await deps.afterApprovedAction!(Buffer.from("after")).then(
          () => "recorded",
          (error: Error) => error.message,
        );
        return outcome(deps.signal.aborted ? "stopped" : "failed", { summary: failure });
      },
    });
    await expect(service.run(errandRequest())).resolves.toMatchObject({
      outcome: "stopped",
      summary: BROWSER_ERRAND_APPROVAL_UNRECORDED_SUMMARY,
    });
    expect(warn).toHaveBeenCalledWith(
      "[goatcitadel] browser errand approval could not be recorded",
      expect.objectContaining({ error: "database is locked" }),
    );
    warn.mockRestore();
    await service.dispose();
  });

  it("does not dispatch an approved action when the operator took over during the approval", async () => {
    const wait: ComputerAction = { type: "wait" };
    let batch!: Promise<{ ran: number; halted: boolean }>;
    const { service, browser } = buildService(vi.fn, {
      runLoop: async (deps) => {
        batch = deps.browser.runActions([wait], async () => {
          // The operator takes over while the approval is awaited, then the approval comes back approved.
          browser.fireOverlay({ type: "take_over" });
          return "proceed";
        });
        const result = await batch;
        return outcome("done", { summary: `ran ${result.ran}` });
      },
    });
    const dispatched: ComputerAction[] = [];
    browser.runActions = async (actions, beforeAction) => {
      for (const [index, action] of actions.entries()) {
        if ((await beforeAction(action, index)) === "halt") return { ran: dispatched.length, halted: true };
        dispatched.push(action);
      }
      return { ran: dispatched.length, halted: false };
    };
    const running = service.run(errandRequest());
    await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.state).toBe("taken_over"));
    let settled = false;
    void batch.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    browser.fireOverlay({ type: "hand_back" });
    await expect(running).resolves.toMatchObject({ outcome: "done", summary: "ran 0" });
    expect(dispatched).toEqual([]);
    await service.dispose();
  });

  it.each(["stop", "take_over"] as const)("revokes input authority after the approval callback on %s", async (type) => {
    const dispatch = vi.fn();
    const { service, browser } = buildService(vi.fn, {
      runLoop: async (deps) => {
        await deps.browser.runActions([{ type: "wait" }], async () => "proceed");
        return outcome("done");
      },
    });
    browser.runActions = async ([action], beforeAction) => {
      const decision = await beforeAction(action!, 0);
      expect(typeof decision).toBe("object");
      if (typeof decision !== "object") return { ran: 0, halted: true };
      expect(decision.canDispatch?.()).toBe(true);
      browser.fireOverlay({ type });
      if (type === "take_over") browser.fireOverlay({ type: "hand_back" });
      if (decision.canDispatch?.()) dispatch();
      return { ran: dispatch.mock.calls.length, halted: true };
    };
    await service.run(errandRequest());
    expect(dispatch).not.toHaveBeenCalled();
    await service.dispose();
  });

  it("halts the rest of an action batch on Take over and waits for Hand back", async () => {
    const wait: ComputerAction = { type: "wait" };
    const asked: number[] = [];
    let batch!: Promise<{ ran: number; halted: boolean }>;
    const { service, browser } = buildService(vi.fn, {
      runLoop: async (deps) => {
        batch = deps.browser.runActions([wait, wait, wait], async (_action, index) => {
          asked.push(index);
          return "proceed";
        });
        const result = await batch;
        return outcome("done", { summary: `ran ${result.ran}` });
      },
    });
    browser.runActions = async (actions, beforeAction) => {
      let ran = 0;
      for (const [index, action] of actions.entries()) {
        if ((await beforeAction(action, index)) === "halt") return { ran, halted: true };
        ran += 1;
        if (index === 0) browser.fireOverlay({ type: "take_over" });
      }
      return { ran, halted: false };
    };
    const running = service.run(errandRequest());
    await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.state).toBe("taken_over"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    let settled = false;
    void batch.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    browser.fireOverlay({ type: "hand_back" });
    await expect(running).resolves.toMatchObject({ outcome: "done", summary: "ran 1" });
    expect(asked).toEqual([0]);
    await service.dispose();
  });

  it("invalidates the batch when Take over and Hand back both occur between actions", async () => {
    const asked: number[] = [];
    const wait: ComputerAction = { type: "wait" };
    const { service, browser } = buildService(vi.fn, {
      runLoop: async (deps) => {
        const result = await deps.browser.runActions([wait, wait], async (_action, index) => {
          asked.push(index);
          return "proceed";
        });
        return outcome("done", { summary: `ran ${result.ran}` });
      },
    });
    browser.runActions = async (actions, beforeAction) => {
      let ran = 0;
      for (const [index, action] of actions.entries()) {
        if ((await beforeAction(action, index)) === "halt") return { ran, halted: true };
        ran += 1;
        browser.fireOverlay({ type: "take_over" });
        browser.fireOverlay({ type: "hand_back" });
      }
      return { ran, halted: false };
    };
    await expect(service.run(errandRequest())).resolves.toMatchObject({ outcome: "done", summary: "ran 1" });
    expect(asked).toEqual([0]);
    await service.dispose();
  });

  it("still stops a hand-back wait when Stop lands while its banner is being drawn", async () => {
    let releaseRender!: () => void;
    const rendering = new Promise<void>((resolve) => (releaseRender = resolve));
    let runs = 0;
    const { service, browser } = buildService(vi.fn, {
      runLoop: async (deps) =>
        (runs += 1) > 1
          ? outcome("done")
          : outcome((await deps.waitForHandBack("sign_in")) === "stopped" ? "stopped" : "done"),
    });
    const draw = browser.overlay.render.bind(browser.overlay);
    browser.overlay.render = async (state) => {
      await draw(state);
      if (state.mode === "sign_in") await rendering;
    };
    const running = service.run(errandRequest());
    await vi.waitFor(() => expect(browser.renders).toContainEqual(expect.objectContaining({ mode: "sign_in" })));
    await service.stop(service.getStatus("tool-run-1")!.errandId, "operator");
    releaseRender();
    await expect(running).resolves.toMatchObject({ outcome: "stopped" });
    // The single errand slot is free again.
    await expect(service.run(errandRequest({ toolRunId: "tool-run-2" }))).resolves.toMatchObject({ outcome: "done" });
    await service.dispose();
  });

  it("gives the errand loop the Gateway's web search, bound to the errand's own session and workspace", async () => {
    const searchWeb = vi.fn(async () => ({ engine: "firecrawl", results: [] }));
    let loopSearch: ((query: string, signal: AbortSignal) => Promise<unknown>) | undefined;
    const { service } = buildService(vi.fn, {
      searchWeb,
      runLoop: async (deps) => {
        loopSearch = deps.searchWeb;
        await deps.searchWeb?.("booster box", deps.signal);
        return outcome("done");
      },
    });
    const agentCeiling = { version: 1 as const, layers: [{ source: "agent:qa@5", deny: ["browser.search"] }] };
    await expect(
      service.run(errandRequest({ workspaceId: "ws-1", policyContext: { agentCeiling } })),
    ).resolves.toMatchObject({ outcome: "done" });
    expect(loopSearch).toBeTypeOf("function");
    expect(searchWeb).toHaveBeenCalledWith(
      expect.objectContaining({ query: "booster box", sessionId: "session-1", workspaceId: "ws-1", agentCeiling }),
    );
    await service.dispose();
  });

  it("gives the errand loop no web search when the Gateway offers none", async () => {
    let hadSearch = true;
    const { service } = buildService(vi.fn, {
      runLoop: async (deps) => {
        hadSearch = deps.searchWeb !== undefined;
        return outcome("done");
      },
    });
    await service.run(errandRequest());
    expect(hadSearch).toBe(false);
    await service.dispose();
  });

  it("says a hand-over pause is for a bot check until the operator hands the browser back", async () => {
    const { service, browser } = buildService(vi.fn, {
      runLoop: async (deps) => outcome((await deps.waitForHandBack("bot_check")) === "stopped" ? "stopped" : "done"),
    });
    const running = service.run(errandRequest());
    await vi.waitFor(() =>
      expect(service.getStatus("tool-run-1")).toMatchObject({ state: "waiting_on_you", handOverReason: "bot_check" }),
    );
    expect(service.getStatus("tool-run-1")).not.toHaveProperty("pendingApprovalId");
    browser.fireOverlay({ type: "hand_back" });
    await expect(running).resolves.toMatchObject({ outcome: "done" });
    expect(service.getStatus("tool-run-1")).not.toHaveProperty("handOverReason");
    await service.dispose();
  });

  it("runs none of a batch planned before a Take over and looks again before the next plan", async () => {
    const requests: ChatCompletionRequest[] = [];
    const errandWindow: { browser?: FakeBrowser } = {};
    const callModel = vi.fn(async (request: ChatCompletionRequest): Promise<ChatCompletionResponse> => {
      requests.push(request);
      if (requests.length === 1) {
        // The operator takes over and hands back while the model is still planning from the first screenshot.
        errandWindow.browser?.fireOverlay({ type: "take_over" });
        errandWindow.browser?.fireOverlay({ type: "hand_back" });
        return computerReply([{ type: "wait" }, { type: "wait" }]);
      }
      return { choices: [{ index: 0, message: { role: "assistant", content: "Found one." } }] };
    });
    const { service, browser } = buildService(vi.fn, { runLoop: undefined, callModel });
    errandWindow.browser = browser;
    let captures = 0;
    browser.captureForModel = async () => Buffer.from(`model-${(captures += 1)}`);
    const runActions = vi.fn(async (actions: ComputerAction[]) => ({ ran: actions.length, halted: false }));
    browser.runActions = runActions;
    await expect(service.run(errandRequest())).resolves.toMatchObject({ outcome: "done", answer: "Found one." });
    expect(runActions).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
    const followUp = JSON.stringify(requests[1]!.messages.at(-1));
    expect(followUp).toContain(ERRAND_PLANNED_BEFORE_TAKEOVER_MESSAGE);
    expect(followUp).toContain(Buffer.from("model-2").toString("base64"));
    await service.dispose();
  });

  it("uploads a step thumbnail at most every 3 steps and the final screenshot once", async () => {
    const { service, uploads } = buildService(vi.fn, {
      runLoop: async (deps) => {
        for (let step = 1; step <= 7; step += 1) {
          deps.onProgress({ step, text: `step ${step}`, modelScreenshotPng: Buffer.from(`shot-${step}`) });
        }
        return outcome("done", { answer: "ok", steps: 7, finalScreenshotPng: Buffer.from("final") });
      },
    });
    const result = await service.run(errandRequest());
    expect(uploads.map((upload) => upload.bytes.toString())).toEqual(["shot-1", "shot-4", "shot-7", "final"]);
    expect(result).toMatchObject({ outcome: "done", answer: "ok", steps: 7, finalScreenshotAttachmentId: "att-4" });
    expect(service.getStatus("tool-run-1")).toMatchObject({
      state: "finished",
      thumbnailAttachmentId: "att-3",
      finalAttachmentId: "att-4",
      stepCount: 7,
    });
    await service.dispose();
  });

  it("finishes with the newest published thumbnail without waiting for an older upload", async () => {
    let finishOldThumbnail!: () => void;
    const oldThumbnail = new Promise<{ attachmentId: string; sha256: string }>((resolve) => {
      finishOldThumbnail = () => resolve({ attachmentId: "old-thumbnail", sha256: "old" });
    });
    const { service } = buildService(vi.fn, {
      gate: {
        approvals: {} as never,
        storage: {} as never,
        realtime: { subscribeRealtime: () => () => undefined },
        attachments: {
          upload: async ({ bytes }) =>
            bytes.toString() === "older" ? oldThumbnail : { attachmentId: "new-thumbnail", sha256: "new" },
        },
      },
      runLoop: async (deps) => {
        deps.onProgress({ step: 1, text: "first", modelScreenshotPng: Buffer.from("older") });
        deps.onProgress({ step: 4, text: "latest", modelScreenshotPng: Buffer.from("newer") });
        await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.thumbnailAttachmentId).toBe("new-thumbnail"));
        return outcome("done", { steps: 4 });
      },
    });
    await service.run(errandRequest());
    finishOldThumbnail();
    await oldThumbnail;
    expect(service.getStatus("tool-run-1")).toMatchObject({
      state: "finished",
      thumbnailAttachmentId: "new-thumbnail",
    });
    await service.dispose();
  });

  it("excludes operator takeover time when the takeover starts at clock zero", async () => {
    let now = 0;
    const { service, browser } = buildService(vi.fn, {
      now: () => now,
      runLoop: async (deps) => {
        browser.fireOverlay({ type: "take_over" });
        now = 500;
        expect(deps.now()).toBe(0);
        browser.fireOverlay({ type: "hand_back" });
        now = 600;
        expect(deps.now()).toBe(100);
        return outcome("done");
      },
    });
    await expect(service.run(errandRequest())).resolves.toMatchObject({ outcome: "done" });
    await service.dispose();
  });

  it("keeps capture paused when the operator takes over again during Hand back", async () => {
    const { service, browser } = buildService(vi.fn, {
      runLoop: async (deps) => {
        browser.fireOverlay({ type: "take_over" });
        await deps.browser.captureForModel();
        return outcome("done");
      },
    });
    const capture = vi.spyOn(browser, "captureForModel");
    const running = service.run(errandRequest());
    await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.state).toBe("taken_over"));
    browser.fireOverlay({ type: "hand_back" });
    browser.fireOverlay({ type: "take_over" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(capture).not.toHaveBeenCalled();
    browser.fireOverlay({ type: "hand_back" });
    await expect(running).resolves.toMatchObject({ outcome: "done" });
    expect(capture).toHaveBeenCalledOnce();
    await service.dispose();
  });

  it("pauses on Take over, resumes on Hand back, and stops from the window", async () => {
    let captures = 0;
    const { service, browser } = buildService(vi.fn, {
      runLoop: async (deps) => {
        await deps.browser.captureForModel();
        captures += 1;
        await deps.browser.captureForModel();
        captures += 1;
        return await untilAborted(deps);
      },
    });
    browser.captureForModel = async () => {
      if (captures === 0) browser.fireOverlay({ type: "take_over" });
      return Buffer.from("model-png");
    };
    const running = service.run(errandRequest());
    await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.state).toBe("taken_over"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(captures).toBe(1);
    browser.fireOverlay({ type: "hand_back" });
    await vi.waitFor(() => expect(captures).toBe(2));
    browser.fireOverlay({ type: "stop" });
    await expect(running).resolves.toMatchObject({ outcome: "stopped" });
    // The window stays on the final page, with GoatCitadel's overlay hidden.
    expect(browser.renders.at(-1)).toEqual({ mode: "hidden" });
    expect(browser.close).not.toHaveBeenCalled();
    await service.dispose();
    expect(browser.close).toHaveBeenCalled();
  });
});

describe("BrowserErrandService stop", () => {
  it("aborts a capture paused for Hand back before it reaches the browser", async () => {
    const { service, browser } = buildService(vi.fn, {
      runLoop: async (deps) => {
        browser.fireOverlay({ type: "take_over" });
        await expect(deps.browser.captureForModel()).rejects.toMatchObject({ name: "AbortError" });
        return outcome("stopped");
      },
    });
    const capture = vi.spyOn(browser, "captureForModel");
    const running = service.run(errandRequest());
    await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.state).toBe("taken_over"));
    const errandId = service.getStatus("tool-run-1")!.errandId;
    await service.stop(errandId, "operator");
    await expect(running).resolves.toMatchObject({ outcome: "stopped" });
    expect(capture).not.toHaveBeenCalled();
    await service.dispose();
  });

  it("withdraws the pending approval under the stopping operator before it aborts the errand", async () => {
    const order: string[] = [];
    let asked!: () => void;
    const approvalAsked = new Promise<void>((resolve) => (asked = resolve));
    const gate = fakeGate(vi.fn, {
      withdrawPending: vi.fn(async () => {
        order.push("withdraw");
      }),
    });
    const built = buildService(vi.fn, {
      createGate: (deps) => {
        gate.request = vi.fn(
          () =>
            new Promise<"stopped">((resolve) => {
              asked();
              deps.signal.addEventListener(
                "abort",
                () => {
                  order.push("abort");
                  resolve("stopped");
                },
                { once: true },
              );
            }),
        );
        return gate;
      },
      runLoop: async (deps) => outcome((await deps.requestApproval({} as never)) === "stopped" ? "stopped" : "done"),
    });
    const running = built.service.run(errandRequest());
    await approvalAsked;
    await expect(built.service.stop(built.service.getStatus("tool-run-1")!.errandId, "operator")).resolves.toBe(true);
    expect(gate.withdrawPending).toHaveBeenCalledWith("operator");
    expect(order).toEqual(["withdraw", "abort"]);
    await expect(running).resolves.toMatchObject({ outcome: "stopped" });
    await built.service.dispose();
  });

  it("does not request a fresh approval while Stop waits for withdrawal", async () => {
    let loopStarted!: () => void;
    let resumeModel!: () => void;
    let finishWithdrawal!: () => void;
    const started = new Promise<void>((resolve) => (loopStarted = resolve));
    const modelResponse = new Promise<void>((resolve) => (resumeModel = resolve));
    const withdrawal = new Promise<void>((resolve) => (finishWithdrawal = resolve));
    const gate = fakeGate(vi.fn, { withdrawPending: vi.fn(() => withdrawal) });
    const answer = vi.fn();
    const { service } = buildService(vi.fn, {
      createGate: () => gate,
      runLoop: async (deps) => {
        loopStarted();
        await modelResponse;
        expect(deps.signal.aborted).toBe(false);
        answer(await deps.requestApproval({} as never));
        return outcome("stopped");
      },
    });
    const running = service.run(errandRequest());
    await started;
    const errandId = service.getStatus("tool-run-1")!.errandId;
    const stopping = service.stop(errandId, "operator");
    expect(gate.withdrawPending).toHaveBeenCalledWith("operator");
    try {
      resumeModel();
      await vi.waitFor(() => expect(answer).toHaveBeenCalledWith("stopped"));
      expect(gate.request).not.toHaveBeenCalled();
    } finally {
      finishWithdrawal();
      await stopping;
      await running;
      await service.dispose();
    }
  });

  it("acts on no approval that lands while Stop is still withdrawing it", async () => {
    let asked!: () => void;
    const approvalAsked = new Promise<void>((resolve) => (asked = resolve));
    let approve!: (answer: "approved") => void;
    let releaseWithdraw!: () => void;
    const withdrawing = new Promise<void>((resolve) => (releaseWithdraw = resolve));
    const gate = fakeGate(vi.fn, {
      request: vi.fn(
        () =>
          new Promise<"approved">((resolve) => {
            approve = resolve;
            asked();
          }),
      ),
      // The operator's approval is recorded first, so the withdrawal only finishes after the gate answered.
      withdrawPending: vi.fn(async () => {
        approve("approved");
        await withdrawing;
      }),
    });
    const dispatched: number[] = [];
    let answers: string[] = [];
    const built = buildService(vi.fn, {
      createGate: () => gate,
      runLoop: async (deps) => {
        const answer = await deps.requestApproval({} as never);
        answers = [...answers, answer];
        // A loop that missed the answer still never gets an action dispatched.
        const result = await deps.browser.runActions([{ type: "wait" }], async () => "proceed");
        return outcome(result.ran === 0 ? "stopped" : "done");
      },
    });
    built.browser.runActions = async (actions, beforeAction) => {
      let ran = 0;
      for (const [index, action] of actions.entries()) {
        if ((await beforeAction(action, index)) === "halt") return { ran, halted: true };
        dispatched.push(index);
        ran += 1;
      }
      return { ran, halted: false };
    };
    const running = built.service.run(errandRequest());
    await approvalAsked;
    const stopping = built.service.stop(built.service.getStatus("tool-run-1")!.errandId, "operator");
    await vi.waitFor(() => expect(answers).toEqual(["stopped"]));
    releaseWithdraw();
    await expect(stopping).resolves.toBe(true);
    await expect(running).resolves.toMatchObject({ outcome: "stopped" });
    expect(dispatched).toEqual([]);
    await built.service.dispose();
  });
});

describe("BrowserErrandService dispose", () => {
  it.each(["stop", "dispose"] as const)("%s reports an approval withdrawal rejection while stopping", async (mode) => {
    let started!: () => void;
    const loopStarted = new Promise<void>((resolve) => (started = resolve));
    const gate = fakeGate(vi.fn, { withdrawPending: vi.fn().mockRejectedValue(new Error("storage unavailable")) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { service } = buildService(vi.fn, {
      createGate: () => gate,
      runLoop: async (deps) => {
        started();
        return await untilAborted(deps);
      },
    });
    try {
      const running = service.run(errandRequest());
      await loopStarted;
      const errandId = service.getStatus("tool-run-1")!.errandId;
      if (mode === "stop") await service.stop(errandId, "operator");
      else await service.dispose();
      const summary = BROWSER_ERRAND_APPROVAL_WITHDRAWAL_UNCONFIRMED_SUMMARY;
      await expect(running).resolves.toMatchObject({ outcome: "stopped", summary });
      expect(service.getStatus("tool-run-1")).toMatchObject({ state: "finished", summary });
      expect(warn).toHaveBeenCalledWith("[goatcitadel] browser errand approval withdrawal was not confirmed", {
        errandId,
      });
    } finally {
      await service.dispose();
      warn.mockRestore();
    }
  });

  it.each(["stop", "dispose"] as const)("%s aborts the errand even when approval withdrawal stalls", async (mode) => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = fakeGate(vi.fn, { withdrawPending: vi.fn(() => new Promise<void>(() => undefined)) });
    const { service, browser } = buildService(vi.fn, {
      createGate: () => gate,
      disposeSettleMs: 20,
      runLoop: async (deps) => {
        started();
        return await untilAborted(deps);
      },
    });
    const errand = service.run(errandRequest());
    await running;
    if (mode === "stop") {
      const id = service.getStatus("tool-run-1")!.errandId;
      await expect(service.stop(id, "operator")).resolves.toBe(true);
      await expect(errand).resolves.toMatchObject({ outcome: "stopped" });
    }
    await service.dispose();
    expect(gate.withdrawPending).toHaveBeenCalledOnce();
    expect(browser.close).toHaveBeenCalledOnce();
    await expect(errand).resolves.toMatchObject({ outcome: "stopped" });
  });

  it("withdraws a pending approval before dispose resolves, then closes the window", async () => {
    const order: string[] = [];
    let asked!: () => void;
    const approvalAsked = new Promise<void>((resolve) => (asked = resolve));
    const gate = fakeGate(vi.fn, {
      withdrawPending: vi.fn(async () => {
        order.push("withdraw");
      }),
    });
    const built = buildService(vi.fn, {
      createGate: (deps) => {
        gate.request = vi.fn(
          () =>
            new Promise<"stopped">((resolve) => {
              asked();
              deps.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
            }),
        );
        return gate;
      },
      runLoop: async (deps) => outcome((await deps.requestApproval({} as never)) === "stopped" ? "stopped" : "done"),
    });
    built.browser.close = vi.fn(async () => {
      order.push("close");
    });
    const running = built.service.run(errandRequest());
    await approvalAsked;
    await built.service.dispose();
    expect(gate.withdrawPending).toHaveBeenCalledWith("system:errand-stopped");
    expect(order).toEqual(["withdraw", "close"]);
    await expect(running).resolves.toMatchObject({ outcome: "stopped" });
  });

  it("closes a browser whose launch finishes after dispose", async () => {
    let finishLaunch!: () => void;
    const late = fakeBrowser(vi.fn);
    const built = buildService(vi.fn, {
      disposeSettleMs: 20,
      launchBrowser: () =>
        new Promise<ErrandBrowserSession>((resolve) => {
          finishLaunch = () => resolve(late);
        }),
    });
    const running = built.service.run(errandRequest());
    await vi.waitFor(() => expect(finishLaunch).toBeTypeOf("function"));
    await built.service.dispose();
    finishLaunch();
    await expect(running).rejects.toThrow(BROWSER_ERRAND_SHUTTING_DOWN_MESSAGE);
    expect(late.close).toHaveBeenCalled();
  });

  it("refuses a run after dispose", async () => {
    const { service, launchBrowser } = buildService(vi.fn);
    await service.dispose();
    await expect(service.run(errandRequest())).rejects.toThrow(BROWSER_ERRAND_SHUTTING_DOWN_MESSAGE);
    expect(launchBrowser).not.toHaveBeenCalled();
  });
});

describe("BrowserErrandService channel deliveries", () => {
  /** Starts an errand that waits in its first approval until it is stopped. */
  async function runningErrand(state: { current?: string; pending: Set<string> }) {
    let asked!: () => void;
    const approvalAsked = new Promise<void>((resolve) => (asked = resolve));
    const gate = fakeGate(vi.fn, {
      isPending: vi.fn(async (id: string) => state.pending.has(id)),
      pendingApprovalId: vi.fn(() => state.current),
    });
    const built = buildService(vi.fn, {
      createGate: (deps) => {
        gate.request = vi.fn(
          () =>
            new Promise<"stopped">((resolve) => {
              asked();
              deps.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
            }),
        );
        return gate;
      },
      runLoop: async (deps) => outcome((await deps.requestApproval({} as never)) === "stopped" ? "stopped" : "done"),
    });
    const running = built.service.run(errandRequest());
    await approvalAsked;
    const errandId = built.service.getStatus("tool-run-1")!.errandId;
    const finish = async () => {
      await built.service.stop(errandId, "operator");
      await running;
      await built.service.dispose();
    };
    return { service: built.service, browser: built.browser, gate, errandId, finish };
  }

  /** A delivery whose provider send completed at `at` (default: when it is recorded). */
  const sent = (approvalId: string, connectionId: string, target: string, at: () => number | undefined = Date.now) => {
    const sentAt = at();
    return { approvalId, connectionId, target, deliveryRunId: `run-${approvalId}`, sentAt: async () => sentAt };
  };

  it("reports the step approval the errand waits on in its status, so Chat can show it", async () => {
    const state = { current: "approval-1" as string | undefined, pending: new Set(["approval-1"]) };
    const { service, browser, finish } = await runningErrand(state);
    expect(service.getStatus("tool-run-1")).toMatchObject({ state: "waiting_on_you", pendingApprovalId: "approval-1" });
    browser.fireOverlay({ type: "take_over" });
    expect(service.getStatus("tool-run-1")).toMatchObject({ state: "taken_over" });
    state.current = undefined;
    browser.fireOverlay({ type: "hand_back" });
    expect(service.getStatus("tool-run-1")).toMatchObject({ state: "waiting_on_you" });
    state.current = "approval-2";
    expect(service.getStatus("tool-run-1")?.pendingApprovalId).toBe("approval-2");
    await finish();
    expect(service.getStatus("tool-run-1")).not.toHaveProperty("pendingApprovalId");
  });

  it("never lets a reply answer a delivery that is only queued, and matches it once the send completed", async () => {
    const state = { current: "approval-1" as string | undefined, pending: new Set(["approval-1"]) };
    const { service, finish } = await runningErrand(state);
    const send = { at: undefined as number | undefined };
    const readSentAt = vi.fn(async () => send.at);
    service.recordDelivery({
      approvalId: "approval-1",
      connectionId: "conn-1",
      target: "chat-1",
      deliveryRunId: "run-1",
      sentAt: readSentAt,
    });
    // Queued: a reply sent now (or an APPROVE sent before the question went out) does not match.
    const replyBeforeSend = Date.now();
    await expect(service.pendingDeliveryFor("conn-1", "chat-1", replyBeforeSend)).resolves.toBeUndefined();
    send.at = replyBeforeSend + 5;
    // The send completed after that reply arrived: it still does not match the earlier reply.
    await expect(service.pendingDeliveryFor("conn-1", "chat-1", replyBeforeSend)).resolves.toBeUndefined();
    await expect(service.pendingDeliveryFor("conn-1", "chat-1", replyBeforeSend + 5)).resolves.toMatchObject({
      approvalId: "approval-1",
    });
    // Once known, the send time is kept and not read again.
    const reads = readSentAt.mock.calls.length;
    await expect(service.pendingDeliveryFor("conn-1", "chat-1")).resolves.toMatchObject({ approvalId: "approval-1" });
    expect(readSentAt).toHaveBeenCalledTimes(reads);
    await finish();
  });

  it("treats a delivery whose send cannot be read as not delivered", async () => {
    const state = { current: "approval-1" as string | undefined, pending: new Set(["approval-1"]) };
    const { service, finish } = await runningErrand(state);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    service.recordDelivery({
      approvalId: "approval-1",
      connectionId: "conn-1",
      target: "chat-1",
      deliveryRunId: "run-1",
      sentAt: async () => {
        throw new Error("storage unavailable");
      },
    });
    await expect(service.pendingDeliveryFor("conn-1", "chat-1")).resolves.toBeUndefined();
    warn.mockRestore();
    await finish();
  });

  it("refuses a reply if Stop starts while its pending approval read is in flight", async () => {
    const state = { current: "approval-1" as string | undefined, pending: new Set(["approval-1"]) };
    const { service, gate, errandId, finish } = await runningErrand(state);
    service.recordDelivery(sent("approval-1", "conn-1", "chat-1"));
    let started!: () => void;
    let release!: (pending: boolean) => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(gate, "isPending").mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
          started();
        }),
    );
    const delivery = service.pendingDeliveryFor("conn-1", "chat-1");
    await reading;
    const stopping = service.stop(errandId, "operator");
    release(true);
    await expect(delivery).resolves.toBeUndefined();
    await stopping;
    await finish();
  });

  it("answers only the approval the errand is waiting on, never an older one (Review Focus 1)", async () => {
    const state = { current: "approval-new" as string | undefined, pending: new Set(["approval-old", "approval-new"]) };
    const { service, errandId, finish } = await runningErrand(state);
    service.recordDelivery(sent("approval-old", "conn-1", "chat-1"));
    service.recordDelivery(sent("approval-other", "conn-1", "chat-2"));
    service.recordDelivery(sent("approval-new", "conn-1", "chat-1"));
    await expect(service.pendingDeliveryFor("conn-1", "chat-1")).resolves.toEqual({
      approvalId: "approval-new",
      errandId,
    });
    // The current one resolves: the stale older delivery, though still pending in storage, is not a fallback.
    state.pending.delete("approval-new");
    await expect(service.pendingDeliveryFor("conn-1", "chat-1")).resolves.toBeUndefined();
    state.current = "approval-old";
    await expect(service.pendingDeliveryFor("conn-1", "chat-9")).resolves.toBeUndefined();
    await expect(service.pendingDeliveryFor("conn-2", "chat-1")).resolves.toBeUndefined();
    await finish();
  });

  it("does not let a reply answer an approval delivered after the reply arrived", async () => {
    const state = { current: "approval-1" as string | undefined, pending: new Set(["approval-1"]) };
    const { service, finish } = await runningErrand(state);
    const before = Date.now() - 1;
    service.recordDelivery(sent("approval-1", "conn-1", "chat-1"));
    await expect(service.pendingDeliveryFor("conn-1", "chat-1", before)).resolves.toBeUndefined();
    await expect(service.pendingDeliveryFor("conn-1", "chat-1", Date.now())).resolves.toMatchObject({
      approvalId: "approval-1",
    });
    await finish();
  });

  it("has nothing pending once the stored approval is resolved, while none is waiting, or after the errand ends", async () => {
    const state = { current: "approval-1" as string | undefined, pending: new Set<string>() };
    const { service, finish } = await runningErrand(state);
    service.recordDelivery(sent("approval-1", "conn-1", "chat-1"));
    await expect(service.pendingDeliveryFor("conn-1", "chat-1")).resolves.toBeUndefined();
    state.pending.add("approval-1");
    state.current = undefined;
    await expect(service.pendingDeliveryFor("conn-1", "chat-1")).resolves.toBeUndefined();
    await finish();
    service.recordDelivery(sent("approval-2", "conn-1", "chat-1"));
    await expect(service.pendingDeliveryFor("conn-1", "chat-1")).resolves.toBeUndefined();
  });
});
