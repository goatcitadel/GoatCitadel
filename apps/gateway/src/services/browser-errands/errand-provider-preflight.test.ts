import { expect, it, vi } from "vitest";
import { GatewayService } from "../gateway-service.js";
import type { ToolInvokeRequest } from "@goatcitadel/contracts";

it("stops disconnected Browser Errands before handing a request to the approval coordinator", async () => {
  const invokeTool = vi.fn();
  const status = vi.fn().mockReturnValue({ connected: false });
  const gateway = Object.assign(Object.create(GatewayService.prototype), {
    llmService: { getOpenAICodexOAuthStatus: status },
    toolInvocationCoordinator: { invokeTool },
  }) as GatewayService;
  const request = { toolName: "browser.errand" } as ToolInvokeRequest;
  await expect(gateway.invokeTool(request)).rejects.toThrow("Connect ChatGPT (Codex)");
  expect(invokeTool).not.toHaveBeenCalled();
  status.mockReturnValue({ connected: true });
  await gateway.invokeTool(request);
  expect(invokeTool).toHaveBeenCalledTimes(1);
  await gateway.invokeTool({ toolName: "web.search" } as ToolInvokeRequest);
  expect(status).toHaveBeenCalledTimes(2);
});
