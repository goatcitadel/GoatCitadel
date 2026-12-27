import {
  DEVICE_ACCESS_APPROVAL_KIND,
  redactStructuredSecrets,
  type ApprovalExplanation,
  type ApprovalRequest,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import type { ApprovalExplainerConfig } from "../config.js";
import { LlmService } from "./llm-service.js";
import { preferredEffort } from "./llm-preferred-effort.js";
import { preferredTemperature } from "./llm-preferred-temperature.js";
import { isAuthoritativeModelUsageAccountingError } from "@goatcitadel/gateway-core";
import { createUtilityModelUsageAttribution } from "./utility-model-usage-attribution.js";
import { runBoundedUtilityModelCall } from "./utility-model-call.js";

export interface ApprovalExplainerRealtimePayload {
  approvalId: string;
  status: "completed" | "failed";
  providerId?: string;
  model?: string;
  error?: string;
}

export class ApprovalExplainerService {
  public constructor(
    private readonly storage: Storage,
    private readonly llmService: LlmService,
    private readonly config: ApprovalExplainerConfig,
    private readonly publishRealtime: (payload: ApprovalExplainerRealtimePayload) => Promise<void>,
  ) {}

  public shouldExplain(approval: ApprovalRequest): boolean {
    if (!this.config.enabled || this.config.mode !== "async") {
      return false;
    }
    // The device chose its own name, and behind a proxy the address is this computer's: a model would repeat both as
    // fact above the decision. The review states them itself, with what is not checked.
    if (approval.kind === DEVICE_ACCESS_APPROVAL_KIND) {
      return false;
    }
    if (approval.explanationStatus === "pending" || approval.explanationStatus === "completed") {
      return false;
    }

    const minRiskScore = riskScore(this.config.minRiskLevel);
    return riskScore(approval.riskLevel) >= minRiskScore;
  }

  public async explainApproval(approval: ApprovalRequest): Promise<void> {
    if (!this.shouldExplain(approval)) {
      return;
    }

    const markedPending = await this.storage.approvals.markExplanationPending(approval.approvalId);
    if (!markedPending) {
      return;
    }
    await this.storage.approvalEvents.append({
      approvalId: approval.approvalId,
      eventType: "explanation_requested",
      actorId: "system",
      payload: {
        kind: approval.kind,
        riskLevel: approval.riskLevel,
      },
    });

    // Set once the explanation is stored: a later event or realtime failure must not mark it failed.
    const saved = { done: false };
    try {
      // Inside the try, so a failed write is recorded as failed instead of staying pending.
      const planExplanation = changePlanExplanation(approval);
      if (planExplanation) {
        await this.recordExplanation(approval.approvalId, planExplanation, { source: "change_plan" }, saved);
        await this.publishRealtime({ approvalId: approval.approvalId, status: "completed" });
        return;
      }
      const runtime = this.llmService.getRuntimeConfig();
      const providerId = this.config.providerId ?? runtime.activeProviderId;
      const model = this.config.model ?? runtime.activeModel;
      const apiStyle = this.llmService.resolveExecutionApiStyle(providerId, model);

      const promptPayload = buildPromptPayload(approval, this.config.maxPayloadChars);
      const request: ChatCompletionRequest = {
        providerId,
        model,
        messages: [
          {
            role: "system",
            content:
              "You explain technical approval requests for non-technical operators. " +
              "Use plain English and avoid jargon. Return strict JSON only.",
          },
          {
            role: "user",
            content:
              "Summarize this approval request for a layperson. " +
              "Return JSON with keys: summary, riskExplanation, saferAlternative.\n\n" +
              promptPayload,
          },
        ],
        ...preferredEffort("low"),
        max_tokens: 350,
      };

      if (apiStyle !== "openai-codex-responses") {
        Object.assign(request, preferredTemperature(0.2));
        request.response_format = { type: "json_object" };
      }

      const attribution = createUtilityModelUsageAttribution({
        operationId: `approval:${encodeURIComponent(approval.approvalId)}:explanation`,
        utilityKind: "approval_explanation",
        requestedProviderId: providerId,
        requestedModelId: model,
        lineage: {
          workspaceId: approval.linkage?.workspaceId,
          sessionId: approval.linkage?.sessionId,
          turnId: approval.linkage?.turnId,
          durableRunId: approval.linkage?.durableRunId,
          taskId: approval.linkage?.taskId,
          agentId: "approval-explainer",
        },
      });
      const response = await runBoundedUtilityModelCall({
        timeoutMs: this.config.timeoutMs,
        timeoutMessage: "approval explainer timed out",
        start: (signal) => this.llmService.chatCompletions({ ...request, signal }, attribution),
      });

      const parsed = parseExplanationResponse(response);
      const explanation: ApprovalExplanation = {
        summary: parsed.summary,
        riskExplanation: parsed.riskExplanation,
        saferAlternative: parsed.saferAlternative,
        generatedAt: new Date().toISOString(),
        providerId,
        model,
      };

      await this.recordExplanation(approval.approvalId, explanation, { providerId, model }, saved);

      await this.publishRealtime({
        approvalId: approval.approvalId,
        status: "completed",
        providerId,
        model,
      });
    } catch (error) {
      // A stored explanation stays completed; the caller reports the later failure.
      if (saved.done || isAuthoritativeModelUsageAccountingError(error)) {
        throw error;
      }
      const message = truncate((error as Error).message, 500);
      await this.storage.approvals.setExplanationFailed(approval.approvalId, message);
      await this.storage.approvalEvents.append({
        approvalId: approval.approvalId,
        eventType: "explanation_failed",
        actorId: "system",
        payload: {
          error: message,
        },
      });
      await this.publishRealtime({
        approvalId: approval.approvalId,
        status: "failed",
        error: message,
      });
    }
  }

  private async recordExplanation(
    approvalId: string,
    explanation: ApprovalExplanation,
    eventPayload: Record<string, unknown>,
    saved: { done: boolean },
  ): Promise<void> {
    await this.storage.approvals.setExplanation(approvalId, explanation);
    saved.done = true;
    await this.storage.approvalEvents.append({
      approvalId,
      eventType: "explanation_generated",
      actorId: "system",
      payload: eventPayload,
    });
  }
}

/**
 * A change plan already describes its effect in the owner's words, so its approval explains itself from them. A model
 * shown only the flag key and hashes guessed at what a switch does and how to undo it (#496).
 */
function changePlanExplanation(approval: ApprovalRequest): ApprovalExplanation | undefined {
  if (approval.kind !== "change_plan_effect") return undefined;
  const preview = approval.preview ?? {};
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const summary = text(preview.summary);
  const impact = text(preview.impact);
  if (!summary || !impact) return undefined;
  return { summary, riskExplanation: impact, generatedAt: new Date().toISOString() };
}

function riskScore(value: ApprovalRequest["riskLevel"] | ApprovalExplainerConfig["minRiskLevel"]): number {
  if (value === "safe") return 0;
  if (value === "caution") return 1;
  if (value === "danger") return 2;
  if (value === "nuclear") return 3;
  return 0;
}

function buildPromptPayload(approval: ApprovalRequest, maxPayloadChars: number): string {
  const redacted = redactStructuredSecrets({
    approvalId: approval.approvalId,
    kind: approval.kind,
    riskLevel: approval.riskLevel,
    preview: approval.preview,
    payload: approval.payload,
  }).value;

  const serialized = JSON.stringify(redacted, null, 2);
  return truncate(serialized, maxPayloadChars);
}

function parseExplanationResponse(response: ChatCompletionResponse): {
  summary: string;
  riskExplanation: string;
  saferAlternative?: string;
} {
  const content = extractMessageContent(response);
  if (!content) {
    throw new Error("approval explainer returned empty content");
  }

  const parsed = parseJsonObject(content);
  const summary = asNonEmptyString(parsed.summary, "summary");
  const riskExplanation = asNonEmptyString(parsed.riskExplanation, "riskExplanation");
  const saferAlternative = asOptionalString(parsed.saferAlternative);

  return {
    summary: truncate(summary, 1200),
    riskExplanation: truncate(riskExplanation, 1200),
    saferAlternative: saferAlternative ? truncate(saferAlternative, 1200) : undefined,
  };
}

function extractMessageContent(response: ChatCompletionResponse): string {
  const choice = response.choices?.[0];
  const message = choice?.message;
  if (!message) {
    return "";
  }

  const raw = message.content;
  if (typeof raw === "string") {
    return raw;
  }

  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === "string") {
          return text;
        }
        return JSON.stringify(part);
      })
      .join("\n");
  }

  return "";
}

function parseJsonObject(content: string): Record<string, unknown> {
  try {
    return JSON.parse(content) as Record<string, unknown>;
  } catch {
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new Error("approval explainer returned non-JSON content");
    }
    return JSON.parse(match[0]) as Record<string, unknown>;
  }
}

function asNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`approval explainer missing required field: ${fieldName}`);
  }
  return value.trim();
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, maxLength)}...`;
}
