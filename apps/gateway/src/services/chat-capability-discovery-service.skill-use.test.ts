import { expect, it, vi } from "vitest";
import type { ToolInvokeRequest } from "@goatcitadel/contracts";
import {
  ChatCapabilityDiscoveryService,
  type ChatCapabilityDiscoveryHost,
} from "./chat-capability-discovery-service.js";
import { readGovernedSkillContent } from "./governed-skill-instruction-service.js";

vi.mock("./governed-skill-instruction-service.js", () => ({ readGovernedSkillContent: vi.fn() }));

it("counts a skill the model read as used", async () => {
  vi.mocked(readGovernedSkillContent).mockResolvedValue({ content: "Steps" } as never);
  const recordSkillUse = vi.fn(async () => undefined);
  const service = new ChatCapabilityDiscoveryService({
    requireEnabled: async () => undefined,
    requireSession: async () => ({ sessionId: "chat", workspaceId: "default" }),
    limitSkills: () => ({ listCatalog: async () => [], listSkills: async () => [] }),
    listLifecycle: async () => [],
    recordSkillUse,
  } as unknown as ChatCapabilityDiscoveryHost);
  const request = { sessionId: "chat", args: { skillId: "extra:reviewed-1" } } as unknown as ToolInvokeRequest;
  expect(await service.readSkill(request)).toEqual({ content: "Steps" });
  expect(recordSkillUse).toHaveBeenCalledExactlyOnceWith("extra:reviewed-1");
});
