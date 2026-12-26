import { expect, it, vi } from "vitest";
import { GatewayService } from "../gateway-service.js";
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
  status.mockReturnValue({ available: false, connected: false });
  await expect(gateway.invokeTool(request)).rejects.toMatchObject({
    httpStatus: 503,
    message: expect.stringContaining("could not read the ChatGPT sign-in"),
  });
  expect(invokeTool).not.toHaveBeenCalled();
  status.mockReturnValue({ connected: true });
  await gateway.invokeTool(request);
  expect(invokeTool).toHaveBeenCalledTimes(1);
  await gateway.invokeTool({ toolName: "web.search" } as ToolInvokeRequest);
  expect(status).toHaveBeenCalledTimes(3);
  expect(withPublicCodexStatusSnapshot).toHaveBeenCalledTimes(3);
});
