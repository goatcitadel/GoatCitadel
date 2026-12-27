import type { SkillActivationDecision, SkillListItem } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { ChatFeatureAdmissionHost } from "../chat-feature-admission-service.js";
import type { DailySpendingLimit } from "../daily-spending-limit.js";
import type { LlmService } from "../llm-service.js";
import { SkillTestModel } from "./skill-test-model.js";
import { SkillTestService } from "./skill-test-service.js";

export interface SkillTestsInputs {
  storage: AsyncStorage;
  llmService: LlmService;
  dailySpending: Pick<DailySpendingLimit, "readStopFor">;
  /** What Chat itself reads to put a skill's instructions in front of a message. */
  chat: ChatFeatureAdmissionHost;
  /** The list behind the Skills tab. */
  skills: { listSkills(effectiveSkills: "ALL", workspaceId: string): Promise<SkillListItem[]> };
  /** Chat's choice of skills, without counting it as a use of them. */
  selectSkills(
    message: { text: string; explicitSkills: string[] },
    workspaceId: string,
  ): Promise<SkillActivationDecision>;
}

export function composeSkillTests(inputs: SkillTestsInputs): SkillTestService {
  const { storage, llmService, dailySpending, chat, skills, selectSkills } = inputs;
  return new SkillTestService({
    settings: storage.systemSettings,
    skills: {
      ...chat,
      // Also one that the workspace's choices leave out: the page says that this is why its tests can't run.
      listSkills: (workspaceId) => skills.listSkills("ALL", workspaceId),
      selectNamedSkill: (skillId, workspaceId) => selectSkills({ text: "", explicitSkills: [skillId] }, workspaceId),
    },
    model: new SkillTestModel(llmService, storage, (providerId, model) => dailySpending.readStopFor(providerId, model)),
  });
}
