import {
  canonicalJsonString,
  firstRunFeatureChoices,
  firstRunMemorySearchChoice,
  type ChangePlanRecord,
} from "@goatcitadel/contracts";
import { isFeatureSwitchFlag } from "./feature-switches";

const FIRST_RUN_FLAGS: ReadonlySet<string> = new Set(firstRunFeatureChoices().map((choice) => choice.flag));

export type SettingsApprovalOwner =
  | "gateway-auth"
  | "llama-setup"
  | "managed-runtime"
  | "provider-routing"
  | "provider-management"
  | "guided-model"
  | "tool-approval"
  | "daily-spending-limit"
  | "chat-reply-limits"
  | "automatic-background-budget"
  | "budget-mode"
  | "filesystem-write-access"
  | "claude-cli-tool-bridge"
  | "claude-cli-warm-continuation"
  | "chat-thinking-stream"
  | "automatic-repairs"
  | "settings-approval-skip"
  | "browser-errands"
  | "desktop-errands"
  | "shell-commands"
  | "browser-errand-approvals"
  | "feature-switch"
  | "first-run-features"
  | "firecrawl"
  | "search-engine-order"
  | "memory-search"
  | "public-web-address";
export type SettingsApprovalReceipt = Pick<ChangePlanRecord, "planId" | "revision" | "status" | "requiredAction">;

function identifier(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

/** Inspection eligibility only; this cannot approve or apply the referenced plan. */
export function settingsApprovalOwnerBinding(
  plan: ChangePlanRecord | null | undefined,
  owner: SettingsApprovalOwner,
  workspaceId: string,
  receipt?: SettingsApprovalReceipt,
  context?: { search: string; hash: string },
): { href: string; identity: string } | null {
  if (
    !plan ||
    plan.schemaVersion !== 1 ||
    !identifier(plan.planId) ||
    !identifier(plan.intentHash) ||
    !Number.isSafeInteger(plan.revision) ||
    plan.revision < 1 ||
    plan.status !== "awaiting_approval" ||
    plan.phase !== "authorization" ||
    plan.origin?.surface !== "settings" ||
    plan.origin.sessionId !== undefined ||
    plan.origin.turnId !== undefined ||
    !identifier(plan.origin.workspaceId) ||
    !identifier(workspaceId) ||
    !plan.target ||
    !plan.request ||
    !plan.adapter ||
    typeof plan.target.expectedRevision !== "number" ||
    !Number.isSafeInteger(plan.target.expectedRevision) ||
    plan.target.expectedRevision < 0
  )
    return null;
  const action = plan.requiredAction;
  if (
    action?.kind !== "approval" ||
    !identifier(action.approvalId) ||
    !identifier(action.actionId) ||
    !identifier(action.actionNonce) ||
    !["caution", "danger"].includes(action.risk) ||
    !Array.isArray(plan.approvalRefs) ||
    !plan.approvalRefs.includes(action.approvalId)
  )
    return null;
  if (
    receipt &&
    (receipt.planId !== plan.planId ||
      receipt.revision !== plan.revision ||
      receipt.status !== plan.status ||
      canonicalJsonString(receipt.requiredAction) !== canonicalJsonString(action))
  )
    return null;

  let expectedWorkspace = workspaceId;
  let matches: boolean;
  if (
    [
      "gateway-auth",
      "managed-runtime",
      "llama-setup",
      "tool-approval",
      "daily-spending-limit",
      "chat-reply-limits",
      "automatic-background-budget",
      "budget-mode",
      "firecrawl",
      "search-engine-order",
      "memory-search",
      "public-web-address",
      "browser-errand-approvals",
    ].includes(owner)
  ) {
    const operation =
      owner === "gateway-auth"
        ? "gateway_auth_configuration"
        : owner === "managed-runtime"
          ? "llama_cpp_configuration"
          : owner === "tool-approval"
            ? "tool_approval_mode"
            : owner === "daily-spending-limit"
              ? "daily_spending_limit"
              : owner === "chat-reply-limits"
                ? "chat_reply_limits"
                : owner === "automatic-background-budget"
                  ? "automatic_background_budget"
                  : owner === "budget-mode"
                    ? "budget_mode"
                    : owner === "firecrawl"
                      ? "web_firecrawl_configuration"
                      : owner === "search-engine-order"
                        ? "web_search_configuration"
                        : owner === "memory-search"
                          ? "memory_embeddings_configuration"
                          : owner === "public-web-address"
                            ? "public_web_address_configuration"
                            : owner === "browser-errand-approvals"
                              ? "browser_errand_approval_conversation"
                              : "llama_cpp_setup";
    expectedWorkspace = owner === "llama-setup" ? workspaceId : "default";
    matches =
      plan.kind === "runtime_configuration" &&
      plan.request.kind === "runtime_configuration" &&
      plan.request.change.operation === operation &&
      plan.target.ownerId === "runtime_settings" &&
      plan.target.resourceId === operation &&
      plan.adapter.adapterId === "runtime-configuration" &&
      plan.adapter.version === 2 &&
      plan.scope === "runtime";
  } else if (owner === "filesystem-write-access") {
    // One owner reviews both write-access operations; each plan names its own resource.
    expectedWorkspace = "default";
    const change = plan.request.kind === "runtime_configuration" ? plan.request.change : undefined;
    const resourceId =
      change?.operation === "operator_write_root"
        ? `operator_write_root:${change.preset ?? "path"}`
        : change?.operation === "tool_global_access"
          ? `tool_global_access:${change.toolName}`
          : undefined;
    matches =
      plan.kind === "runtime_configuration" &&
      resourceId !== undefined &&
      plan.target.ownerId === "runtime_settings" &&
      plan.target.resourceId === resourceId &&
      plan.adapter.adapterId === "runtime-configuration" &&
      plan.adapter.version === 2 &&
      plan.scope === "runtime";
  } else if (
    owner === "claude-cli-tool-bridge" ||
    owner === "claude-cli-warm-continuation" ||
    owner === "chat-thinking-stream" ||
    owner === "automatic-repairs" ||
    owner === "settings-approval-skip" ||
    owner === "browser-errands" ||
    owner === "desktop-errands" ||
    owner === "shell-commands"
  ) {
    // A registered rollout gate: the plan names this one flag, never another.
    const flag =
      owner === "claude-cli-tool-bridge"
        ? "claudeCliToolBridgeEnabled"
        : owner === "claude-cli-warm-continuation"
          ? "claudeCliWarmContinuationEnabled"
          : owner === "chat-thinking-stream"
            ? "chatThinkingStreamV1Enabled"
            : owner === "automatic-repairs"
              ? "runtimeRepairSweepV1Enabled"
              : owner === "browser-errands"
                ? "browserErrandsEnabled"
                : owner === "desktop-errands"
                  ? "desktopErrandsV1Enabled"
                  : owner === "shell-commands"
                    ? "shellCommandsInChatEnabled"
                    : "settingsApprovalSkipEnabled";
    expectedWorkspace = "default";
    matches =
      plan.kind === "runtime_configuration" &&
      plan.request.kind === "runtime_configuration" &&
      plan.request.change.operation === "feature_flag" &&
      plan.request.change.flag === flag &&
      plan.target.ownerId === "runtime_settings" &&
      plan.target.resourceId === `feature:${flag}` &&
      plan.adapter.adapterId === "runtime-configuration" &&
      plan.adapter.version === 2 &&
      plan.scope === "runtime";
  } else if (owner === "feature-switch") {
    // The Features section: any one of its listed flags, never another.
    expectedWorkspace = "default";
    const change = plan.request.kind === "runtime_configuration" ? plan.request.change : undefined;
    const flag = change?.operation === "feature_flag" ? change.flag : undefined;
    matches =
      plan.kind === "runtime_configuration" &&
      ((isFeatureSwitchFlag(flag) && plan.target.resourceId === `feature:${flag}`) ||
        (change?.operation === "feature_preference_review" &&
          plan.target.resourceId === "feature_preference_review")) &&
      plan.target.ownerId === "runtime_settings" &&
      plan.adapter.adapterId === "runtime-configuration" &&
      plan.adapter.version === 2 &&
      plan.scope === "runtime";
  } else if (owner === "first-run-features") {
    // First run's "Choose what's on": one plan over its own switches only, or one of them on its own. Its memory search
    // choice on its own is the Settings › Memory change, for the two settings this step can choose.
    expectedWorkspace = "default";
    const change = plan.request.kind === "runtime_configuration" ? plan.request.change : undefined;
    const flags =
      change?.operation === "feature_flags"
        ? Object.keys(change.flags)
        : change?.operation === "feature_flag"
          ? [change.flag]
          : [];
    const memorySearchAlone =
      change?.operation === "memory_embeddings_configuration" &&
      firstRunMemorySearchChoice(change.config) !== undefined;
    const resourceId =
      change?.operation === "feature_flag" ? `feature:${change.flag}` : (change?.operation ?? "feature_flags");
    matches =
      plan.kind === "runtime_configuration" &&
      (memorySearchAlone || flags.length > 0) &&
      flags.every((flag) => FIRST_RUN_FLAGS.has(flag)) &&
      plan.target.ownerId === "runtime_settings" &&
      plan.target.resourceId === resourceId &&
      plan.adapter.adapterId === "runtime-configuration" &&
      plan.adapter.version === 2 &&
      plan.scope === "runtime";
  } else if (owner === "provider-routing") {
    expectedWorkspace = "default";
    matches =
      plan.kind === "installation_default_model" &&
      plan.request.kind === "installation_default_model" &&
      plan.target.ownerId === "runtime_settings" &&
      plan.target.resourceId === "llm_defaults" &&
      plan.adapter.adapterId === "model-selection" &&
      plan.adapter.version === 1 &&
      plan.scope === "installation";
  } else if (owner === "provider-management") {
    matches =
      plan.kind === "provider_connection" &&
      plan.request.kind === "provider_connection" &&
      identifier(plan.request.providerId) &&
      plan.target.ownerId === "provider_connection" &&
      plan.target.resourceId === plan.request.providerId &&
      plan.adapter.adapterId === "provider-connection" &&
      plan.adapter.version === 5 &&
      plan.scope === "provider";
    if (plan.request.kind === "provider_connection") {
      // Compatibility profile/key mutations are installation-owned. Dedicated
      // Codex OAuth plans use the active workspace explicitly supplied by their owner.
      const workspaceOAuth =
        plan.request.providerId === "openai-codex" &&
        !plan.request.profile &&
        (!plan.request.credentialAction || ["replace_oauth", "remove_oauth"].includes(plan.request.credentialAction));
      expectedWorkspace = workspaceOAuth ? workspaceId : "default";
    }
  } else {
    matches =
      (plan.kind === "provider_connection" &&
        plan.request.kind === "provider_connection" &&
        identifier(plan.request.providerId) &&
        plan.target.ownerId === "provider_connection" &&
        plan.target.resourceId === plan.request.providerId &&
        plan.adapter.adapterId === "provider-connection" &&
        plan.adapter.version === 5 &&
        plan.scope === "provider") ||
      (plan.kind === "installation_default_model" &&
        plan.request.kind === "installation_default_model" &&
        plan.target.ownerId === "runtime_settings" &&
        plan.target.resourceId === "llm_defaults" &&
        plan.adapter.adapterId === "model-selection" &&
        plan.adapter.version === 1 &&
        plan.scope === "installation");
  }
  if (!matches || plan.origin.workspaceId !== expectedWorkspace) return null;
  const parameters = new URLSearchParams(context?.search);
  parameters.set("workspaceId", expectedWorkspace);
  parameters.set("approvalId", action.approvalId);
  parameters.delete("shell");
  parameters.delete("shellScope");
  return {
    href: `/inbox?${parameters}${context?.hash ?? ""}`,
    identity: canonicalJsonString({
      owner,
      workspaceId,
      planId: plan.planId,
      revision: plan.revision,
      origin: plan.origin,
      intentHash: plan.intentHash,
      target: plan.target,
      request: plan.request,
      adapter: plan.adapter,
      requiredAction: action,
    }),
  };
}
