/**
 * Runtime-decision trace recorders for chat turn preparation.
 *
 * Emits best-effort decision-trace records (chat_turn_prepared, memory_context)
 * describing how a turn was assembled. Extracted verbatim from
 * chat-turn-prep-service.ts to keep that module under the max-lines budget;
 * behavior is unchanged.
 */

import type { AgentReference, RuntimeDecisionTraceAppendInput } from "@goatcitadel/contracts";
import {
  resolvePreparedTurnMode,
  type ChatTurnPrepHost,
  type PreparedAgentChatTurn,
} from "./chat-turn-prep-service.js";
import { executionProfileFromNormalizationProfile } from "./chat-turn-execution-profile.js";

export async function recordPreparedTurnDecisions(
  host: ChatTurnPrepHost,
  prepared: PreparedAgentChatTurn,
  input: {
    projectId?: string;
    missingRequiredProjectBinding: boolean;
    guidanceFileCount: number;
    threadKnowledgeCitationCount: number;
  },
): Promise<void> {
  if (!host.recordRuntimeDecision) {
    return;
  }
  const mode = resolvePreparedTurnMode(prepared);
  const webMode = prepared.normalized.webMode ?? prepared.prefs.webMode;
  const memoryMode = prepared.normalized.memoryMode ?? prepared.prefs.memoryMode;
  const executionProfile = executionProfileFromNormalizationProfile(prepared.normalized.normalizationProfile);
  if (prepared.promptPreparation) {
    const metrics = prepared.promptPreparation;
    await safeRecordRuntimeDecision(host, {
      kind: "chat_turn_prepared",
      scope: { workspaceId: prepared.workspaceId, sessionId: prepared.session.sessionId, turnId: prepared.turnId },
      selected: "Prompt preparation measured",
      rationale:
        "Hashes and estimates describe prepared Chat history before completion-time memory and hooks, without retaining its text.",
      signals: [
        { source: "context", key: "preparation_ms", value: metrics.durationMs },
        ...Object.entries(metrics.stages ?? {}).map(([stage, value]) => ({
          source: "context" as const,
          key: `preparation_${stage}_ms`,
          value,
        })),
        { source: "context", key: "prompt_sha256", value: metrics.promptSha256 },
        { source: "context", key: "estimated_prompt_tokens", value: metrics.estimatedTokens },
        { source: "context", key: "system_block_hashes", value: metrics.systemBlockHashes.join(",").slice(0, 1000) },
        {
          source: "capability",
          key: "feature_reference_sha256",
          value: prepared.featureAdmission?.referenceSha256 ?? "none",
        },
        ...agentSignals(prepared.featureAdmission?.references.agent),
        {
          source: "capability",
          key: "activated_skill_count",
          value: prepared.featureAdmission?.references.selectedSkills?.activatedSkills.length ?? 0,
        },
      ],
    });
  }
  await safeRecordRuntimeDecision(host, {
    kind: "chat_turn_prepared",
    scope: {
      citadelId: prepared.citadelId,
      workspaceId: prepared.workspaceId,
      sessionId: prepared.session.sessionId,
      turnId: prepared.turnId,
    },
    selected: `${mode} turn prepared`,
    rationale:
      "Gateway normalized operator preferences, branch lineage, model-router hints, guidance, and context before dispatch.",
    alternatives: [
      {
        label: "Code execution posture",
        outcome: input.missingRequiredProjectBinding ? "blocked" : "deferred",
        reasonNotChosen: input.missingRequiredProjectBinding
          ? "Code mode requires a bound project before execution-heavy work."
          : "Execution posture is governed later by tool, approval, and policy checks.",
        blockedBy: input.missingRequiredProjectBinding ? "missing_project_binding" : undefined,
      },
    ],
    signals: [
      { source: "operator_pref", key: "mode", value: mode, weight: "strong" },
      { source: "operator_pref", key: "web_mode", value: webMode, weight: "informational" },
      { source: "operator_pref", key: "memory_mode", value: memoryMode, weight: "informational" },
      { source: "operator_pref", key: "thinking_level", value: prepared.prefs.thinkingLevel, weight: "informational" },
      { source: "routing", key: "execution_profile", value: executionProfile, weight: "strong" },
      { source: "routing", key: "tool_autonomy", value: prepared.effectiveToolAutonomy, weight: "strong" },
      {
        source: "model_router",
        key: "route",
        value: prepared.modelRouterDecision.route,
        weight: prepared.modelRouterDecision.requiresTools ? "strong" : "informational",
      },
      {
        source: "model_router",
        key: "confidence_score",
        value: prepared.modelRouterDecision.confidenceScore,
        weight: "informational",
      },
      {
        source: "context",
        key: "project_bound",
        value: Boolean(input.projectId),
        weight: input.missingRequiredProjectBinding ? "blocking" : "informational",
      },
    ],
    evidenceRefs: [{ refType: "turn", refId: prepared.turnId }],
  });
  await safeRecordRuntimeDecision(host, {
    kind: "memory_context",
    scope: {
      citadelId: prepared.citadelId,
      workspaceId: prepared.workspaceId,
      sessionId: prepared.session.sessionId,
      turnId: prepared.turnId,
    },
    selected: memoryMode === "off" ? "Skip learned memory context" : "Compose scoped runtime context",
    rationale:
      memoryMode === "off"
        ? "Memory mode was off for this turn; runtime guidance and direct conversation context still applied."
        : "Gateway assembled retrieval posture, thread knowledge citations, and runtime guidance for prompt construction.",
    signals: [
      { source: "memory", key: "memory_mode", value: memoryMode, weight: memoryMode === "off" ? "strong" : "weak" },
      { source: "memory", key: "l0_used", value: prepared.retrievalTrace.l0Used, weight: "informational" },
      { source: "memory", key: "l1_used", value: prepared.retrievalTrace.l1Used, weight: "informational" },
      { source: "memory", key: "l2_used", value: prepared.retrievalTrace.l2Used, weight: "informational" },
      {
        source: "context",
        key: "thread_knowledge_citations",
        value: input.threadKnowledgeCitationCount,
        weight: "informational",
      },
      { source: "context", key: "guidance_file_count", value: input.guidanceFileCount, weight: "informational" },
    ],
    evidenceRefs: [{ refType: "turn", refId: prepared.turnId }],
  });
}

async function safeRecordRuntimeDecision(
  host: ChatTurnPrepHost,
  input: RuntimeDecisionTraceAppendInput,
): Promise<void> {
  try {
    await host.recordRuntimeDecision?.(input);
  } catch {
    // Best-effort decision tracing is non-fatal and must not block turn preparation.
  }
}

function agentSignals(agent: AgentReference | undefined): NonNullable<RuntimeDecisionTraceAppendInput["signals"]> {
  if (!agent) return [];
  return [
    { source: "operator_pref", key: "agent_id", value: agent.agentId, weight: "strong" },
    { source: "operator_pref", key: "agent_revision", value: agent.revision, weight: "strong" },
  ];
}
