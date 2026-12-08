import type { ApprovalResolveInput } from "@goatcitadel/contracts";
import { vi, type Mock } from "vitest";
import { CapabilitySystemService } from "./capability-system-service.js";
import { LearnedSkillAutoActivationService } from "./learned-skill-auto-activation-service.js";
import type { backgroundDraft, learnedCorrection } from "./learned-skill.test-support.js";

export type LearnedSkillFixture =
  | Awaited<ReturnType<typeof backgroundDraft>>
  | Awaited<ReturnType<typeof learnedCorrection>>;

/** The real candidate owner over real storage. Resolving an approval applies its effect, as the Gateway does. */
export function activationFor(f: LearnedSkillFixture) {
  const unused = () => {
    throw new Error("not used here");
  };
  const capabilities = new CapabilitySystemService({
    rootDir: f.root,
    runtimeConfig: {
      candidateRoot: "candidates",
      codeModeArtifactRoot: "code-mode",
      tempRoot: "temp",
      codeModeSandbox: { mode: "best_effort_host", required: true, bestEffortHostEnabled: false },
      codeModeDockerBackend: { enabled: false },
      codeModeAiderAdapter: { enabled: false },
    } as ConstructorParameters<typeof CapabilitySystemService>[0]["runtimeConfig"],
    storage: f.deps.storage as never,
    readFeatureFlags: async () => ({ codeModeV1Enabled: false }),
    listToolCatalog: () => [],
    listSwitchedOffToolNames: () => new Set(),
    listLoadedSkills: () => [],
    readSkillStates: async () => new Map(),
    invokeTool: unused,
    createApproval: unused,
    resolveApproval: unused,
    publishRealtime: async () => undefined,
    readPolicySnapshot: async () => ({}),
  });
  const resolveApproval: Mock<(approvalId: string, input: ApprovalResolveInput) => Promise<unknown>> = vi.fn(
    async (approvalId, input) => {
      const approval = f.storage.approvals.resolve(approvalId, input);
      if (approval.status === "approved") await capabilities.executeApprovedCapabilityLifecycleMutation({ approvalId });
      return { approval };
    },
  );
  const uses: Record<string, { pinned?: boolean; lastUsedAt?: string }> = {};
  const settings = { enabled: true, autonomyOff: false, profile: "local" };
  const onError: Mock<(candidateId: string, error: unknown) => void> = vi.fn();
  const create = () =>
    new LearnedSkillAutoActivationService({
      ...f.deps,
      capabilities,
      resolveApproval,
      readSkillUse: async () => uses,
      readFeatureFlags: async () => ({
        learnedSkillsAutoActivateV1Enabled: settings.enabled,
        autonomyV1Disabled: settings.autonomyOff,
      }),
      deploymentProfile: () => settings.profile,
      onError,
    });
  const state = () => f.storage.candidateSkillVersions.get(f.version.versionId).lifecycleState;
  const revision = () => f.storage.skillAggregateRevisions.get("candidate_skill", f.version.candidateId)!.revision;
  const approvals = () => f.storage.approvals.list(undefined, 50);
  return {
    capabilities,
    service: create(),
    create,
    resolveApproval,
    settings,
    uses,
    onError,
    state,
    revision,
    approvals,
  };
}
