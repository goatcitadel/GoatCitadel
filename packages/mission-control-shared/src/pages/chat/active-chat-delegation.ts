import type {
  ChatDelegateRequest,
  ChatDelegateResponse,
  ChatDelegationRunStatus,
  ChatDelegationStepRecord,
  ChatDelegationStepStatus,
  DelegatedFilesystemScopePublicProjection,
} from "@goatcitadel/contracts";

export interface ActiveChatDelegationStep {
  stepId: string;
  runId?: string;
  role: string;
  label?: string;
  status: ChatDelegationStepStatus;
  index: number;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  summary?: string;
  output?: string;
  error?: string;
  failureGuidance?: string;
  degradedHandoffStepIds?: string[];
  durableRunId?: string;
  childSessionId?: string;
  childTurnId?: string;
  workResult?: ChatDelegationStepRecord["workResult"];
  scopeControl?: DelegatedFilesystemScopePublicProjection;
}

export interface ActiveChatDelegationRun {
  runId?: string;
  taskId?: string;
  executionPlanId?: string;
  attachedTurnId?: string | null;
  label: string;
  objective: string;
  mode: NonNullable<ChatDelegateRequest["mode"]>;
  status: ChatDelegationRunStatus;
  steps: ActiveChatDelegationStep[];
  stitchedOutput?: string;
  explorer?: ChatDelegateResponse["explorer"];
}
