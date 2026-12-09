import type { TraceMemoryCandidateRecord } from "./memory.js";
export interface LearningUseLink {
  kind: "memory" | "skill";
  ref: string;
  sourceHash: string;
  state: "used_in_turn";
  href: string;
}
export interface LearningAppliedLink {
  kind: "memory" | "skill";
  ref: string;
  state: "saved_not_ready" | "recall_ready" | "superseded" | "forgotten" | "revoked" | "awaiting_apply" | "unknown";
  href: string;
  sourceHash?: string;
}
export type LearningProposalLink =
  | { kind: "memory"; candidate: TraceMemoryCandidateRecord; href: string }
  | {
      kind: "skill";
      proposalId: string;
      candidateId: string;
      versionId?: string;
      sourceHash?: string;
      state: string;
      href: string;
    };
export interface TurnLearningReceipt {
  version: 1;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  proposals: LearningProposalLink[];
  applied: LearningAppliedLink[];
  usedSources: LearningUseLink[];
  jobs: { jobId: string; state: string; reason?: string; href: string }[];
  warnings: string[];
  truncated: boolean;
}

/** A skill learned in a chat, shown under the turn it came from. */
export interface ChatLearnedSkill {
  candidateId: string;
  versionId: string;
  revision: number;
  turnId: string;
  name: string;
  state: "switched_on_automatically" | "switched_on" | "off" | "undone" | "archived";
  /** Why it is in this state, in words for the operator. */
  reason?: string;
  /** False when it is off and no longer can be switched on. */
  canSwitchOn?: false;
  instructions: string;
}
export interface ChatLearnedSkillsResponse {
  items: ChatLearnedSkill[];
}
/** `waiting`: this install asks for the change to be approved separately. */
export type ChatLearnedSkillChange = { status: "done" } | { status: "waiting"; approvalId: string };
