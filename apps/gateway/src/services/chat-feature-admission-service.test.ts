import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WORKFLOW_SKILL_CAPTURE_MARKER,
  type CapabilityCatalogEntry,
  type ChatTurnFeatureReferences,
  type LoadedSkill,
  type SkillLifecycleRecord,
} from "@goatcitadel/contracts";
import { resolveCallableSkillSelection } from "./callable-skill-activation.js";
import { captureSkillContentIntegritySync } from "./skill-content-integrity.js";
import {
  renderAdmittedSkillInstructions,
  renderSkippedSkills,
  resolveChatFeatureAdmission,
  type ChatFeatureAdmissionHost,
} from "./chat-feature-admission-service.js";
import type { ActiveTurnAdmission } from "./chat-turn-types.js";
import { fingerprintChatProviderFallbackRoute } from "./chat-provider-fallback-admission.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function harness(content = "# Reports\n\nRead source evidence and summarize the findings.\n") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-feature-skill-"));
  roots.push(dir);
  await fs.writeFile(path.join(dir, "SKILL.md"), content);
  return skillHarness("reports", dir, content);
}

function skillHarness(name: string, dir: string, content: string) {
  const manifest = captureSkillContentIntegritySync(dir);
  const skill: LoadedSkill = {
    skillId: `bundled:${name}`,
    name,
    description: name === "reports" ? "Summarize research reports" : "Polish interface designs",
    source: "bundled",
    dir,
    declaredTools: [],
    requires: [],
    keywords: [name],
    instructionBody: content,
    mtime: "2026-10-11",
  };
  const lifecycle: SkillLifecycleRecord = {
    skillId: skill.skillId,
    category: "built_in",
    lifecycleState: "trusted",
    trustLabel: "bundled_trusted",
    provenance: {
      source: "bundled",
      contentIntegrity: {
        manifestVersion: manifest.manifestVersion,
        treeSha256: manifest.treeSha256,
        fileCount: manifest.fileCount,
        totalBytes: manifest.totalBytes,
        verified: true,
      },
    },
    createdAt: "2026-10-11",
    updatedAt: "2026-10-11",
  };
  const catalog: CapabilityCatalogEntry[] = [
    {
      capabilityId: `skill:${skill.skillId}`,
      skillId: skill.skillId,
      title: skill.name,
      summary: skill.description!,
      kind: "skill",
      category: "built_in",
      callable: true,
    },
  ];
  const bindings = new Map<string, { references: ChatTurnFeatureReferences; referenceSha256: string }>();
  const state = { enabled: true, confirmation: false, contextWindow: 32768 };
  const resolveSkills = vi.fn(async (text: string) => {
    const decision = resolveCallableSkillSelection(
      { request: { text }, loadedSkills: [skill], inspectableCatalog: catalog, callableCatalog: catalog },
      { mode: "ranked" },
    ).decision;
    if (state.confirmation)
      decision.selected.forEach((entry) => {
        entry.requiresConfirmation = true;
      });
    return decision;
  });
  const bindFeatureReferences = vi.fn(async (value: { admissionId: string; references: ChatTurnFeatureReferences }) => {
    const result = {
      references: structuredClone(value.references),
      referenceSha256: createHash("sha256").update(JSON.stringify(value.references)).digest("hex"),
    };
    bindings.set(value.admissionId, result);
    return result;
  });
  const host: ChatFeatureAdmissionHost = {
    storage: {
      agentTests: { findTurnSetup: async () => undefined },
      sessionMutationAdmissions: {
        findFeatureReferences: async ({ admissionId }: { admissionId: string }) => bindings.get(admissionId),
        bindFeatureReferences,
      },
    } as never,
    listToolNames: () => [],
    assertTurnAdmissionWrite: vi.fn(async () => undefined),
    isFeatureEnabled: async (flag) => flag === "chatSkillInstructionsV1Enabled" && state.enabled,
    getSkillSelectionMode: async () => "ranked",
    resolveSkills,
    listCallable: async () => catalog,
    listLifecycle: async () => [lifecycle],
    listLoadedSkills: async () => [skill],
    getModelContextWindow: () => state.contextWindow,
    routeFingerprint: () => "b".repeat(64),
  };
  return { host, bindings, resolveSkills, bindFeatureReferences, state, lifecycle, catalog, dir };
}

function admission(id = "admission"): ActiveTurnAdmission {
  return {
    identity: {
      admissionId: id,
      workspaceId: "workspace",
      sessionId: "session",
      sessionIncarnationId: "incarnation",
      turnId: id,
      aggregateRevision: 1,
      controllerGeneration: 1,
      materialSha256: "a".repeat(64),
    },
    admittedRequest: { content: "Use reports" },
    requestActor: { actorKind: "operator", actorId: "operator" },
    requestClaim: { runtimeOwnerId: "runtime", leaseRevision: 1 },
  };
}
function request(id = "admission", providerId = "local") {
  return {
    admission: admission(id),
    content: "Use reports",
    route: { effectiveProviderId: providerId, effectiveModel: "fixture" } as never,
  };
}

describe("fresh Chat provider route admission", () => {
  it.each([true, false])(
    "keeps the usable backup and full saved hash when explicit context is %s",
    async (explicitContextRequested) => {
      const { host } = await harness();
      const first = { providerId: "hosted", model: "known", allowLocalToCloud: true };
      const missing = { providerId: "hosted", model: "unknown-capacity", allowLocalToCloud: true };
      const savedPreferenceHash = "f".repeat(64);
      const llm = {
        getProviderRouteConfigFingerprint: (providerId: string, model: string) =>
          model === missing.model ? undefined : `${providerId}:${model}:config`,
      };
      host.isFeatureEnabled = async (flag) => flag === "chatProviderFallbackV1Enabled";
      host.routeFingerprint = (primary, fallback, preferenceSha256) =>
        fingerprintChatProviderFallbackRoute(llm, primary, fallback, preferenceSha256);
      const input = request();
      const binding = await resolveChatFeatureAdmission(host, {
        ...input,
        explicitContextRequested,
        route: {
          effectiveProviderId: "local",
          effectiveModel: "fixture",
          providerFallback: first,
          providerFallbacks: [first, missing],
          fallbackPreferenceSha256: savedPreferenceHash,
        } as typeof input.route,
      });
      const primary = { providerId: "local", model: "fixture" };
      expect(binding?.references.providerRoute).toEqual({
        primary,
        fallbacks: [first],
        fallbackPreferenceSha256: savedPreferenceHash,
        fingerprint: host.routeFingerprint(primary, [first], savedPreferenceHash),
      });
    },
  );
});

describe("fresh Chat feature skill admission", () => {
  async function designHarness() {
    const dir = path.resolve(import.meta.dirname, "../../../../skills/bundled/impeccable");
    const h = skillHarness("impeccable", dir, await fs.readFile(path.join(dir, "SKILL.md"), "utf8"));
    const content = "@skill impeccable polish the settings page";
    const req = { ...request(), content, admission: { ...admission(), admittedRequest: { content } } };
    return { h, req };
  }

  it.each([false, true])(
    "admits and replays the shipped design skill with workspace documents present=%s",
    async (present) => {
      const { h, req } = await designHarness();
      h.state.contextWindow = 131_072;
      const docs = { product: "Private product brief", design: "Use teal for navigation." };
      h.host.contextDocs = () => (docType) => ({ exists: present, content: present ? docs[docType] : "" });
      const binding = await resolveChatFeatureAdmission(h.host, req);
      const receipt = binding?.references.selectedSkills?.activatedSkills[0];
      expect(receipt?.skillId).toBe("bundled:impeccable");
      expect(binding!.references.selectedSkills!.instructionBudgetTokens).toBeLessThanOrEqual(
        h.state.contextWindow / 8,
      );
      expect(receipt?.contextDocuments).toEqual(
        present
          ? Object.entries(docs).map(([docType, text]) => ({
              docType,
              scope: "workspace",
              sha256: createHash("sha256").update(text).digest("hex"),
              bytes: Buffer.byteLength(text),
              truncated: false,
            }))
          : [],
      );
      expect(JSON.stringify(binding)).not.toContain(docs.product);
      expect(JSON.stringify(binding)).not.toContain(docs.design);
      const replay = await resolveChatFeatureAdmission(h.host, {
        ...req,
        expectedReferenceSha256: binding!.referenceSha256,
      });
      expect(h.resolveSkills).toHaveBeenCalledTimes(1);
      expect(h.bindFeatureReferences).toHaveBeenCalledTimes(1);
      const render = () => renderAdmittedSkillInstructions(h.host, replay!.references, "workspace");
      const original = await render();
      expect(original).toContain(present ? docs.design : "No workspace PRODUCT.md or DESIGN.md exists yet");
      h.host.contextDocs = () => () => ({ exists: true, content: "Updated after admission" });
      if (present) await expect(render()).rejects.toThrow(/PRODUCT.md changed/);
      else await expect(render()).resolves.toBe(original);
    },
  );

  it("keeps the model share and the ordinary skill ceiling even when design instructions need more room", async () => {
    const { h: design, req } = await designHarness();
    design.host.contextDocs = () => () => ({ exists: false, content: "" });
    await expect(resolveChatFeatureAdmission(design.host, req)).rejects.toThrow(/4096-token instruction budget/);
    expect(design.bindFeatureReferences).not.toHaveBeenCalled();

    const ordinary = await harness("# Reports\n" + "Read source evidence. ".repeat(600));
    ordinary.state.contextWindow = 131_072;
    await expect(resolveChatFeatureAdmission(ordinary.host, request())).rejects.toThrow(
      /4096-token instruction budget/,
    );
    expect(ordinary.bindFeatureReferences).not.toHaveBeenCalled();
  });

  it.each(["local", "hosted"])(
    "selects exact skill bytes for %s without a whole capability profile and reuses receipts",
    async (providerId) => {
      const h = await harness();
      const binding = await resolveChatFeatureAdmission(h.host, request("one", providerId));
      expect(binding?.references.selectedSkills).toMatchObject({
        selectionMode: "ranked",
        instructionBudgetTokens: 4096,
      });
      expect(binding?.references.selectedSkills?.activatedSkills).toHaveLength(1);
      expect(binding?.references.providerRoute).toEqual({
        primary: { providerId, model: "fixture" },
        fingerprint: "b".repeat(64),
      });
      expect(await renderAdmittedSkillInstructions(h.host, binding!.references, "workspace")).toContain(
        "Read source evidence",
      );
      expect(await resolveChatFeatureAdmission(h.host, request("one", providerId))).toEqual(binding);
      expect(h.resolveSkills).toHaveBeenCalledTimes(1);
      const fresh = await resolveChatFeatureAdmission(h.host, request("two", providerId));
      expect(fresh?.references.selectedSkills?.activatedSkills).toEqual(
        binding?.references.selectedSkills?.activatedSkills,
      );
      expect(h.resolveSkills).toHaveBeenCalledTimes(2);
    },
  );

  it("passes the limits a request arrived with to skill selection, and tells the model what it went without", async () => {
    const h = await harness();
    const agentCeiling = { version: 1, layers: [{ source: "agent:lead@1", skills: [] }] };
    const req = request();
    req.admission.admittedRequest = { content: "Use reports", policyContext: { agentCeiling } } as never;
    const decision = await h.resolveSkills("Use reports");
    decision.selected.splice(0);
    decision.blocked.push({ skill: "reports", reason: "skill_not_in_agent_list" });
    h.resolveSkills.mockResolvedValueOnce(decision);
    const binding = await resolveChatFeatureAdmission(h.host, req);
    expect(h.resolveSkills).toHaveBeenLastCalledWith("Use reports", "workspace", "session", {
      ceiling: agentCeiling,
      alwaysSkills: [],
    });
    expect(binding?.references.skippedSkills).toEqual([{ skill: "reports", reason: "not_in_agent_list" }]);
    expect(renderSkippedSkills(binding!.references)).toContain('"reports"');
    expect(renderSkippedSkills({ version: "chat.turn.feature-references.v1" })).toBeUndefined();
  });

  it("replays admitted evidence without recomputing selection and rejects hash disagreement", async () => {
    const h = await harness();
    const req = request();
    const binding = await resolveChatFeatureAdmission(h.host, req);
    h.resolveSkills.mockImplementation(async () => {
      throw new Error("replay must not select");
    });
    const replay = {
      ...req,
      admission: { ...req.admission, durableClaim: { durableRunId: "run", leaseOwnerId: "worker", attemptCount: 1 } },
      expectedReferenceSha256: binding!.referenceSha256,
    };
    expect(await resolveChatFeatureAdmission(h.host, replay)).toEqual(binding);
    await expect(
      resolveChatFeatureAdmission(h.host, { ...replay, expectedReferenceSha256: "b".repeat(64) }),
    ).rejects.toThrow(/admitted hash/);
  });

  it("keeps historical replay without feature evidence free of newly enabled skill selection", async () => {
    const h = await harness();
    const req = request();
    const result = await resolveChatFeatureAdmission(h.host, {
      ...req,
      admission: {
        ...req.admission,
        durableClaim: { durableRunId: "old-run", leaseOwnerId: "worker", attemptCount: 2 },
      },
    });
    expect(result).toBeUndefined();
    expect(h.resolveSkills).not.toHaveBeenCalled();
    expect(h.bindFeatureReferences).not.toHaveBeenCalled();
  });

  it("refuses new feature bindings without verifiable routing", async () => {
    const h = await harness();
    h.host.routeFingerprint = () => undefined;
    await expect(resolveChatFeatureAdmission(h.host, request())).rejects.toThrow(
      /context size of .+llm-model-metadata/,
    );
    await expect(resolveChatFeatureAdmission(h.host, { ...request(), route: undefined })).rejects.toThrow(
      /explicit provider route/,
    );
    expect(h.bindFeatureReferences).not.toHaveBeenCalled();
  });

  it.each(["empty", "disabled", "confirmation"])(
    "skips receipt catalog reads for %s selections and still admits the route",
    async (selection) => {
      const h = await harness();
      const decision = await h.resolveSkills("Use reports");
      expect(decision.selected).toHaveLength(1);
      if (selection === "empty") decision.selected.splice(0);
      if (selection === "disabled") decision.selected[0]!.state = "disabled";
      if (selection === "confirmation") decision.selected[0]!.requiresConfirmation = true;
      h.resolveSkills.mockResolvedValueOnce(decision);
      const callable = vi.spyOn(h.host, "listCallable");
      const lifecycle = vi.spyOn(h.host, "listLifecycle");
      const binding = await resolveChatFeatureAdmission(h.host, { ...request(), explicitContextRequested: true });
      expect(binding?.references.selectedSkills).toBeUndefined();
      expect(binding?.references.providerRoute?.primary).toEqual({ providerId: "local", model: "fixture" });
      expect(h.bindFeatureReferences).toHaveBeenCalledTimes(1);
      expect(callable).not.toHaveBeenCalled();
      expect(lifecycle).not.toHaveBeenCalled();
    },
  );

  it("keeps rollout-off and first-use confirmation from injecting instructions", async () => {
    const h = await harness();
    h.state.enabled = false;
    expect(await resolveChatFeatureAdmission(h.host, request("off"))).toBeUndefined();
    expect(h.resolveSkills).not.toHaveBeenCalled();
    h.state.enabled = true;
    h.state.confirmation = true;
    expect(await resolveChatFeatureAdmission(h.host, request("confirmation"))).toBeUndefined();
    expect(h.bindFeatureReferences).not.toHaveBeenCalled();
  });

  it("rejects changed, revoked, disabled and newly noncallable skill evidence before rendering", async () => {
    const h = await harness();
    const binding = (await resolveChatFeatureAdmission(h.host, request()))!;
    h.state.enabled = false;
    await expect(renderAdmittedSkillInstructions(h.host, binding.references, "workspace")).rejects.toThrow(/disabled/);
    h.state.enabled = true;
    h.lifecycle.lifecycleState = "revoked";
    await expect(renderAdmittedSkillInstructions(h.host, binding.references, "workspace")).rejects.toThrow(
      /exact-byte lifecycle/,
    );
    h.lifecycle.lifecycleState = "trusted";
    await fs.writeFile(path.join(h.dir, "SKILL.md"), "changed instructions");
    await expect(renderAdmittedSkillInstructions(h.host, binding.references, "workspace")).rejects.toThrow(
      /exact-byte lifecycle/,
    );
    h.catalog.splice(0);
    await expect(renderAdmittedSkillInstructions(h.host, binding.references, "workspace")).rejects.toThrow(
      /no longer callable/,
    );
  });

  it("fails oversized explicit instructions before immutable admission without partial truncation", async () => {
    const h = await harness("# Reports\n" + "Read source evidence. ".repeat(400));
    h.state.contextWindow = 2048;
    await expect(resolveChatFeatureAdmission(h.host, request())).rejects.toThrow(/instruction budget/);
    expect(h.bindFeatureReferences).not.toHaveBeenCalled();
  });

  it("continues the turn without automatically matched skills that exceed the instruction budget", async () => {
    const h = await harness("# Reports\n" + "Read source evidence. ".repeat(400));
    h.state.contextWindow = 2048;
    const req = request("automatic");
    const content = "Can you summarize these reports for me?";
    const binding = await resolveChatFeatureAdmission(h.host, {
      ...req,
      admission: { ...req.admission, admittedRequest: { content } },
      content,
    });
    expect(h.resolveSkills).toHaveBeenCalledTimes(1);
    expect(binding?.references.selectedSkills).toBeUndefined();

    // The same message admits the automatic match when it fits the budget.
    h.state.contextWindow = 131_072;
    const fitting = await resolveChatFeatureAdmission(h.host, {
      ...request("automatic-fits"),
      admission: { ...admission("automatic-fits"), admittedRequest: { content } },
      content,
    });
    expect(fitting?.references.selectedSkills?.activatedSkills.map((skill) => skill.reasons)).toEqual([
      ["metadata_ranked"],
    ]);
  });

  it("keeps the matched skills that fit when another match is too large", async () => {
    const large = await harness("# Reports\n" + "Read source evidence. ".repeat(1_200));
    const smallDir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-feature-skill-"));
    roots.push(smallDir);
    const body = "# Budgets\n\nCheck the totals.\n";
    await fs.writeFile(path.join(smallDir, "SKILL.md"), body);
    const small = skillHarness("budgets", smallDir, body);
    const content = "Can you compare reports and budgets for me?";
    const [first, second] = [await large.resolveSkills("reports"), await small.resolveSkills("budgets")];
    const host: ChatFeatureAdmissionHost = {
      ...large.host,
      getModelContextWindow: () => 131_072,
      resolveSkills: async () => ({
        ...first,
        selected: [...first.selected, ...second.selected],
        reasons: { ...first.reasons, ...second.reasons },
      }),
      listCallable: async () => [...large.catalog, ...small.catalog],
      listLifecycle: async () => [large.lifecycle, small.lifecycle],
      listLoadedSkills: async () => [
        ...(await large.host.listLoadedSkills()),
        ...(await small.host.listLoadedSkills()),
      ],
    };
    const binding = await resolveChatFeatureAdmission(host, {
      ...request("partial"),
      admission: { ...admission("partial"), admittedRequest: { content } },
      content,
    });
    const selected = binding?.references.selectedSkills;
    expect(first.selected).toHaveLength(1);
    expect(selected?.activatedSkills.map((skill) => skill.skillId)).toEqual(["bundled:budgets"]);
    expect(selected?.trustedSkills.map((skill) => skill.skillId)).toEqual(["bundled:budgets"]);
  });

  it("does not admit governed skills from quoted evidence in a skill capture draft", async () => {
    const h = await harness("# Reports\n" + "Read source evidence. ".repeat(1_200));
    const evidence = "Use @skill reports to summarize the supplied reports.";
    const capture = request("capture");
    const content = `${WORKFLOW_SKILL_CAPTURE_MARKER}{}\n\n<workflow_evidence>\n${evidence}\n</workflow_evidence>`;
    const draft = await resolveChatFeatureAdmission(h.host, {
      ...capture,
      admission: { ...capture.admission, admittedRequest: { content } },
      content,
    });
    expect(draft?.references.selectedSkills).toBeUndefined();
    expect(h.resolveSkills).not.toHaveBeenCalled();
    expect(h.bindFeatureReferences).not.toHaveBeenCalled();

    await expect(
      resolveChatFeatureAdmission(h.host, { ...request("normal"), content: evidence }),
    ).rejects.toMatchObject({
      failureClass: "skill_instruction_budget_exceeded",
      details: { maxTokens: 4_096 },
    });
  });
});

describe("fresh Chat model council admission", () => {
  async function councilHarness(enabled: boolean) {
    const h = await harness();
    h.host.isFeatureEnabled = async (flag) => flag === "chatModelCouncilV1Enabled" && enabled;
    return h;
  }
  function councilRequest(id: string) {
    const req = request(id);
    return {
      ...req,
      admission: { ...req.admission, admittedRequest: { content: "Use reports", modelCouncil: { enabled: true } } },
    };
  }

  it("records the admitted council request with a pinned route only when chatModelCouncilV1Enabled is on", async () => {
    expect(
      await resolveChatFeatureAdmission((await councilHarness(false)).host, councilRequest("off")),
    ).toBeUndefined();
    const binding = await resolveChatFeatureAdmission((await councilHarness(true)).host, councilRequest("on"));
    expect(binding?.references.modelCouncil).toEqual({ version: "chat.model-council.admission.v1" });
    expect(binding?.references.providerRoute?.primary).toEqual({ providerId: "local", model: "fixture" });
  });

  it("requires a provider route for a council admission", async () => {
    const h = await councilHarness(true);
    await expect(
      resolveChatFeatureAdmission(h.host, { ...councilRequest("routeless"), route: undefined }),
    ).rejects.toThrow(/explicit provider route/);
  });
});

describe("fresh Chat Work Passport admission", () => {
  const passport = {
    passportId: "passport-1",
    schemaVersion: "work.passport.v1" as const,
    classificationMode: "deterministic_local_v1" as const,
    baseline: { configured: false, primaryDomains: [] },
    taskSignals: [],
    boundary: "generic_or_unclear" as const,
    consequence: "low" as const,
    review: { posture: "self_check" as const, reason: "Low consequence.", requirements: ["Check facts."] },
    evidenceRequirements: ["Check material facts."],
    actionPosture: "explore" as const,
    limitations: ["Local heuristic."],
    operatorCorrectionAllowed: true as const,
  };
  async function passportHarness(enabled: boolean) {
    const h = await harness();
    const classifyWorkPassport = vi.fn(async () => structuredClone(passport));
    h.host.classifyWorkPassport = classifyWorkPassport;
    h.host.isFeatureEnabled = async (flag) => flag === "chatWorkPassportV1Enabled" && enabled;
    return { ...h, classifyWorkPassport };
  }

  it("computes a passport only when chatWorkPassportV1Enabled is on", async () => {
    const off = await passportHarness(false);
    expect(await resolveChatFeatureAdmission(off.host, request("off"))).toBeUndefined();
    expect(off.classifyWorkPassport).not.toHaveBeenCalled();
    const on = await passportHarness(true);
    const binding = await resolveChatFeatureAdmission(on.host, request("on"));
    expect(on.classifyWorkPassport).toHaveBeenCalledWith("workspace", "Use reports");
    expect(binding?.references.workPassport).toEqual(passport);
    expect(binding?.references.providerRoute?.primary).toEqual({ providerId: "local", model: "fixture" });
  });

  it("reuses the admitted passport on durable replay", async () => {
    const h = await passportHarness(true);
    const req = request("replay");
    const binding = await resolveChatFeatureAdmission(h.host, req);
    h.classifyWorkPassport.mockImplementation(async () => {
      throw new Error("replay must not reclassify");
    });
    const replay = await resolveChatFeatureAdmission(h.host, {
      ...req,
      admission: { ...req.admission, durableClaim: { durableRunId: "run", leaseOwnerId: "worker", attemptCount: 1 } },
      expectedReferenceSha256: binding!.referenceSha256,
    });
    expect(replay?.references.workPassport).toEqual(passport);
  });

  it("binds a passport-only admission without a route", async () => {
    const h = await passportHarness(true);
    const binding = await resolveChatFeatureAdmission(h.host, { ...request("routeless"), route: undefined });
    expect(binding?.references.workPassport).toEqual(passport);
    expect(binding?.references.providerRoute).toBeUndefined();
    h.host.routeFingerprint = () => undefined;
    const unverifiable = await resolveChatFeatureAdmission(h.host, request("unverifiable"));
    expect(unverifiable?.references.providerRoute).toBeUndefined();
  });
});

describe("fresh Chat workspace snapshot admission", () => {
  const snapshot = {
    schemaVersion: "chat.workspace-snapshot.v1" as const,
    snapshotId: "chat-workspace-snapshot-1",
    requestId: "snapshot-request-1",
    workspaceId: "workspace",
    project: { projectId: "project-1", projectRevision: 3 },
    status: "captured" as const,
    pathBinding: {
      verificationId: "verification-1",
      fingerprintSha256: "c".repeat(64),
      gitIdentitySha256: "d".repeat(64),
    },
    git: { headSha: "e".repeat(40), branch: "main", trackedChangeCount: 1, untrackedChangeCount: 0, dirty: true },
    capturedAt: "2026-10-19T00:00:00.000Z",
    snapshotHash: "f".repeat(64),
  };
  async function snapshotHarness(enabled: boolean) {
    const h = await harness();
    const captureWorkspaceSnapshot = vi.fn(async () => structuredClone(snapshot));
    h.host.captureWorkspaceSnapshot = captureWorkspaceSnapshot;
    h.host.isFeatureEnabled = async (flag) => flag === "chatWorkspaceSnapshotV1Enabled" && enabled;
    return { ...h, captureWorkspaceSnapshot };
  }
  function snapshotRequest(id: string) {
    const req = request(id);
    return {
      ...req,
      admission: {
        ...req.admission,
        admittedRequest: {
          content: "Use reports",
          workspaceSnapshot: { capture: true as const, requestId: "snapshot-request-1" },
        },
      },
    };
  }

  it("captures one turn-scoped snapshot only when chatWorkspaceSnapshotV1Enabled is on", async () => {
    const off = await snapshotHarness(false);
    expect(await resolveChatFeatureAdmission(off.host, snapshotRequest("off"))).toBeUndefined();
    expect(off.captureWorkspaceSnapshot).not.toHaveBeenCalled();
    const on = await snapshotHarness(true);
    const binding = await resolveChatFeatureAdmission(on.host, snapshotRequest("on"));
    expect(on.captureWorkspaceSnapshot).toHaveBeenCalledWith({
      sessionId: "session",
      turnId: "on",
      workspaceId: "workspace",
      request: { capture: true, requestId: "snapshot-request-1" },
    });
    expect(binding?.references.workspaceSnapshot).toEqual(snapshot);
  });

  it("reuses the admitted snapshot on durable replay and never recaptures", async () => {
    const h = await snapshotHarness(true);
    const req = snapshotRequest("replay");
    const binding = await resolveChatFeatureAdmission(h.host, req);
    const replay = await resolveChatFeatureAdmission(h.host, {
      ...req,
      admission: { ...req.admission, durableClaim: { durableRunId: "run", leaseOwnerId: "worker", attemptCount: 1 } },
      expectedReferenceSha256: binding!.referenceSha256,
    });
    expect(replay?.references.workspaceSnapshot).toEqual(snapshot);
    expect(h.captureWorkspaceSnapshot).toHaveBeenCalledOnce();
  });

  it("binds without a route and refuses a snapshot from another workspace", async () => {
    const h = await snapshotHarness(true);
    const routeless = await resolveChatFeatureAdmission(h.host, { ...snapshotRequest("routeless"), route: undefined });
    expect(routeless?.references.providerRoute).toBeUndefined();
    h.captureWorkspaceSnapshot.mockResolvedValue({ ...structuredClone(snapshot), workspaceId: "other" });
    await expect(resolveChatFeatureAdmission(h.host, snapshotRequest("foreign"))).rejects.toThrow(
      /does not match the admitted turn/,
    );
  });
});
