import type {
  ChatLearnedFact,
  ChatLearnedFactAction,
  ChatLearnedFactsResponse,
  ChatLearnedSkill,
  ChatLearnedSkillChange,
  ChatLearnedSkillsResponse,
  TurnLearningReceipt,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";
export function fetchTurnLearningReceipt(sessionId: string, turnId: string, workspaceId: string) {
  return request<TurnLearningReceipt>(
    `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/learning-receipt?${new URLSearchParams({ workspaceId })}`,
  );
}

const learnedFacts = (sessionId: string) => `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/learned-facts`;

export function fetchChatLearnedFacts(sessionId: string, workspaceId: string) {
  return request<ChatLearnedFactsResponse>(`${learnedFacts(sessionId)}?${new URLSearchParams({ workspaceId })}`);
}

export function changeChatLearnedFact(
  scope: { sessionId: string; workspaceId: string },
  fact: Pick<ChatLearnedFact, "candidateId" | "revision">,
  action: ChatLearnedFactAction,
) {
  return request<{ status: "done" }>(
    `${learnedFacts(scope.sessionId)}/${encodeURIComponent(fact.candidateId)}/${action}`,
    { method: "POST", body: JSON.stringify({ workspaceId: scope.workspaceId, revision: fact.revision }) },
  );
}

const learnedSkills = (sessionId: string) => `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/learned-skills`;

export function fetchChatLearnedSkills(sessionId: string, workspaceId: string) {
  return request<ChatLearnedSkillsResponse>(`${learnedSkills(sessionId)}?${new URLSearchParams({ workspaceId })}`);
}

export function changeChatLearnedSkill(
  scope: { sessionId: string; workspaceId: string },
  skill: Pick<ChatLearnedSkill, "candidateId" | "versionId" | "revision">,
  action: "undo" | "switch-on",
) {
  return request<ChatLearnedSkillChange>(
    `${learnedSkills(scope.sessionId)}/${encodeURIComponent(skill.candidateId)}/${action}`,
    {
      method: "POST",
      body: JSON.stringify({
        workspaceId: scope.workspaceId,
        versionId: skill.versionId,
        expectedRevision: skill.revision,
      }),
    },
  );
}
