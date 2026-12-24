import { describe, expect, it } from "vitest";
import type { ChangePlanRecord } from "@goatcitadel/contracts";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";
import { settingsApprovalOwnerBinding, type SettingsApprovalOwner } from "./settings-approval-owner";

const setup = () => awaitingLlamaApproval(llamaPlanFixture());
function fixture(owner: SettingsApprovalOwner): ChangePlanRecord {
  const base = setup();
  if (owner === "llama-setup") return base;
  if (owner === "gateway-auth" || owner === "managed-runtime" || owner === "tool-approval" || owner === "budget-mode") {
    const change =
      owner === "gateway-auth"
        ? { operation: "gateway_auth_configuration" as const, mode: "token" as const, allowLoopbackBypass: false }
        : owner === "managed-runtime"
          ? { operation: "llama_cpp_configuration" as const, config: { alias: "Reviewed alias" } }
          : owner === "tool-approval"
            ? { operation: "tool_approval_mode" as const, mode: "approve_risky" as const }
            : { operation: "budget_mode" as const, mode: "saver" as const };
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: { kind: "runtime_configuration", change },
      target: { ...base.target, resourceId: change.operation },
    };
  }
  if (owner === "public-web-address")
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: {
        kind: "runtime_configuration",
        change: {
          operation: "public_web_address_configuration",
          config: { publicWebAddress: "https://goat.example.com" },
        },
      },
      target: { ...base.target, resourceId: "public_web_address_configuration" },
    };
  if (owner === "browser-errand-approvals")
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: {
        kind: "runtime_configuration",
        change: { operation: "browser_errand_approval_conversation", config: { approvalSessionId: "session-own-dm" } },
      },
      target: { ...base.target, resourceId: "browser_errand_approval_conversation" },
    };
  if (owner === "claude-cli-tool-bridge")
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: {
        kind: "runtime_configuration",
        change: { operation: "feature_flag", flag: "claudeCliToolBridgeEnabled", enabled: true },
      },
      target: { ...base.target, resourceId: "feature:claudeCliToolBridgeEnabled" },
    };
  if (owner === "claude-cli-warm-continuation")
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: {
        kind: "runtime_configuration",
        change: { operation: "feature_flag", flag: "claudeCliWarmContinuationEnabled", enabled: true },
      },
      target: { ...base.target, resourceId: "feature:claudeCliWarmContinuationEnabled" },
    };
  if (owner === "chat-thinking-stream")
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: {
        kind: "runtime_configuration",
        change: { operation: "feature_flag", flag: "chatThinkingStreamV1Enabled", enabled: true },
      },
      target: { ...base.target, resourceId: "feature:chatThinkingStreamV1Enabled" },
    };
  if (owner === "automatic-repairs")
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: {
        kind: "runtime_configuration",
        change: { operation: "feature_flag", flag: "runtimeRepairSweepV1Enabled", enabled: true },
      },
      target: { ...base.target, resourceId: "feature:runtimeRepairSweepV1Enabled" },
    };
  if (owner === "first-run-features")
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: {
        kind: "runtime_configuration",
        change: {
          operation: "feature_flags",
          flags: { voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: true },
        },
      },
      target: { ...base.target, resourceId: "feature_flags" },
    };
  if (owner === "feature-switch")
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: {
        kind: "runtime_configuration",
        change: { operation: "feature_flag", flag: "memoryLifecycleAdminV1Enabled", enabled: true },
      },
      target: { ...base.target, resourceId: "feature:memoryLifecycleAdminV1Enabled" },
    };
  if (owner === "filesystem-write-access")
    return {
      ...base,
      origin: { surface: "settings", workspaceId: "default" },
      request: {
        kind: "runtime_configuration",
        change: { operation: "tool_global_access", toolName: "fs.delete", posture: "available" },
      },
      target: { ...base.target, resourceId: "tool_global_access:fs.delete" },
    };
  if (owner === "provider-routing")
    return {
      ...base,
      kind: "installation_default_model",
      scope: "installation",
      origin: { surface: "settings", workspaceId: "default" },
      adapter: { adapterId: "model-selection", version: 1 },
      request: { kind: "installation_default_model", providerId: "openai", model: "reviewed-model" },
      target: { ownerId: "runtime_settings", resourceId: "llm_defaults", expectedRevision: 8 },
    };
  return {
    ...base,
    kind: "provider_connection",
    scope: "provider",
    origin: { surface: "settings", workspaceId: owner === "guided-model" ? "workspace-a" : "default" },
    adapter: { adapterId: "provider-connection", version: 5 },
    request: { kind: "provider_connection", providerId: "openai", credentialAction: "remove_api_key" },
    target: { ownerId: "provider_connection", resourceId: "openai", expectedRevision: 8 },
  };
}
const owners: SettingsApprovalOwner[] = [
  "gateway-auth",
  "llama-setup",
  "managed-runtime",
  "provider-routing",
  "provider-management",
  "guided-model",
  "tool-approval",
  "budget-mode",
  "filesystem-write-access",
  "claude-cli-tool-bridge",
  "claude-cli-warm-continuation",
  "chat-thinking-stream",
  "automatic-repairs",
  "feature-switch",
  "first-run-features",
  "public-web-address",
  "browser-errand-approvals",
];

describe("native Settings exact approval owner binding", () => {
  it("binds a Features switch plan only for a listed flag", () => {
    const plan = fixture("feature-switch");
    expect(settingsApprovalOwnerBinding(plan, "feature-switch", "workspace-a")?.href).toContain("approvalId=");
    const foreign: ChangePlanRecord = {
      ...plan,
      request: {
        kind: "runtime_configuration",
        change: { operation: "feature_flag", flag: "productSourceEvolutionV1Enabled", enabled: true },
      },
      target: { ...plan.target, resourceId: "feature:productSourceEvolutionV1Enabled" },
    };
    expect(settingsApprovalOwnerBinding(foreign, "feature-switch", "workspace-a")).toBeNull();
  });

  it("binds a first-run plan only over first-run switches", () => {
    const plan = fixture("first-run-features");
    expect(settingsApprovalOwnerBinding(plan, "first-run-features", "workspace-a")?.href).toContain("approvalId=");
    const foreign: ChangePlanRecord = {
      ...plan,
      request: {
        kind: "runtime_configuration",
        change: {
          operation: "feature_flags",
          flags: { voiceTalkLoopV1Enabled: false, productSourceEvolutionV1Enabled: true },
        },
      },
    };
    expect(settingsApprovalOwnerBinding(foreign, "first-run-features", "workspace-a")).toBeNull();
  });

  it("binds first run's memory search choice, with features or alone, but never another memory search setting", () => {
    const plan = fixture("first-run-features");
    const bound = (change: Record<string, unknown>, resourceId: string) =>
      settingsApprovalOwnerBinding(
        {
          ...plan,
          request: { kind: "runtime_configuration", change },
          target: { ...plan.target, resourceId },
        } as ChangePlanRecord,
        "first-run-features",
        "workspace-a",
      );
    const alone = "memory_embeddings_configuration";
    const features = { operation: "feature_flags", flags: { voiceTalkLoopV1Enabled: false }, memorySearch: "local" };
    expect(bound(features, "feature_flags")).not.toBeNull();
    expect(bound({ operation: alone, config: { provider: "off" } }, alone)).not.toBeNull();
    const local = { provider: "local", model: "nomic-embed-text-v1.5-q8_0" };
    expect(bound({ operation: alone, config: local }, alone)).not.toBeNull();
    expect(bound({ operation: alone, config: { ...local, url: "http://127.0.0.1:1/embedding" } }, alone)).toBeNull();
    const remote = { provider: "remote", url: "https://e.example/v1/embeddings", dimensions: 8, remoteOptIn: true };
    expect(bound({ operation: alone, config: remote }, alone)).toBeNull();
  });

  it.each(owners)("accepts %s's actual owner namespace and exact Inbox query selection", (owner) => {
    const plan = fixture(owner);
    const id = "approval /?# exact";
    if (plan.requiredAction?.kind !== "approval") throw new Error("approval fixture missing");
    const reviewed = { ...plan, approvalRefs: [id], requiredAction: { ...plan.requiredAction, approvalId: id } };
    expect(settingsApprovalOwnerBinding(reviewed, owner, "workspace-a")?.href).toBe(
      "/inbox?" + new URLSearchParams({ workspaceId: plan.origin.workspaceId, approvalId: id }),
    );
  });
  it.each(owners)("withholds foreign, malformed, terminal or superseded %s evidence", (owner) => {
    const plan = fixture(owner);
    const changed: ChangePlanRecord[] = [
      { ...plan, origin: { ...plan.origin, workspaceId: "foreign" } },
      { ...plan, origin: { ...plan.origin, sessionId: "foreign-session" } },
      { ...plan, origin: { ...plan.origin, turnId: "foreign-turn" } },
      { ...plan, status: "completed", requiredAction: undefined },
      { ...plan, phase: "validation" },
      { ...plan, revision: 0 },
      { ...plan, approvalRefs: [] },
      { ...plan, target: { ...plan.target, resourceId: "foreign-target" } },
    ];
    for (const value of changed) expect(settingsApprovalOwnerBinding(value, owner, "workspace-a")).toBeNull();
    expect(
      settingsApprovalOwnerBinding(plan, owner, "workspace-a", { ...plan, revision: plan.revision + 1 }),
    ).toBeNull();
    expect(settingsApprovalOwnerBinding(plan, owner, "workspace-a", { ...plan, planId: "other-plan" })).toBeNull();
    expect(settingsApprovalOwnerBinding(plan, owner, "workspace-a", { ...plan, requiredAction: undefined })).toBeNull();
  });
  it("rejects a plan for another feature flag", () => {
    const plan = fixture("claude-cli-tool-bridge");
    const foreign: ChangePlanRecord = {
      ...plan,
      request: {
        kind: "runtime_configuration",
        change: { operation: "feature_flag", flag: "productSourceEvolutionV1Enabled", enabled: true },
      },
    };
    expect(settingsApprovalOwnerBinding(foreign, "claude-cli-tool-bridge", "workspace-a")).toBeNull();
  });
  it("keeps the two Claude Code CLI flags apart", () => {
    const bridge = fixture("claude-cli-tool-bridge");
    const warm = fixture("claude-cli-warm-continuation");
    expect(settingsApprovalOwnerBinding(bridge, "claude-cli-warm-continuation", "workspace-a")).toBeNull();
    expect(settingsApprovalOwnerBinding(warm, "claude-cli-tool-bridge", "workspace-a")).toBeNull();
  });
  it("keeps the automatic repairs flag apart from the other Settings flags", () => {
    const repairs = fixture("automatic-repairs");
    expect(settingsApprovalOwnerBinding(repairs, "chat-thinking-stream", "workspace-a")).toBeNull();
    expect(
      settingsApprovalOwnerBinding(fixture("chat-thinking-stream"), "automatic-repairs", "workspace-a"),
    ).toBeNull();
  });
  it("keeps the model reasoning flag apart from the other Settings flags", () => {
    const thinking = fixture("chat-thinking-stream");
    expect(settingsApprovalOwnerBinding(thinking, "claude-cli-warm-continuation", "workspace-a")).toBeNull();
    expect(
      settingsApprovalOwnerBinding(fixture("claude-cli-tool-bridge"), "chat-thinking-stream", "workspace-a"),
    ).toBeNull();
  });
  it.each([
    "tool-approval",
    "budget-mode",
    "filesystem-write-access",
    "claude-cli-tool-bridge",
    "claude-cli-warm-continuation",
    "chat-thinking-stream",
    "public-web-address",
    "browser-errand-approvals",
  ] as const)("rejects another runtime operation for %s even with the expected target", (owner) => {
    const plan = fixture(owner);
    const foreign: ChangePlanRecord = {
      ...plan,
      request: { kind: "runtime_configuration", change: { operation: "network_allowlist", entries: ["127.0.0.1"] } },
    };
    expect(settingsApprovalOwnerBinding(foreign, owner, "workspace-a")).toBeNull();
  });
  it("distinguishes installation profile/key custody from explicitly workspace-owned Codex OAuth", () => {
    const base = fixture("provider-management");
    const plan: ChangePlanRecord = {
      ...base,
      origin: { surface: "settings", workspaceId: "workspace-a" },
      request: { kind: "provider_connection", providerId: "openai-codex", credentialAction: "replace_oauth" },
      target: { ...base.target, resourceId: "openai-codex" },
    };
    expect(settingsApprovalOwnerBinding(plan, "provider-management", "workspace-a")).not.toBeNull();
    expect(settingsApprovalOwnerBinding(plan, "provider-management", "workspace-b")).toBeNull();
    expect(
      settingsApprovalOwnerBinding(
        {
          ...plan,
          request: {
            ...plan.request,
            kind: "provider_connection",
            providerId: "openai-codex",
            profile: { label: "A profile mutation" },
          },
        },
        "provider-management",
        "workspace-a",
      ),
    ).toBeNull();
  });
  it("keeps GuidedModelSetup's explicit workspace origin for its installation-default model plan", () => {
    const plan: ChangePlanRecord = {
      ...fixture("provider-routing"),
      origin: { surface: "settings", workspaceId: "workspace-a" },
    };
    expect(settingsApprovalOwnerBinding(plan, "guided-model", "workspace-a")).not.toBeNull();
    expect(settingsApprovalOwnerBinding(plan, "guided-model", "workspace-b")).toBeNull();
    expect(settingsApprovalOwnerBinding(plan, "provider-routing", "workspace-a")).toBeNull();
    expect(settingsApprovalOwnerBinding(fixture("provider-routing"), "guided-model", "workspace-a")).toBeNull();
  });
  it("binds review identity to revision, nonce and exact immutable intent even if the approval ID is unchanged", () => {
    const plan = setup();
    if (plan.requiredAction?.kind !== "approval") throw new Error("approval fixture missing");
    const identity = settingsApprovalOwnerBinding(plan, "llama-setup", "workspace-a")!.identity;
    for (const changed of [
      { ...plan, revision: plan.revision + 1 },
      { ...plan, requiredAction: { ...plan.requiredAction, actionNonce: "new-nonce" } },
      { ...plan, intentHash: "new-intent" },
    ])
      expect(settingsApprovalOwnerBinding(changed, "llama-setup", "workspace-a")!.identity).not.toBe(identity);
  });
  it("retains independent run/session/query/hash while the validated record and workspace override stale targets", () => {
    const plan = fixture("provider-management");
    const context = {
      search:
        "?workspaceId=foreign&approvalId=old&runId=run%2Fone&sessionId=session%3Aone&source=settings&shell=classic&shellScope=visit",
      hash: "#connection-evidence",
    };
    const original = { ...context };
    const binding = settingsApprovalOwnerBinding(plan, "provider-management", "workspace-a", undefined, context)!;
    const target = new URL(binding.href, "http://cockpit.invalid");
    expect(target.pathname).toBe("/inbox");
    expect(target.searchParams.get("workspaceId")).toBe("default");
    expect(target.searchParams.getAll("approvalId")).toEqual([
      plan.requiredAction?.kind === "approval" ? plan.requiredAction.approvalId! : "",
    ]);
    expect(target.searchParams.get("runId")).toBe("run/one");
    expect(target.searchParams.get("sessionId")).toBe("session:one");
    expect(target.searchParams.get("source")).toBe("settings");
    expect(target.searchParams.has("shell")).toBe(false);
    expect(target.searchParams.has("shellScope")).toBe(false);
    expect(target.hash).toBe(context.hash);
    expect(context).toEqual(original);
    expect(binding.identity).toBe(settingsApprovalOwnerBinding(plan, "provider-management", "workspace-a")!.identity);
  });
});
