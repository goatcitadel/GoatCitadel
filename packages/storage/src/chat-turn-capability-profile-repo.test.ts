import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  MCP_REQUESTER_RESOLUTION_BINDING_VERSION,
  MCP_STATIC_TOOL_BINDING_VERSION,
  mcpStaticToolScopeHashMaterial,
  canonicalJsonString,
  mcpRequesterScopeHashMaterial,
  TOOL_EFFECT_CLASSIFICATION_VERSION,
  type CapabilityCatalogEntry,
  type CapabilityCatalogSnapshotRecord,
  type ChatTurnCapabilityProfileDraft,
  type ChatTurnCapabilityProfileRecord,
  type McpRequesterResolutionBindingMaterial,
  type McpStaticToolBindingMaterial,
  type ToolEffectPotentialRecord,
} from "@goatcitadel/contracts";
import {
  ChatTurnCapabilityProfileRepository,
  sealChatTurnCapabilityProfile,
  verifyChatTurnCapabilityProfile,
  verifyChatTurnCapabilityCatalogBinding,
  verifyChatTurnCapabilitySkillBindings,
  verifyCapabilityCatalogEntryUniqueness,
} from "./index.js";
import { CapabilityCatalogSnapshotRepository } from "./capability-catalog-snapshot-repo.js";
import { ChatSessionLifecycleRepository } from "./chat-session-lifecycle-repo.js";
import { SessionMutationAdmissionRepository } from "./session-mutation-admission-repo.js";
import { POSTGRES_MIGRATIONS } from "./postgres/migrations.js";
import { createRemoteWorkerPostgresTestScope } from "./remote-worker-test-fixtures.js";
import { PostgresSyncDatabaseClient } from "./postgres/sync.js";
import { createDatabase } from "./sqlite.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

function createStore() {
  const dbPath = tempDbs.path("goatcitadel-capability-profile");
  const db = tempDbs.open({ dbPath });
  return { db, repo: new ChatTurnCapabilityProfileRepository(db), dbPath };
}

function buildDraft(): ChatTurnCapabilityProfileDraft {
  return {
    profileId: "chat-capability-profile-turn-1",
    schemaVersion: "chat.turn.capability-profile.v1",
    identity: {
      turnId: "turn-1",
      sessionId: "session-1",
      workspaceId: "workspace-1",
      citadelId: "citadel-1",
      durableRunId: "run-1",
      operatorId: "operator-1",
      authActorId: "operator-1",
      authActorSource: "token",
    },
    source: { channel: "chat", account: "default" },
    catalog: {
      snapshotId: "snapshot-1",
      inspectableHash: "a".repeat(64),
      callableHash: "b".repeat(64),
      inspectableCount: 0,
      callableCount: 0,
    },
    selection: {
      contentHash: "c".repeat(64),
      requestedProviderId: "provider-1",
      requestedModel: "model-1",
      effectiveProviderId: "provider-1",
      effectiveModel: "model-1",
      allowedFallbacks: [],
      mode: "chat",
      webMode: "off",
      memory: {
        mode: "off",
        retrievalMode: "standard",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        contextManifestRef: `chat-memory-scope:${"d".repeat(64)}`,
        writeApprovalRequired: true,
      },
      thinkingLevel: "standard",
      speedMode: "standard",
      subagentPolicy: "auto_when_useful",
      toolAutonomy: "manual",
      tools: [],
      modelNameAllowMap: [],
      trustedSkills: [],
    },
    governance: {
      activeGrants: [],
      permission: {
        profileId: "safe",
        approvalMode: "approve_all",
        profileHash: "e".repeat(64),
      },
      policyDecisions: [],
      authReadiness: [
        { kind: "provider", ref: "provider-1", status: "ready", reasonCodes: [] },
        { kind: "channel", ref: "channel-binding-1", status: "ready", reasonCodes: [] },
      ],
      approval: {
        mode: "approve_all",
        selectedToolCount: 0,
        toolsRequiringApproval: [],
        approvalGranted: false,
      },
    },
    preflightFingerprint: "f".repeat(64),
    createdAt: "2026-07-13T00:00:00.000Z",
  };
}

function buildDraftWithProviderDefinition(
  providerDefinition: Record<string, unknown>,
  suffix: string,
  names: { canonicalName: string; modelName: string } = {
    canonicalName: "credential_probe",
    modelName: "credential_probe",
  },
): ChatTurnCapabilityProfileDraft {
  const draft = buildDraft();
  draft.profileId = `chat-capability-profile-${suffix}`;
  draft.identity.turnId = `turn-${suffix}`;
  const definitionHash = createHash("sha256").update(canonicalJsonString(providerDefinition)).digest("hex");
  draft.catalog.inspectableCount = 1;
  draft.catalog.callableCount = 1;
  draft.selection.tools = [
    {
      canonicalName: names.canonicalName,
      modelName: names.modelName,
      definitionHash,
      providerDefinition,
    },
  ];
  draft.selection.modelNameAllowMap = [{ modelName: names.modelName, canonicalName: names.canonicalName }];
  draft.governance.policyDecisions = [
    {
      toolName: names.canonicalName,
      allowed: true,
      requiresApproval: true,
      reasonCodes: ["approval_required"],
    },
  ];
  draft.governance.authReadiness.push({
    kind: "tool",
    ref: names.canonicalName,
    status: "unknown",
    reasonCodes: ["runtime_auth_check_required"],
  });
  draft.governance.approval.selectedToolCount = 1;
  draft.governance.approval.toolsRequiringApproval = [names.canonicalName];
  return draft;
}

function credentialToolDefinition(apiKeySchema: unknown): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "credential_probe",
      description: "Checks whether a provider credential is configured without persisting it.",
      parameters: {
        type: "object",
        properties: {
          apiKey: apiKeySchema,
        },
      },
    },
  };
}

function richPresentationToolDefinition(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "presentations_create",
      description: "Create a real PowerPoint deck with structured research evidence.",
      parameters: {
        type: "object",
        properties: {
          slides: {
            type: "array",
            items: {
              type: "object",
              properties: {
                bullets: {
                  type: "array",
                  items: {
                    oneOf: [
                      { type: "string" },
                      {
                        type: "object",
                        properties: {
                          text: { type: "string" },
                          claimKind: { type: "string", enum: ["fact", "analysis", "recommendation"] },
                          sourceIds: { type: "array", items: { type: "string" }, uniqueItems: true },
                        },
                        required: ["text"],
                      },
                    ],
                  },
                },
                table: {
                  type: "object",
                  properties: {
                    rows: {
                      type: "array",
                      items: {
                        type: "array",
                        items: {
                          oneOf: [
                            { type: "string" },
                            {
                              type: "object",
                              properties: {
                                text: { type: "string" },
                                sourceIds: { type: "array", items: { type: "string" }, uniqueItems: true },
                              },
                              required: ["text"],
                            },
                          ],
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          research: {
            type: "object",
            properties: {
              asOfDate: { type: "string" },
              methodology: { type: "array", items: { type: "string" } },
              competitors: { type: "array", items: { type: "string" } },
            },
          },
          sources: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                url: { type: "string", pattern: "^https://" },
                role: { type: "string", enum: ["official", "independent", "retailer", "marketplace"] },
              },
            },
          },
        },
        required: ["slides"],
      },
    },
  };
}

function maxJsonDepth(value: unknown, depth = 0): number {
  if (value === null || typeof value !== "object") return depth;
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  return children.reduce((maximum, child) => Math.max(maximum, maxJsonDepth(child, depth + 1)), depth);
}

function addRequesterMcpBinding(draft: ChatTurnCapabilityProfileDraft): void {
  const tool = draft.selection.tools[0]!;
  tool.canonicalName = "mcp.tenant-mcp.search";
  tool.runtimeOwner = { kind: "builtin", bindingHash: "1".repeat(64) };
  draft.selection.modelNameAllowMap[0]!.canonicalName = tool.canonicalName;
  draft.governance.policyDecisions[0]!.toolName = tool.canonicalName;
  draft.governance.authReadiness.at(-1)!.kind = "mcp";
  draft.governance.authReadiness.at(-1)!.ref = tool.canonicalName;
  draft.governance.approval.toolsRequiringApproval = [tool.canonicalName];
  const material: McpRequesterResolutionBindingMaterial = {
    schemaVersion: MCP_REQUESTER_RESOLUTION_BINDING_VERSION,
    mode: "requester_scoped",
    serverId: "tenant-mcp",
    toolName: tool.canonicalName,
    resolverId: "gateway.tenant-mcp",
    resolverVersion: "1.2.3",
    resolverConfigGeneration: 4,
    requesterScopeSha256: createHash("sha256")
      .update(
        canonicalJsonString(
          mcpRequesterScopeHashMaterial({
            profileId: draft.profileId,
            turnId: draft.identity.turnId,
            sessionId: draft.identity.sessionId,
            workspaceId: draft.identity.workspaceId,
            authActorId: draft.identity.authActorId!,
            authActorSource: draft.identity.authActorSource as "token",
          }),
        ),
      )
      .digest("hex"),
    serverConfigRevision: 7,
    serverConfigSha256: "3".repeat(64),
    transportPolicySha256: "4".repeat(64),
    callableCatalogSnapshotId: draft.catalog.snapshotId,
    callableCatalogSha256: draft.catalog.callableHash,
  };
  tool.mcpRequesterResolution = {
    ...material,
    bindingSha256: createHash("sha256").update(canonicalJsonString(material)).digest("hex"),
  };
}

function refreshRequesterBindingHash(draft: ChatTurnCapabilityProfileDraft): void {
  const binding = draft.selection.tools[0]!.mcpRequesterResolution!;
  const { bindingSha256: _prior, ...material } = binding;
  binding.bindingSha256 = createHash("sha256").update(canonicalJsonString(material)).digest("hex");
}

function addStaticMcpBinding(draft: ChatTurnCapabilityProfileDraft): void {
  addRequesterMcpBinding(draft);
  const tool = draft.selection.tools[0]!;
  tool.modelName = (tool.providerDefinition.function as { name: string }).name;
  draft.selection.modelNameAllowMap[0]!.modelName = tool.modelName;
  delete tool.mcpRequesterResolution;
  const material: McpStaticToolBindingMaterial = {
    schemaVersion: MCP_STATIC_TOOL_BINDING_VERSION,
    mode: "static",
    serverId: "tenant-mcp",
    nativeToolName: "search",
    toolName: tool.canonicalName,
    transport: "stdio",
    configurationBindingId: "28a39400-9059-4bda-a1fa-23c2ae2b3bc3",
    toolDefinitionSha256: tool.definitionHash,
    profileScopeSha256: createHash("sha256")
      .update(
        canonicalJsonString(
          mcpStaticToolScopeHashMaterial({
            profileId: draft.profileId,
            turnId: draft.identity.turnId,
            sessionId: draft.identity.sessionId,
            workspaceId: draft.identity.workspaceId,
            authActorId: draft.identity.authActorId!,
            authActorSource: "token",
          }),
        ),
      )
      .digest("hex"),
    callableCatalogSnapshotId: draft.catalog.snapshotId,
    callableCatalogSha256: draft.catalog.callableHash,
  };
  tool.mcpStaticBinding = {
    ...material,
    bindingSha256: createHash("sha256").update(canonicalJsonString(material)).digest("hex"),
  };
}

function refreshStaticBindingHash(draft: ChatTurnCapabilityProfileDraft): void {
  const binding = draft.selection.tools[0]!.mcpStaticBinding!;
  const { bindingSha256: _prior, ...material } = binding;
  binding.bindingSha256 = createHash("sha256").update(canonicalJsonString(material)).digest("hex");
}

type TestDatabase = ReturnType<typeof createDatabase>;

function seedFrozenSessionIncarnation(db: TestDatabase, profile: ChatTurnCapabilityProfileRecord) {
  const { workspaceId, sessionId, turnId } = profile.identity;
  new ChatSessionLifecycleRepository(db).initialize({
    workspaceId,
    sessionId,
    actorId: "operator-1",
    idempotencyKey: `lifecycle:init:${sessionId}`,
    correlationId: `correlation:init:${sessionId}`,
  });
  const admissions = new SessionMutationAdmissionRepository(db);
  const admitted = admissions.admit({
    workspaceId,
    sessionId,
    turnId,
    runtimeOwnerId: `runtime-${turnId}`,
    admissionKind: "turn_write",
    aggregateRevision: 1,
    controllerGeneration: 1,
    actorKind: "system",
    actorId: "system:test",
    operation: "chat.turn.execute",
    materialSha256: createHash("sha256").update(`material:${turnId}`).digest("hex"),
    idempotencyKey: `admission:${turnId}`,
    correlationId: `correlation:${turnId}`,
  }).admission;
  return { admissions, admitted };
}

// The profile-binding FK to chat_turn_capability_profiles is DEFERRABLE INITIALLY
// DEFERRED, so the incarnation binding and the profile row must commit in the same
// immediate transaction, mirroring how production seals a turn_write admission
// around every profile insert.
function createWithFrozenIncarnation(
  db: TestDatabase,
  repo: ChatTurnCapabilityProfileRepository,
  profile: ChatTurnCapabilityProfileRecord,
): ChatTurnCapabilityProfileRecord {
  const { admissions, admitted } = seedFrozenSessionIncarnation(db, profile);
  return db.transaction("immediate", () => {
    admissions.bindCapabilityProfile({
      admissionId: admitted.admissionId,
      workspaceId: admitted.workspaceId,
      sessionId: admitted.sessionId,
      sessionIncarnationId: admitted.sessionIncarnationId,
      turnId: admitted.turnId!,
      profileId: profile.profileId,
      profileHash: profile.hashes.profileHash,
      createdAt: profile.createdAt,
      requestRuntimeClaim: {
        runtimeOwnerId: admitted.runtimeOwnerId!,
        leaseRevision: admitted.runtimeLeaseRevision!,
      },
    });
    return repo.create(profile);
  });
}

function meshCatalogFixture(kind: "tool" | "mcp_server" = "tool") {
  const canonicalName = `mesh:node-a:${kind}:project.status`;
  const draft = buildDraftWithProviderDefinition(
    {
      type: "function",
      function: {
        name: "mesh_status",
        description: "Read an activated publication.",
        parameters: { type: "object" },
      },
    },
    `mesh-${kind}`,
    { canonicalName, modelName: "mesh_status" },
  );
  draft.identity.sessionId = `session-mesh-${kind}`;
  draft.identity.durableRunId = `run-mesh-${kind}`;
  draft.selection.memory.sessionId = draft.identity.sessionId;
  const tool = draft.selection.tools[0]!;
  tool.runtimeOwner = { kind: "builtin", bindingHash: "1".repeat(64) };
  tool.effectPotential = {
    version: TOOL_EFFECT_CLASSIFICATION_VERSION,
    potential: "unknown",
    sourceKind: "remote",
    reason: "remote_runtime_may_cross_boundary",
  };
  tool.meshPublication = {
    nodeId: "node-a",
    publisherGeneration: 3,
    manifestSha256: "d".repeat(64),
    entrySha256: "e".repeat(64),
    activationId: "mesh-activation-fixture",
    activationRevision: 2,
    publicationLeaseFencingToken: 5,
    permissionEnvelopeSha256: "a".repeat(64),
    effectPosture: "read_only",
    healthGeneration: 4,
  };
  const entry: CapabilityCatalogEntry = {
    capabilityId: canonicalName,
    kind: kind === "tool" ? "mesh_tool" : "mesh_mcp_server",
    category: "mesh_published",
    title: "Project status",
    summary: "Activated remote tool",
    callable: true,
    mesh: {
      nodeId: "node-a",
      admissionGeneration: 1,
      publisherGeneration: 3,
      manifestSha256: "d".repeat(64),
      entrySha256: "e".repeat(64),
      localId: "project.status",
      capabilityKind: kind,
      status: "active",
      reasons: ["activation_live"],
      effectPosture: "read_only",
      activation: {
        activationId: "mesh-activation-fixture",
        activationRevision: 2,
        approvalId: "fixture-activation-approval",
        revoked: false,
      },
    },
  };
  const snapshot: CapabilityCatalogSnapshotRecord = {
    snapshotId: `mesh-snapshot-${kind}`,
    inspectableEntries: [entry],
    callableEntries: [entry],
    createdAt: draft.createdAt,
  };
  const seal = () => {
    draft.catalog = {
      snapshotId: snapshot.snapshotId,
      inspectableHash: createHash("sha256").update(canonicalJsonString(snapshot.inspectableEntries)).digest("hex"),
      callableHash: createHash("sha256").update(canonicalJsonString(snapshot.callableEntries)).digest("hex"),
      inspectableCount: snapshot.inspectableEntries.length,
      callableCount: snapshot.callableEntries.length,
    };
    return sealChatTurnCapabilityProfile(draft);
  };
  return { draft, tool, entry, snapshot, seal };
}

describe("ChatTurnCapabilityProfileRepository", () => {
  for (const kind of ["tool", "mcp_server"] as const) {
    it(`persists and reopens an exact ${kind} mesh catalog binding on SQLite`, () => {
      const { db, repo, dbPath } = createStore();
      const f = meshCatalogFixture(kind);
      const profile = f.seal();
      verifyChatTurnCapabilityCatalogBinding(profile, f.snapshot);
      new CapabilityCatalogSnapshotRepository(db).create(f.snapshot);
      createWithFrozenIncarnation(db, repo, profile);
      db.close();
      const reopened = tempDbs.open({ dbPath });
      try {
        const stored = new ChatTurnCapabilityProfileRepository(reopened).get(profile.profileId);
        const catalog = new CapabilityCatalogSnapshotRepository(reopened).get(f.snapshot.snapshotId);
        assert.deepEqual(stored, profile);
        verifyChatTurnCapabilityCatalogBinding(stored, catalog);
      } finally {
        reopened.close();
      }
    });
  }

  it("rejects mesh/local alias collisions and mismatched publication identity or effect posture", () => {
    const mutations: Array<[string, (f: ReturnType<typeof meshCatalogFixture>) => void]> = [
      [
        "binding removed",
        (f) => {
          delete f.tool.meshPublication;
        },
      ],
      [
        "node",
        (f) => {
          f.tool.meshPublication!.nodeId = "another-node";
        },
      ],
      [
        "generation",
        (f) => {
          f.tool.meshPublication!.publisherGeneration += 1;
        },
      ],
      [
        "manifest",
        (f) => {
          f.tool.meshPublication!.manifestSha256 = "8".repeat(64);
        },
      ],
      [
        "entry",
        (f) => {
          f.tool.meshPublication!.entrySha256 = "8".repeat(64);
        },
      ],
      [
        "posture",
        (f) => {
          f.tool.meshPublication!.effectPosture = "write_local";
        },
      ],
      [
        "activation",
        (f) => {
          f.tool.meshPublication!.activationId = "another-activation";
        },
      ],
      [
        "activation revision",
        (f) => {
          f.tool.meshPublication!.activationRevision += 1;
        },
      ],
      [
        "revocation",
        (f) => {
          f.entry.mesh!.activation!.revoked = true;
        },
      ],
      [
        "inactive",
        (f) => {
          f.entry.mesh!.status = "review_required";
        },
      ],
      [
        "local id",
        (f) => {
          f.entry.mesh!.localId = "different-tool";
        },
      ],
      [
        "kind",
        (f) => {
          f.entry.mesh!.capabilityKind = "mcp_server";
        },
      ],
      [
        "category",
        (f) => {
          f.entry.category = "built_in";
        },
      ],
      [
        "alias",
        (f) => {
          f.entry.toolName = f.entry.capabilityId;
        },
      ],
      [
        "missing remote effect",
        (f) => {
          delete f.tool.effectPotential;
        },
      ],
      [
        "local catalog",
        (f) => {
          f.entry.kind = "tool";
          f.entry.toolName = f.entry.capabilityId;
        },
      ],
    ];
    for (const [label, mutate] of mutations) {
      const f = meshCatalogFixture();
      verifyChatTurnCapabilityCatalogBinding(f.seal(), f.snapshot);
      mutate(f);
      assert.throws(
        () => verifyChatTurnCapabilityCatalogBinding(f.seal(), f.snapshot),
        /mesh tool does not match/u,
        label,
      );
    }
    const f = meshCatalogFixture();
    const collision: CapabilityCatalogEntry = {
      capabilityId: "tool:local-alias",
      kind: "tool",
      category: "built_in",
      toolName: f.entry.capabilityId,
      title: "Local alias",
      summary: "Collision",
      callable: true,
    };
    for (const entries of [
      [f.entry, collision],
      [collision, f.entry],
    ]) {
      assert.throws(() => verifyCapabilityCatalogEntryUniqueness(entries), /tool-name collision/u);
    }
  });

  it(
    "persists exact mesh catalogs and profiles across PostgreSQL reopen",
    {
      skip: process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim()
        ? false
        : "Set GOATCITADEL_TEST_POSTGRES_URL for mesh profile proof.",
      timeout: 60_000,
    },
    async () => {
      const url = process.env.GOATCITADEL_TEST_POSTGRES_URL!.trim();
      const scope = await createRemoteWorkerPostgresTestScope(url, "mesh_catalog_binding");
      let reader: PostgresSyncDatabaseClient | undefined;
      try {
        const fixtures = [meshCatalogFixture("tool"), meshCatalogFixture("mcp_server")];
        for (const f of fixtures) {
          const profile = f.seal();
          new CapabilityCatalogSnapshotRepository(scope.db).create(f.snapshot);
          createWithFrozenIncarnation(scope.db, new ChatTurnCapabilityProfileRepository(scope.db), profile);
        }
        scope.db.close();
        const scopedUrl = new URL(url);
        scopedUrl.searchParams.set("options", `-csearch_path=${scope.schemaName}`);
        reader = new PostgresSyncDatabaseClient({
          connectionString: scopedUrl.toString(),
          database: decodeURIComponent(scopedUrl.pathname.slice(1)) || "postgres",
          pool: { max: 1, connectionTimeoutMs: 10_000 },
        });
        for (const f of fixtures) {
          const stored = new ChatTurnCapabilityProfileRepository(reader).get(f.draft.profileId);
          const catalog = new CapabilityCatalogSnapshotRepository(reader).get(f.snapshot.snapshotId);
          assert.deepEqual(stored, f.seal());
          verifyChatTurnCapabilityCatalogBinding(stored, catalog);
          f.tool.meshPublication!.entrySha256 = "8".repeat(64);
          assert.throws(() => verifyChatTurnCapabilityCatalogBinding(f.seal(), catalog), /mesh tool does not match/u);
        }
      } finally {
        reader?.close();
        await scope.teardown();
      }
    },
  );
  it("round-trips a sealed profile and exposes explicit legacy absence", () => {
    const { db, repo } = createStore();
    const profile = sealChatTurnCapabilityProfile(buildDraft());

    assert.deepEqual(createWithFrozenIncarnation(db, repo, profile), profile);
    assert.deepEqual(repo.get(profile.profileId), profile);
    assert.deepEqual(repo.findByTurn(profile.identity.turnId), profile);
    assert.deepEqual(repo.findByRun(profile.identity.durableRunId as string), profile);
    assert.deepEqual(repo.findScopeByTurn(profile.identity.turnId), {
      profileId: profile.profileId,
      turnId: profile.identity.turnId,
      sessionId: profile.identity.sessionId,
      workspaceId: profile.identity.workspaceId,
      durableRunId: profile.identity.durableRunId,
      operatorId: profile.identity.operatorId,
      authActorId: profile.identity.authActorId,
      profileHash: profile.hashes.profileHash,
    });
    assert.deepEqual(repo.inspectByTurn("legacy-turn"), { state: "legacy_missing" });
    db.close();
  });

  it("round-trips profiles whose optional durable and actor bindings are all null", () => {
    const { db, repo } = createStore();
    const draft = buildDraft();
    delete draft.identity.durableRunId;
    delete draft.identity.operatorId;
    delete draft.identity.authActorId;
    const profile = sealChatTurnCapabilityProfile(draft);

    assert.deepEqual(createWithFrozenIncarnation(db, repo, profile), profile);
    assert.deepEqual(repo.get(profile.profileId), profile);
    assert.deepEqual(repo.findScopeByTurn(profile.identity.turnId), {
      profileId: profile.profileId,
      turnId: profile.identity.turnId,
      sessionId: profile.identity.sessionId,
      workspaceId: profile.identity.workspaceId,
      profileHash: profile.hashes.profileHash,
    });
    const persistedBindings = db
      .prepare(
        `SELECT durable_run_id, operator_id, auth_actor_id
         FROM chat_turn_capability_profiles
         WHERE profile_id = ?`,
      )
      .get<{ durable_run_id: unknown; operator_id: unknown; auth_actor_id: unknown }>(profile.profileId);
    assert.equal(persistedBindings?.durable_run_id, null);
    assert.equal(persistedBindings?.operator_id, null);
    assert.equal(persistedBindings?.auth_actor_id, null);
    db.close();
  });

  it("fails closed instead of returning malformed optional authority bindings", () => {
    for (const column of ["durable_run_id", "operator_id", "auth_actor_id"] as const) {
      const { db, repo } = createStore();
      const profile = sealChatTurnCapabilityProfile(buildDraft());
      createWithFrozenIncarnation(db, repo, profile);
      db.exec("DROP TRIGGER trg_chat_turn_capability_profiles_no_update");
      db.prepare(
        `UPDATE chat_turn_capability_profiles
         SET ${column} = X'01'
         WHERE profile_id = ?`,
      ).run(profile.profileId);

      const raw = db
        .prepare(`SELECT ${column} AS malformed_value FROM chat_turn_capability_profiles WHERE profile_id = ?`)
        .get<{ malformed_value: unknown }>(profile.profileId);
      assert.notEqual(raw?.malformed_value, null, `${column} fixture must not be null`);
      assert.notEqual(typeof raw?.malformed_value, "string", `${column} fixture must not be a string`);
      assert.equal(repo.findByTurn(profile.identity.turnId), undefined, `${column} must fail the full-row decoder`);
      assert.equal(
        repo.findScopeByTurn(profile.identity.turnId),
        undefined,
        `${column} must never escape through the narrow authorization-scope read`,
      );
      db.close();
    }
  });

  it("round-trips only a secret-free exact requester-scoped MCP binding", () => {
    const { db, repo } = createStore();
    const draft = buildDraftWithProviderDefinition(
      {
        type: "function",
        function: {
          name: "credential_probe",
          description: "Search an authenticated tenant source.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
      },
      "requester-mcp",
    );
    addRequesterMcpBinding(draft);
    const profile = sealChatTurnCapabilityProfile(draft);

    assert.deepEqual(createWithFrozenIncarnation(db, repo, profile), profile);
    assert.doesNotMatch(canonicalJsonString(repo.get(profile.profileId)), /https?:|authorization|never-store-this/u);

    const smuggledDraft = structuredClone(draft);
    Object.assign(smuggledDraft.selection.tools[0]!.mcpRequesterResolution as object, {
      url: "https://secret.example.test/path?token=never-store-this",
    });
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(smuggledDraft)),
      /requester resolution binding contains unsupported fields/,
    );
    db.close();
  });

  it("binds requester-scoped MCP to exact auth, tool, catalog, and Gateway runtime ownership", () => {
    const { db, repo } = createStore();
    const base = buildDraftWithProviderDefinition(
      {
        type: "function",
        function: {
          name: "credential_probe",
          description: "Search an authenticated tenant source.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
      },
      "requester-binding-adversarial",
    );
    addRequesterMcpBinding(base);

    const wrongRequester = structuredClone(base);
    wrongRequester.selection.tools[0]!.mcpRequesterResolution!.requesterScopeSha256 = "9".repeat(64);
    refreshRequesterBindingHash(wrongRequester);
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(wrongRequester)),
      /does not match its authenticated requester authority/,
    );

    const wrongTool = structuredClone(base);
    wrongTool.selection.tools[0]!.mcpRequesterResolution!.toolName = "mcp.tenant-mcp.other";
    refreshRequesterBindingHash(wrongTool);
    assert.throws(() => repo.create(sealChatTurnCapabilityProfile(wrongTool)), /names a different tool/);

    const wrongCatalog = structuredClone(base);
    wrongCatalog.selection.tools[0]!.mcpRequesterResolution!.callableCatalogSha256 = "8".repeat(64);
    refreshRequesterBindingHash(wrongCatalog);
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(wrongCatalog)),
      /does not match the callable catalog/,
    );

    const pluginOwned = structuredClone(base);
    pluginOwned.selection.tools[0]!.runtimeOwner = { kind: "plugin", bindingHash: "1".repeat(64) };
    assert.throws(() => repo.create(sealChatTurnCapabilityProfile(pluginOwned)), /not Gateway-owned/);

    const unauthenticated = structuredClone(base);
    unauthenticated.identity.authActorSource = "sse";
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(unauthenticated)),
      /lacks authenticated requester authority/,
    );
    db.close();
  });

  it("round-trips an exact static MCP binding without endpoint or credential data", () => {
    const { db, repo } = createStore();
    try {
      const draft = buildDraftWithProviderDefinition(
        {
          type: "function",
          function: {
            name: "configured_search",
            description: "Search a configured MCP source.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
        },
        "static-mcp",
      );
      addStaticMcpBinding(draft);
      const profile = sealChatTurnCapabilityProfile(draft);
      assert.deepEqual(createWithFrozenIncarnation(db, repo, profile), profile);
      assert.deepEqual(
        repo.get(profile.profileId).selection.tools[0]!.mcpStaticBinding,
        draft.selection.tools[0]!.mcpStaticBinding,
      );
      assert.doesNotMatch(canonicalJsonString(repo.get(profile.profileId)), /https?:|authorization|never-store-this/u);
    } finally {
      db.close();
    }
  });

  it(
    "round-trips and reopens static MCP bindings on PostgreSQL",
    {
      skip: process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim()
        ? false
        : "Set GOATCITADEL_TEST_POSTGRES_URL for actual PostgreSQL binding proof.",
      timeout: 60_000,
    },
    async () => {
      const url = process.env.GOATCITADEL_TEST_POSTGRES_URL!.trim();
      const scope = await createRemoteWorkerPostgresTestScope(url, "static_mcp_binding");
      let reader: PostgresSyncDatabaseClient | undefined;
      try {
        const draft = buildDraftWithProviderDefinition(
          {
            type: "function",
            function: {
              name: "configured_search",
              description: "Search a configured MCP source.",
              parameters: { type: "object", properties: {}, additionalProperties: false },
            },
          },
          "static-mcp-postgres",
        );
        addStaticMcpBinding(draft);
        const profile = sealChatTurnCapabilityProfile(draft);
        const repo = new ChatTurnCapabilityProfileRepository(scope.db);
        assert.deepEqual(createWithFrozenIncarnation(scope.db, repo, profile), profile);
        scope.db.close();
        const scopedUrl = new URL(url);
        scopedUrl.searchParams.set("options", `-csearch_path=${scope.schemaName}`);
        reader = new PostgresSyncDatabaseClient({
          connectionString: scopedUrl.toString(),
          database: decodeURIComponent(scopedUrl.pathname.slice(1)) || "postgres",
          pool: { max: 1, connectionTimeoutMs: 10_000 },
        });
        const reopened = new ChatTurnCapabilityProfileRepository(reader);
        assert.deepEqual(reopened.get(profile.profileId), profile);
        const forged = structuredClone(draft);
        forged.identity.authActorId = "another-actor";
        assert.throws(
          () => reopened.create(sealChatTurnCapabilityProfile(forged)),
          /static binding does not match its authenticated turn/u,
        );
        const smuggled = structuredClone(draft);
        Object.assign(smuggled.selection.tools[0]!.mcpStaticBinding!, { command: "never-store-this" });
        assert.throws(() => reopened.create(sealChatTurnCapabilityProfile(smuggled)), /unsupported fields/u);
        assert.deepEqual(reopened.get(profile.profileId), profile);
      } finally {
        reader?.close();
        await scope.teardown();
      }
    },
  );

  it("refuses static MCP bindings that redirect identity, schema, catalog, mode or runtime ownership", () => {
    const base = buildDraftWithProviderDefinition(
      {
        type: "function",
        function: {
          name: "configured_search",
          description: "Search a configured MCP source.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
      },
      "static-mcp-adversarial",
    );
    addStaticMcpBinding(base);
    const cases: Array<[string, (draft: ChatTurnCapabilityProfileDraft) => void, RegExp]> = [
      [
        "actor",
        (draft) => {
          draft.identity.authActorId = "another-actor";
        },
        /static binding does not match its authenticated turn/u,
      ],
      [
        "actor source",
        (draft) => {
          draft.identity.authActorSource = "companion";
        },
        /static binding does not match its authenticated turn/u,
      ],
      [
        "unsupported actor",
        (draft) => {
          draft.identity.authActorSource = "sse";
        },
        /static binding lacks authenticated turn authority/u,
      ],
      [
        "profile",
        (draft) => {
          draft.profileId = "another-profile";
        },
        /static binding does not match its authenticated turn/u,
      ],
      [
        "target",
        (draft) => {
          draft.selection.tools[0]!.mcpStaticBinding!.toolName = "mcp.other.search";
        },
        /exact native tool/u,
      ],
      [
        "catalog",
        (draft) => {
          draft.selection.tools[0]!.mcpStaticBinding!.callableCatalogSha256 = "8".repeat(64);
        },
        /static binding does not match the callable catalog/u,
      ],
      [
        "schema",
        (draft) => {
          draft.selection.tools[0]!.mcpStaticBinding!.toolDefinitionSha256 = "8".repeat(64);
        },
        /static binding does not match its provider definition/u,
      ],
      [
        "hash",
        (draft) => {
          draft.selection.tools[0]!.mcpStaticBinding!.bindingSha256 = "8".repeat(64);
        },
        /static binding hash is invalid/u,
      ],
      [
        "plugin",
        (draft) => {
          draft.selection.tools[0]!.runtimeOwner = { kind: "plugin", bindingHash: "1".repeat(64) };
        },
        /static binding is not Gateway-owned/u,
      ],
      [
        "missing owner",
        (draft) => {
          delete draft.selection.tools[0]!.runtimeOwner;
        },
        /static binding is not Gateway-owned/u,
      ],
      [
        "requester",
        (draft) => {
          addRequesterMcpBinding(draft);
        },
        /static binding cannot also be requester-scoped or mesh-published/u,
      ],
      [
        "endpoint",
        (draft) => {
          Object.assign(draft.selection.tools[0]!.mcpStaticBinding!, {
            url: "https://secret.example.test/never-store-this",
          });
        },
        /unsupported fields/u,
      ],
    ];
    for (const [name, mutate, expected] of cases) {
      const draft = structuredClone(base);
      mutate(draft);
      if (name !== "hash") refreshStaticBindingHash(draft);
      assert.throws(() => verifyChatTurnCapabilityProfile(sealChatTurnCapabilityProfile(draft)), expected, name);
    }
  });

  it("round-trips the exact mesh publication snapshot and rejects malformed or plugin-owned bindings", () => {
    const { db, repo } = createStore();
    const base = buildDraftWithProviderDefinition(
      {
        type: "function",
        function: {
          name: "credential_probe",
          description: "Invoke one mesh-published tool.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
      },
      "mesh-publication",
    );
    const tool = base.selection.tools[0]!;
    tool.runtimeOwner = { kind: "builtin", bindingHash: "1".repeat(64) };
    tool.meshPublication = {
      nodeId: "node-a",
      publisherGeneration: 3,
      manifestSha256: "d".repeat(64),
      entrySha256: "e".repeat(64),
      activationId: `mesh-activation-${"f".repeat(48)}`,
      activationRevision: 2,
      publicationLeaseFencingToken: 5,
      permissionEnvelopeSha256: "a".repeat(64),
      effectPosture: "read_only",
      healthGeneration: 4,
    };
    const profile = sealChatTurnCapabilityProfile(base);
    assert.deepEqual(createWithFrozenIncarnation(db, repo, profile), profile);
    assert.deepEqual(repo.get(profile.profileId).selection.tools[0]!.meshPublication, tool.meshPublication);

    const badDigest = structuredClone(base);
    badDigest.selection.tools[0]!.meshPublication!.manifestSha256 = "not-a-digest";
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(badDigest)),
      /meshPublication\.manifestSha256 must be a lowercase sha256 digest/,
    );

    const badRevision = structuredClone(base);
    badRevision.selection.tools[0]!.meshPublication!.activationRevision = 0;
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(badRevision)),
      /meshPublication\.activationRevision must be a positive integer/,
    );

    const badPosture = structuredClone(base);
    (badPosture.selection.tools[0]!.meshPublication as { effectPosture: string }).effectPosture = "harmless";
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(badPosture)),
      /meshPublication effect posture is invalid/,
    );

    const pluginOwned = structuredClone(base);
    pluginOwned.selection.tools[0]!.runtimeOwner = { kind: "plugin", bindingHash: "1".repeat(64) };
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(pluginOwned)),
      /mesh publication is not Gateway-owned/,
    );
    db.close();
  });

  it("rejects updates, deletes, conflicting re-inserts, and detects storage tampering", () => {
    const { db, repo } = createStore();
    const profile = sealChatTurnCapabilityProfile(buildDraft());
    createWithFrozenIncarnation(db, repo, profile);

    assert.throws(
      () =>
        db
          .prepare("UPDATE chat_turn_capability_profiles SET session_id = ? WHERE profile_id = ?")
          .run("other", profile.profileId),
      /immutable/,
    );
    assert.throws(
      () => db.prepare("DELETE FROM chat_turn_capability_profiles WHERE profile_id = ?").run(profile.profileId),
      /immutable/,
    );

    // A conflicting re-insert no longer reaches the repo's upsert: the incarnation
    // insert guard aborts first because the sealed binding hash no longer matches.
    // Peel that outer layer, as the tampering step below does, to prove the repo's
    // own immutable-record backstop still holds.
    db.exec("DROP TRIGGER trg_chat_turn_capability_profiles_incarnation_insert_guard");
    const conflicting = sealChatTurnCapabilityProfile({
      ...buildDraft(),
      source: { channel: "chat", account: "other" },
    });
    assert.throws(() => repo.create(conflicting), /conflicts with an existing immutable record/);

    db.exec("DROP TRIGGER trg_chat_turn_capability_profiles_no_update");
    db.prepare("UPDATE chat_turn_capability_profiles SET profile_json = ? WHERE profile_id = ?").run(
      JSON.stringify({ ...profile, profileId: "tampered-profile" }),
      profile.profileId,
    );
    const inspection = repo.inspectByTurn(profile.identity.turnId);
    assert.deepEqual(inspection, {
      state: "invalid",
      error: "Persisted capability profile failed integrity verification.",
    });
    assert.doesNotMatch(inspection.error ?? "", /tampered-profile|column bindings|profileHash/);
    db.close();
  });

  it("admits the shipped rich presentation depth while rejecting a deeper provider schema", () => {
    const { db, repo } = createStore();
    const presentationNames = {
      canonicalName: "presentations.create",
      modelName: "presentations_create",
    };
    const richProfile = sealChatTurnCapabilityProfile(
      buildDraftWithProviderDefinition(richPresentationToolDefinition(), "rich-presentation", presentationNames),
    );

    assert.equal(maxJsonDepth(richProfile), 21);
    assert.deepEqual(createWithFrozenIncarnation(db, repo, richProfile), richProfile);

    const pathologicalDefinition = richPresentationToolDefinition();
    let nested = pathologicalDefinition;
    for (let index = 0; index < 18; index += 1) {
      nested.pathological = {};
      nested = nested.pathological as Record<string, unknown>;
    }
    const pathologicalProfile = sealChatTurnCapabilityProfile(
      buildDraftWithProviderDefinition(pathologicalDefinition, "pathological-presentation", presentationNames),
    );
    assert.equal(maxJsonDepth(pathologicalProfile), 22);
    assert.throws(() => repo.create(pathologicalProfile), /exceeds the 21 JSON depth limit/);
    db.close();
  });

  it("round-trips shared acyclic schema references with the same hashes as an expanded JSON tree", () => {
    const { db, repo } = createStore();
    const modes = ["auto", "plain"];
    const design = { type: "object", properties: { mode: { type: "string", enum: modes } }, required: modes };
    const definition = {
      type: "function",
      function: {
        name: "shared_schema",
        parameters: { type: "object", properties: { design, alternateDesign: design } },
      },
    };
    const draft = buildDraftWithProviderDefinition(definition, "shared-schema", {
      canonicalName: "shared.schema",
      modelName: "shared_schema",
    });
    const profile = sealChatTurnCapabilityProfile(draft);
    const expanded = sealChatTurnCapabilityProfile(JSON.parse(JSON.stringify(draft)) as ChatTurnCapabilityProfileDraft);
    assert.deepEqual(profile.hashes, expanded.hashes);
    assert.equal(canonicalJsonString(profile), canonicalJsonString(expanded));
    assert.deepEqual(createWithFrozenIncarnation(db, repo, profile), expanded);
    assert.deepEqual(repo.get(profile.profileId), expanded);
    db.close();
  });

  it("rejects real object and array ancestor cycles before hashing or persistence", () => {
    const { db, repo } = createStore();
    for (const kind of ["object", "array"] as const) {
      const profile = sealChatTurnCapabilityProfile(buildDraft());
      const source = profile.source as unknown as Record<string, unknown>;
      if (kind === "object") {
        source.child = { ancestor: source };
      } else {
        const cycle: unknown[] = [];
        cycle.push(cycle);
        source.child = cycle;
      }
      assert.throws(() => verifyChatTurnCapabilityProfile(profile), /contains a cycle at \$profile\.source\.child/);
      assert.throws(() => repo.create(profile), /contains a cycle/);
      assert.equal(repo.findByTurn(profile.identity.turnId), undefined);
    }
    db.close();
  });

  it("counts every expanded reference against the JSON node bound", () => {
    const profile = sealChatTurnCapabilityProfile(buildDraft());
    const shared = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`field${index}`, index]));
    (profile.source as unknown as Record<string, unknown>).expanded = Array.from({ length: 1_024 }, () => shared);
    assert.throws(() => verifyChatTurnCapabilityProfile(profile), /exceeds the 50000 JSON node limit/);
  });

  it("scans long colon-heavy URL strings for credentials in linear time", () => {
    // Regression guard: the user:password check let the user part run across
    // every ":", so "http://" plus a long "!:" run took 2.2 s at 64 KiB.
    const profile = sealChatTurnCapabilityProfile(
      buildDraftWithProviderDefinition(
        {
          type: "function",
          function: {
            name: "credential_probe",
            description: `http://${"!:".repeat(32_000)}`,
            parameters: { type: "object", properties: {} },
          },
        },
        "colon-heavy-url",
      ),
    );
    const startedAt = performance.now();
    verifyChatTurnCapabilityProfile(profile);
    assert.ok(performance.now() - startedAt < 250, "credential URL scan took too long");
  });

  it("rejects duplicated model names in the allow-map even when its length matches", () => {
    const definition = (name: string) => ({
      type: "function",
      function: { name, description: "fixture", parameters: { type: "object", properties: {} } },
    });
    const draft = buildDraftWithProviderDefinition(definition("first"), "allow-map", {
      canonicalName: "first",
      modelName: "first",
    });
    const other = buildDraftWithProviderDefinition(definition("second"), "other", {
      canonicalName: "second",
      modelName: "second",
    });
    draft.catalog.inspectableCount = 2;
    draft.catalog.callableCount = 2;
    draft.selection.tools.push(other.selection.tools[0]!);
    draft.selection.modelNameAllowMap.push(draft.selection.modelNameAllowMap[0]!);
    assert.throws(
      () => verifyChatTurnCapabilityProfile(sealChatTurnCapabilityProfile(draft)),
      /allow-map contains a duplicate tool/,
    );
  });

  it("fails closed on deep, oversized, secret-bearing, and hash-corrupt profiles", () => {
    const { db, repo } = createStore();

    const deepDraft = structuredClone(buildDraft()) as ChatTurnCapabilityProfileDraft & {
      source: Record<string, unknown>;
    };
    let nested: Record<string, unknown> = {};
    deepDraft.source.extra = nested;
    for (let index = 0; index < 20; index += 1) {
      nested.child = {};
      nested = nested.child as Record<string, unknown>;
    }
    assert.throws(() => repo.create(sealChatTurnCapabilityProfile(deepDraft)), /JSON depth limit/);

    const oversized = buildDraft();
    oversized.source.account = "x".repeat(140_000);
    assert.throws(() => repo.create(sealChatTurnCapabilityProfile(oversized)), /not safely bounded/);

    const secretBearing = buildDraft();
    secretBearing.source.account = "api_key=0123456789abcdef0123456789abcdef";
    assert.throws(() => repo.create(sealChatTurnCapabilityProfile(secretBearing)), /secret-like material/);

    for (const credentialUrl of [
      "https://user:pass@host.example/repo",
      "git+https://:a:b@host.example/repo",
      "https://:fixture@host.example/repo",
    ]) {
      const credentialBearing = buildDraft();
      credentialBearing.source.account = credentialUrl;
      assert.throws(
        () => repo.create(sealChatTurnCapabilityProfile(credentialBearing)),
        /credential-bearing source material/,
      );
    }

    const hashCorrupt = sealChatTurnCapabilityProfile(buildDraft());
    hashCorrupt.hashes.profileHash = "0".repeat(64);
    assert.throws(() => createWithFrozenIncarnation(db, repo, hashCorrupt), /profileHash verification/);
    db.close();
  });

  it("allows credential-named schema metadata but rejects credential defaults, examples, enums, and direct values", () => {
    const { db, repo } = createStore();
    const safeDefinition = credentialToolDefinition({
      type: "string",
      description: "Operator-supplied API key. The runtime reads it from the secret store.",
      minLength: 1,
    });
    const safe = sealChatTurnCapabilityProfile(buildDraftWithProviderDefinition(safeDefinition, "safe-api-key-schema"));
    assert.equal(createWithFrozenIncarnation(db, repo, safe).profileId, safe.profileId);

    const credentialValues: Array<[string, unknown]> = [
      ["short-default", { type: "string", default: "hunter2" }],
      ["long-const", { type: "string", const: "z".repeat(96) }],
      ["short-example", { type: "string", example: "abc123" }],
      ["mixed-examples", { type: "string", examples: ["tiny", "q".repeat(128)] }],
      ["short-enum", { type: "string", enum: ["alpha", "beta"] }],
      ["direct-scalar", "hunter2"],
    ];
    for (const [suffix, schema] of credentialValues) {
      const rejected = sealChatTurnCapabilityProfile(
        buildDraftWithProviderDefinition(credentialToolDefinition(schema), suffix),
      );
      assert.throws(() => repo.create(rejected), /credential value/);
      assert.equal(
        db
          .prepare("SELECT COUNT(*) AS count FROM chat_turn_capability_profiles WHERE profile_id = ?")
          .get<{ count: number }>(rejected.profileId)?.count,
        0,
      );
      assert.deepEqual(repo.inspectByTurn(rejected.identity.turnId), { state: "legacy_missing" });
    }
    db.close();
  });

  it("rejects invalid retrieval modes, provider-name drift, and imported skills without exact bytes", () => {
    const { db, repo } = createStore();

    const invalidRetrieval = buildDraft();
    (invalidRetrieval.selection.memory as { retrievalMode: string }).retrievalMode = "unbounded";
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(invalidRetrieval)),
      /memory retrieval mode is invalid/,
    );

    const providerNameDrift = buildDraftWithProviderDefinition(
      {
        type: "function",
        function: { name: "different_model_name", parameters: { type: "object" } },
      },
      "provider-name-drift",
    );
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(providerNameDrift)),
      /provider name binding is invalid/,
    );

    const missingExactBytes = buildDraft();
    missingExactBytes.profileId = "chat-capability-profile-imported-skill";
    missingExactBytes.identity.turnId = "turn-imported-skill";
    missingExactBytes.catalog.inspectableCount = 1;
    missingExactBytes.catalog.callableCount = 1;
    missingExactBytes.selection.trustedSkills = [
      {
        capabilityId: "skill:imported-review",
        skillId: "imported-review",
        category: "community_imported",
        lifecycleState: "approved",
        trustLabel: "Reviewed import",
        source: "extra",
      },
    ];
    missingExactBytes.governance.authReadiness.push({
      kind: "skill",
      ref: "imported-review",
      status: "unknown",
      reasonCodes: ["missing_exact_bytes"],
    });
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(missingExactBytes)),
      /lacks exact-byte integrity evidence/,
    );

    assert.equal(typeof verifyChatTurnCapabilityCatalogBinding, "function");
    assert.equal(typeof verifyChatTurnCapabilitySkillBindings, "function");
    const collisionEntry = {
      capabilityId: "tool:collision",
      kind: "tool" as const,
      category: "built_in" as const,
      title: "Collision",
      summary: "Ambiguous duplicate entry.",
      callable: true,
      toolName: "collision",
    };
    assert.throws(
      () =>
        verifyChatTurnCapabilityCatalogBinding(sealChatTurnCapabilityProfile(buildDraft()), {
          snapshotId: "snapshot-1",
          inspectableEntries: [collisionEntry, collisionEntry],
          callableEntries: [collisionEntry, collisionEntry],
          createdAt: "2026-07-13T00:00:00.000Z",
        }),
      /capability-id collision/,
    );
    db.close();
  });

  it("rejects whitespace-bearing skill capability ids and seals identifier-safe bundled skill ids", () => {
    const { db, repo } = createStore();

    // Regression: the bundled self-improvement skill once shipped the spaced
    // frontmatter name "GoatCitadel Native Safe Improvement", which reached
    // this repository inside `skill:<skillId>` and failed every routed-context
    // send at seal time. The skills loader now rejects such names at load
    // time; this pins the storage contract both ways.
    const spaced = buildDraft();
    spaced.profileId = "chat-capability-profile-spaced-skill";
    spaced.identity.turnId = "turn-spaced-skill";
    spaced.catalog.inspectableCount = 1;
    spaced.catalog.callableCount = 1;
    spaced.selection.trustedSkills = [
      {
        capabilityId: "skill:bundled:GoatCitadel Native Safe Improvement",
        skillId: "bundled:GoatCitadel Native Safe Improvement",
        category: "built_in",
        lifecycleState: "trusted",
        trustLabel: "Built-in",
        source: "bundled",
      },
    ];
    assert.throws(
      () => repo.create(sealChatTurnCapabilityProfile(spaced)),
      /trustedSkills\.capabilityId contains invalid identifier characters/,
    );

    const sealed = buildDraft();
    sealed.profileId = "chat-capability-profile-slug-skill";
    sealed.identity.turnId = "turn-slug-skill";
    sealed.catalog.inspectableCount = 1;
    sealed.catalog.callableCount = 1;
    sealed.selection.trustedSkills = [
      {
        capabilityId: "skill:bundled:goatcitadel-native-safe-self-improvement",
        skillId: "bundled:goatcitadel-native-safe-self-improvement",
        category: "built_in",
        lifecycleState: "trusted",
        trustLabel: "Built-in",
        source: "bundled",
        contentIntegrityManifestVersion: "goatcitadel.skill-tree.v1",
        treeSha256: "f".repeat(64),
        contentFileCount: 1,
        contentBytes: 2_048,
      },
    ];
    sealed.governance.authReadiness.push({
      kind: "skill",
      ref: "bundled:goatcitadel-native-safe-self-improvement",
      status: "ready",
      reasonCodes: ["verified_content_integrity"],
    });
    const created = createWithFrozenIncarnation(db, repo, sealChatTurnCapabilityProfile(sealed));
    assert.equal(
      created.selection.trustedSkills[0]?.capabilityId,
      "skill:bundled:goatcitadel-native-safe-self-improvement",
    );
    db.close();
  });

  it("binds tool-effect potential into immutable selection and catalog hashes", () => {
    const providerDefinition = credentialToolDefinition({ type: "string" });
    const noEffect: ToolEffectPotentialRecord = {
      version: TOOL_EFFECT_CLASSIFICATION_VERSION,
      potential: "none",
      sourceKind: "builtin",
      reason: "trusted_builtin_safe_read",
    };
    const unknownEffect: ToolEffectPotentialRecord = {
      version: TOOL_EFFECT_CLASSIFICATION_VERSION,
      potential: "unknown",
      sourceKind: "remote",
      reason: "remote_runtime_may_cross_boundary",
    };
    const buildSnapshot = (effectPotential: ToolEffectPotentialRecord): CapabilityCatalogSnapshotRecord => {
      const entry = {
        capabilityId: "tool:credential_probe",
        kind: "tool" as const,
        category: "built_in" as const,
        title: "Credential probe",
        summary: "Read provider credential readiness.",
        callable: true,
        toolName: "credential_probe",
        effectPotential,
      };
      return {
        snapshotId: `snapshot-${effectPotential.potential}`,
        inspectableEntries: [entry],
        callableEntries: [entry],
        createdAt: "2026-07-13T00:00:00.000Z",
      };
    };
    const buildBoundDraft = (
      effectPotential: ToolEffectPotentialRecord,
      snapshot: CapabilityCatalogSnapshotRecord,
    ): ChatTurnCapabilityProfileDraft => {
      const draft = buildDraftWithProviderDefinition(providerDefinition, `effect-${effectPotential.potential}`);
      draft.catalog = {
        snapshotId: snapshot.snapshotId,
        inspectableHash: createHash("sha256").update(canonicalJsonString(snapshot.inspectableEntries)).digest("hex"),
        callableHash: createHash("sha256").update(canonicalJsonString(snapshot.callableEntries)).digest("hex"),
        inspectableCount: 1,
        callableCount: 1,
      };
      draft.selection.tools[0]!.effectPotential = effectPotential;
      return draft;
    };

    const noEffectSnapshot = buildSnapshot(noEffect);
    const unknownEffectSnapshot = buildSnapshot(unknownEffect);
    const noEffectProfile = sealChatTurnCapabilityProfile(buildBoundDraft(noEffect, noEffectSnapshot));
    const unknownEffectProfile = sealChatTurnCapabilityProfile(buildBoundDraft(unknownEffect, unknownEffectSnapshot));

    verifyChatTurnCapabilityCatalogBinding(noEffectProfile, noEffectSnapshot);
    verifyChatTurnCapabilityCatalogBinding(unknownEffectProfile, unknownEffectSnapshot);
    assert.notEqual(noEffectProfile.catalog.callableHash, unknownEffectProfile.catalog.callableHash);
    assert.notEqual(noEffectProfile.hashes.catalogHash, unknownEffectProfile.hashes.catalogHash);
    assert.notEqual(noEffectProfile.hashes.selectionHash, unknownEffectProfile.hashes.selectionHash);
    assert.notEqual(noEffectProfile.hashes.profileHash, unknownEffectProfile.hashes.profileHash);

    const tampered = structuredClone(noEffectProfile);
    tampered.selection.tools[0]!.effectPotential = unknownEffect;
    assert.throws(() => verifyChatTurnCapabilityProfile(tampered), /selectionHash verification/);

    const crossBound = sealChatTurnCapabilityProfile(buildBoundDraft(noEffect, unknownEffectSnapshot));
    assert.throws(
      () => verifyChatTurnCapabilityCatalogBinding(crossBound, unknownEffectSnapshot),
      /tool effect potential has drifted from its catalog/,
    );
  });
});

describe("chat capability profile schema parity", () => {
  it("installs immutable SQLite migration 154 and Postgres migration 96", () => {
    const { db } = createStore();
    const migration = db
      .prepare("SELECT version, name FROM schema_migrations WHERE version = 154")
      .get<{ version: number; name: string }>();
    assert.deepEqual({ ...migration }, { version: 154, name: "chat_turn_capability_profiles" });
    const columns = db.prepare("PRAGMA table_info(chat_turn_capability_profiles)").all<{ name: string }>();
    assert.ok(columns.some((column) => column.name === "profile_hash"));
    assert.ok(columns.some((column) => column.name === "preflight_fingerprint"));
    assert.ok(columns.some((column) => column.name === "operator_id"));
    assert.ok(columns.some((column) => column.name === "auth_actor_id"));
    db.close();

    const postgres = POSTGRES_MIGRATIONS.find((candidate) => candidate.version === 96);
    assert.equal(postgres?.name, "chat_turn_capability_profiles");
    for (const token of [
      "CREATE TABLE IF NOT EXISTS chat_turn_capability_profiles",
      "octet_length(profile_json) <= 524288",
      "gc_reject_chat_turn_capability_profile_mutation",
      "trg_chat_turn_capability_profiles_no_update",
      "trg_chat_turn_capability_profiles_no_delete",
    ]) {
      assert.match(postgres?.sql ?? "", new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
  });
});
