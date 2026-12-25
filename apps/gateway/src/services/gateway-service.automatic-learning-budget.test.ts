import { describe, expect, it, vi } from "vitest";
import { GatewayService } from "./gateway-service.js";

/** Only the automatic allowance is under test; a call that reaches the model is a different path. */
function gateway() {
  const run = vi.fn(async () => ({ choices: [] }));
  return { run, service: { automaticBackgroundBudget: { run } } as unknown as GatewayService };
}

describe("automatic learning allowance", () => {
  it.each(["background_memory_extraction", "background_skill_suggestion", "memory_candidate_consolidation"])(
    "meters subscription calls for %s",
    async (utilityKind) => {
      const { run, service } = gateway();
      await GatewayService.prototype.createChatCompletion.call(service, { messages: [] }, { utilityKind });
      expect(run).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), undefined, {
        meterSubscriptions: true,
      });
    },
  );
});
