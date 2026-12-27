import { expect, it, vi } from "vitest";
import { GatewayService } from "../gateway-service.js";
import { codexSignInProblem } from "../openai-codex-sign-in-problem.js";
import type { ToolInvokeRequest } from "@goatcitadel/contracts";

it("stops disconnected Browser Errands before handing a request to the approval coordinator", async () => {
  const invokeTool = vi.fn();
  const status = vi.fn().mockReturnValue({ connected: false });
  const withPublicCodexStatusSnapshot = vi.fn(async (read: () => unknown) => read());
  const gateway = Object.assign(Object.create(GatewayService.prototype), {
    llmService: { getOpenAICodexOAuthStatus: status, withPublicCodexStatusSnapshot },
    toolInvocationCoordinator: { invokeTool },
  }) as GatewayService;
  const request = { toolName: "browser.errand" } as ToolInvokeRequest;
  await expect(gateway.invokeTool(request)).rejects.toMatchObject({
    httpStatus: 409,
    code: "STATE_CONFLICT",
    message: expect.stringContaining("Connect ChatGPT (Codex)"),
  });
  for (const [kind, httpStatus] of [
    ["unreadable", 503],
    ["no_keychain", 409],
    ["unusable", 409],
  ] as const) {
    const problem = codexSignInProblem(kind);
    status.mockReturnValue({ available: kind !== "no_keychain", connected: false, problem });
    await expect(gateway.invokeTool(request)).rejects.toMatchObject({ httpStatus, message: problem.message });
  }
  expect(invokeTool).not.toHaveBeenCalled();
  status.mockReturnValue({ connected: true });
  await gateway.invokeTool(request);
  expect(invokeTool).toHaveBeenCalledTimes(1);
  await gateway.invokeTool({ toolName: "web.search" } as ToolInvokeRequest);
  expect(status).toHaveBeenCalledTimes(5);
  expect(withPublicCodexStatusSnapshot).toHaveBeenCalledTimes(5);
});
