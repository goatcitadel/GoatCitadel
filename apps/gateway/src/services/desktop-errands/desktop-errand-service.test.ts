import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeRequest } from "@goatcitadel/contracts";
import type { ErrandOriginDeps } from "../browser-errands/errand-origin.js";
import {
  DesktopErrandService,
  desktopErrandAvailability,
  type DesktopErrandHostPort,
} from "./desktop-errand-service.js";
import { classifyDesktopErrandAction } from "./desktop-action-classifier.js";

const request: ToolInvokeRequest = {
  toolName: "desktop.errand",
  args: { goal: "edit the draft" },
  agentId: "assistant",
  sessionId: "session",
  turnId: "turn",
  toolRunId: "tool-run",
  workspaceId: "work",
};

function fixture(sourceAuthority: "operator" | "agent_proposed" | "external_channel" = "operator") {
  const origin: ErrandOriginDeps = {
    sessionChannel: async () => (sourceAuthority === "external_channel" ? "telegram" : "mission"),
    binding: async () => undefined,
    turnSender: async () => ({ actorId: "guest", sourceAuthority }),
    connection: async () => undefined,
    readDiscordPairings: async () => [],
  };
  const requestConsent = vi.fn<DesktopErrandHostPort["requestConsent"]>(async () => undefined);
  const service = new DesktopErrandService({
    environment: () => ({
      enabled: true,
      platform: "win32",
      nativeHost: true,
      docker: false,
      profile: "trusted_local",
    }),
    origin,
    host: { requestConsent },
    runSurface: vi.fn(),
  });
  return { service, requestConsent };
}

describe("desktop errand admission", () => {
  it("distinguishes disabled, Docker, hardened and missing Windows host", () => {
    const available = {
      enabled: true,
      platform: "win32",
      nativeHost: true,
      docker: false,
      profile: "trusted_local",
    } as const;
    expect(desktopErrandAvailability(available)).toBe("available");
    expect(desktopErrandAvailability({ ...available, enabled: false })).toBe("disabled");
    expect(desktopErrandAvailability({ ...available, docker: true })).toBe("docker");
    expect(desktopErrandAvailability({ ...available, profile: "remote_hardened" })).toBe("remote_hardened");
    expect(desktopErrandAvailability({ ...available, nativeHost: false })).toBe("no_windows_host");
  });

  it.each(["agent_proposed", "external_channel"] as const)(
    "refuses non-owner or non-interactive origin %s",
    async (authority) => {
      const { service, requestConsent } = fixture(authority);
      await expect(service.run(request)).rejects.toThrow(/operator|owner/i);
      expect(requestConsent).not.toHaveBeenCalled();
    },
  );

  it("requires a server-owned turn and prompts for exact local consent before connecting", async () => {
    const { service, requestConsent } = fixture();
    await expect(service.run({ ...request, turnId: undefined })).rejects.toThrow(/turn/i);
    await expect(service.run(request)).rejects.toThrow(/consent/i);
    expect(requestConsent).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session",
        turnId: "turn",
        toolRunId: "tool-run",
        workspaceId: "work",
        actorId: "guest",
      }),
      expect.any(AbortSignal),
    );
  });

  it("rejects and erases consent for a different tool run", async () => {
    const { service, requestConsent } = fixture();
    const secret = Buffer.alloc(32, 0x7f);
    requestConsent.mockImplementationOnce(async (scope) => ({
      scope: { ...scope, toolRunId: "different-run" },
      ticket: { session: "9e00ca82-a1f3-4e2a-8bc3-7c30c52f3db0", windowsSession: 1, secret },
    }));
    await expect(service.run(request)).rejects.toThrow(/fresh local consent/i);
    expect(secret).toEqual(Buffer.alloc(32));
  });
});

describe("pre-classifier desktop restriction", () => {
  it("refuses unverified targets and effectful input", () => {
    const click = { type: "click", x: 20, y: 20, button: "left" } as const;
    const inspection = {
      status: "inspected",
      processId: 4,
      binding: "binding",
      inspectionId: "inspect",
      elevated: false,
      isPassword: false,
    };
    expect(classifyDesktopErrandAction(click, inspection, undefined)).toMatchObject({ kind: "refuse" });
    expect(classifyDesktopErrandAction(click, undefined, "delete")).toMatchObject({ kind: "refuse" });
    expect(classifyDesktopErrandAction(click, { ...inspection, isPassword: true }, undefined)).toMatchObject({
      kind: "handover",
    });
    expect(classifyDesktopErrandAction({ type: "move", x: 20, y: 20 }, inspection, undefined)).toEqual({ kind: "go" });
  });
});
