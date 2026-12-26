import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rm: vi.fn(async () => undefined),
  assertWritePathInJail: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  default: {
    rm: mocks.rm,
  },
  rm: mocks.rm,
}));

// Partial mock: modules this composition imports read engine constants when they load.
vi.mock("@goatcitadel/policy-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/policy-engine")>()),
  assertWritePathInJail: mocks.assertWritePathInJail,
  // The knowledge facade marks Chat attachment calls as the operator's own.
  createOwnDeliveryMarker: (reason: string) => Object.freeze({ kind: "own_delivery", reason }),
}));

vi.mock("./agents-route-service.js", () => ({
  createAgentsRoutePort: vi.fn((port) => ({
    probeAgents: () => ({
      workspaceId: port.normalizeWorkspaceId(" Team "),
      session: port.getSession("session-1"),
      prefs: port.getChatSessionPrefs("session-1"),
      candidate: port.createChatSessionSpecialistCandidate("session-1", { role: "qa" }),
      emitted: port.publishRealtime("agent_event", "agents"),
    }),
  })),
}));

vi.mock("./chat-attachment-service.js", () => ({
  getChatAttachment: vi.fn((host, attachmentId) => ({
    attachmentId,
    session: host.getSession("session-1"),
  })),
  readChatAttachmentContent: vi.fn((host, attachmentId) => ({
    attachmentId,
    workspaceId: host.normalizeWorkspaceId?.("workspace-raw"),
    emitted: host.publishRealtime?.("attachment_read", "attachments", { attachmentId }),
  })),
  uploadChatAttachment: vi.fn((host, input) => ({
    input,
    mediaJob: host.createMediaJob({ kind: "transcode", attachmentId: input.attachmentId }),
  })),
}));

vi.mock("./chat-command-service.js", () => ({
  listChatCommandCatalog: vi.fn(() => [{ command: "/delegate" }]),
}));

vi.mock("./chat-generated-artifact-service.js", () => ({
  createChatGeneratedArtifactFromTurn: vi.fn(async (deps, input) => ({
    input,
    session: await deps.requireChatSession("session-1"),
  })),
  getChatGeneratedArtifact: vi.fn(async (deps, artifactId, options) => ({
    artifactId,
    options,
    session: await deps.requireChatSession("session-1"),
  })),
  listChatGeneratedArtifacts: vi.fn((_deps, input) => ({ items: [input] })),
}));

vi.mock("./chat-message-route-runtime.js", () => ({
  answerChatUserInputPrompt: vi.fn((_host, sessionId, turnId, promptId, input, responder) => ({
    sessionId,
    turnId,
    promptId,
    input,
    responder,
  })),
  getChatThread: vi.fn((_host, sessionId) => ({ sessionId, turns: [] })),
  getTurnContextManifestForSession: vi.fn((_host, sessionId, turnId) => ({ sessionId, turnId })),
  selectChatBranchTurn: vi.fn((_host, sessionId, turnId) => ({ sessionId, turnId })),
}));

vi.mock("./chat-session-service.js", () => ({
  isChatAutoApprovalEnabled: vi.fn(() => false),
  archiveChatSession: vi.fn((_deps, sessionId) => ({ op: "archive", sessionId })),
  archiveChatSessionsBulk: vi.fn((_deps, input) => ({ op: "archiveBulk", input })),
  assignChatSessionProject: vi.fn((_deps, sessionId, projectId) => ({ op: "assignProject", sessionId, projectId })),
  createChatSession: vi.fn(async (deps, input) => {
    await deps.removeChatSessionStoredFile("");
    await deps.removeChatSessionStoredFile("notes/session.md");
    return {
      input,
      workspaceId: deps.normalizeWorkspaceId(" Team "),
      grants: await deps.ensureChatSessionRuntimeGrants("session-1"),
      required: await deps.requireChatSession("session-1"),
      session: await deps.getSession("session-1"),
      emitted: await deps.publishRealtime("session_created", "chat", { sessionId: "session-1" }),
      cleared: await deps.clearChatTurnWriteLease("session-1"),
      defaults: await deps.ensureChatSessionModelDefaults("session-1", { providerId: "openai" }),
      autonomy: await deps.hydrateChatPrefsWithAutonomy("session-1", { toolAutonomy: "safe_auto" }),
      patched: await deps.patchSessionAutonomyPrefs("session-1", { toolAutonomy: "manual" }),
    };
  }),
  deleteChatSession: vi.fn((_deps, sessionId) => ({ op: "delete", sessionId })),
  forkChatSessionFromTurn: vi.fn((_deps, sessionId, turnId) => ({ op: "fork", sessionId, turnId })),
  getChatSessionBinding: vi.fn((_deps, sessionId) => ({ sessionId, binding: null })),
  listChatSessions: vi.fn((_deps, query) => ({ items: [query] })),
  pinChatSession: vi.fn((_deps, sessionId) => ({ sessionId, pinned: true })),
  restoreChatSession: vi.fn((_deps, sessionId) => ({ sessionId, archived: false })),
  searchChatSessions: vi.fn((_deps, input) => ({ items: [input], query: input.query })),
  setChatSessionBinding: vi.fn((_deps, input) => ({ input })),
  unpinChatSession: vi.fn((_deps, sessionId) => ({ sessionId, pinned: false })),
  updateChatSession: vi.fn((_deps, sessionId, input) => ({ sessionId, input })),
}));

vi.mock("./chat-thread-knowledge-service.js", () => ({
  attachChatThreadKnowledgeAttachment: vi.fn(async (deps, sessionId, input) => ({
    session: deps.getSession(sessionId),
    input,
    ingest: await deps.knowledgeDocsIngest({ sourceType: "text", source: "doc", namespace: "chat" }),
  })),
  listChatThreadKnowledgeAttachments: vi.fn(async (deps, sessionId) => ({
    session: deps.getSession(sessionId),
    content: await deps.readChatAttachmentContent("attachment-1"),
    query: await deps.knowledgeEmbeddingsQuery({ namespace: "chat", query: "facts" }),
  })),
  removeChatThreadKnowledgeAttachment: vi.fn((_deps, sessionId, attachmentId) => ({ sessionId, attachmentId })),
}));

vi.mock("./chat-tool-artifact-service.js", () => ({
  getChatToolArtifactContent: vi.fn((_host, artifactId, options) => ({ artifactId, options })),
}));

vi.mock("./chat-workbench-service.js", () => ({
  applyChatSessionWorkbenchPatch: vi.fn(async (deps, sessionId, input) => ({
    sessionId,
    input,
    session: await deps.requireChatSession(sessionId),
    emitted: await deps.publishRealtime("chat", "workbench", { sessionId }),
  })),
  createChatSessionWorkbenchWorktree: vi.fn((_deps, sessionId, input) => ({ sessionId, input })),
  exportChatSessionWorkbenchPatch: vi.fn((_deps, sessionId) => ({ sessionId, patch: "" })),
  getChatSessionWorkbench: vi.fn((_deps, sessionId) => ({ sessionId, workbench: true })),
  getChatSessionWorkbenchDiff: vi.fn((_deps, sessionId) => ({ sessionId, diff: "" })),
  getChatSessionWorkbenchFile: vi.fn((_deps, sessionId, relativePath) => ({ sessionId, relativePath })),
  getChatSessionWorkbenchFileDiff: vi.fn((_deps, sessionId, relativePath) => ({ sessionId, relativePath, diff: "" })),
  getChatSessionWorkbenchOutput: vi.fn((_deps, sessionId) => ({ sessionId, output: "" })),
  getChatSessionWorkbenchTree: vi.fn((_deps, sessionId) => ({ sessionId, items: [] })),
  revertChatSessionWorkbenchChanges: vi.fn((_deps, sessionId) => ({ sessionId, reverted: true })),
  revertChatSessionWorkbenchFile: vi.fn((_deps, sessionId, input) => ({ sessionId, input, reverted: true })),
  runChatSessionWorkbenchCommand: vi.fn((_deps, sessionId, input) => ({ sessionId, input, exitCode: 0 })),
  previewChatSessionWorkbenchFileOperation: vi.fn((_deps, sessionId, input) => ({ sessionId, input, reviewed: true })),
  runChatSessionWorkbenchFileOperation: vi.fn((_deps, sessionId, input) => ({ sessionId, input, operated: true })),
  saveChatSessionWorkbenchFile: vi.fn((_deps, sessionId, input) => ({ sessionId, input, saved: true })),
}));

import { NotFoundError } from "@goatcitadel/contracts";
import * as chatAttachmentService from "./chat-attachment-service.js";
import * as chatSessionService from "./chat-session-service.js";
import { composeChatRouteDependencies } from "./gateway-route-composition-chat.js";
import {
  createAuthenticatedOperatorAdmissionContext,
  createExternalCompanionAdmissionContext,
} from "./session-control-service.js";

function fn<TArgs extends unknown[] = unknown[], TResult = unknown>(impl: (...args: TArgs) => TResult) {
  return vi.fn(impl);
}

async function firstStreamItem<T>(stream: AsyncIterable<T>): Promise<T | undefined> {
  for await (const item of stream) {
    return item;
  }
  return undefined;
}

function createGateway() {
  const gateway = {
    resolveChatRunVariableInput: fn((_sessionId: string, input: unknown) => input),
    config: {
      rootDir: "F:/code/personal-ai",
      assistant: {
        workspaceDir: "workspace",
        capabilities: { candidateRoot: "workspace/capability-candidates" },
      },
      toolPolicy: {
        sandbox: {
          writeJailRoots: ["F:/code/personal-ai/workspace"],
        },
      },
    },
    storage: {
      workspaces: {
        find: fn((workspaceId: string) =>
          workspaceId === "normalized:engineering"
            ? { workspaceId, citadelId: "company" }
            : workspaceId === "normalized:workspace-1"
              ? { workspaceId, citadelId: "personal" }
              : { workspaceId, citadelId: "personal" },
        ),
      },
      chatProjects: {
        get: fn((projectId: string) => ({
          projectId,
          workspaceId: projectId === "project-engineering" ? "engineering" : "workspace-1",
        })),
      },
      chatDelegationRuns: {
        get: fn((runId: string) =>
          runId === "explorer-run"
            ? {
                runId,
                parentRunId: "durable-parent",
                sessionId: "session-1",
                taskId: "task-explorer",
                objective: "Inspect",
                roles: ["workspace-explorer"],
                mode: "sequential",
                status: "running",
                workflowTemplate: "read_only_workspace_explorer",
                citations: [],
                startedAt: "2026-08-12T00:00:00.000Z",
              }
            : { runId, sessionId: runId === "foreign-run" ? "other-session" : "session-1" },
        ),
        findLatestBySessionAndWorkflowTemplate: fn(() => undefined),
      },
      chatDelegationSteps: {
        listByRun: fn((runId: string) => [{ runId, stepId: "step-1" }]),
      },
      chatSpecialistCandidates: {
        listBySession: fn((sessionId: string, limit: number) => [{ sessionId, limit }]),
        get: fn((candidateId: string) => ({
          candidateId,
          sessionId: candidateId === "foreign-candidate" ? "other-session" : "session-1",
        })),
        patch: fn((candidateId: string, input: Record<string, unknown>) => ({ candidateId, input })),
      },
      chatSessionMeta: {
        ensure: fn((sessionId: string) => ({
          sessionId,
          revision: 7,
          pinnedGoal: "ship kanban",
          goalTurnBudget: 10,
          goalTurnsUsed: 3,
          goalSetAt: "2026-05-15T10:00:00Z",
        })),
        patch: fn((sessionId: string, input: Record<string, unknown>) => ({
          sessionId,
          pinnedGoal: input.pinnedGoal === null ? undefined : (input.pinnedGoal as string | undefined),
          goalTurnBudget: input.goalTurnBudget === null ? undefined : (input.goalTurnBudget as number | undefined),
          goalTurnsUsed: 0,
          goalSetAt: input.goalSetAt === null ? undefined : (input.goalSetAt as string | undefined),
        })),
        patchWithRevision: fn((sessionId: string, input: Record<string, unknown>, expectedRevision: number) => ({
          sessionId,
          revision: expectedRevision + 1,
          pinnedGoal: input.pinnedGoal === null ? undefined : (input.pinnedGoal as string | undefined),
          goalTurnBudget: input.goalTurnBudget === null ? undefined : (input.goalTurnBudget as number | undefined),
          goalTurnsUsed: 0,
          goalSetAt: input.goalSetAt === null ? undefined : (input.goalSetAt as string | undefined),
        })),
      },
    },
    steerService: {
      registerActiveTurn: fn(() => undefined),
      unregisterActiveTurn: fn(() => undefined),
      enqueue: fn((input: { sessionId: string; instruction: string }) => ({
        sessionId: input.sessionId,
        turnId: "t-1",
        accepted: true,
      })),
      drainPending: fn(() => []),
    },
    operatorSummaryCache: {},
    mediaVoiceService: {
      createMediaJob: fn((input: Record<string, unknown>) => ({ jobId: "media-1", input })),
    },
    capabilitySystemService: {
      listChatPendingApprovals: fn((sessionId: string) => [{ sessionId, approvalId: "approval-1" }]),
    },
    approvalRuntime: {
      resolveChatToolApproval: fn((sessionId: string, approvalId: string, decision: string, options: unknown) => ({
        sessionId,
        approvalId,
        decision,
        options,
      })),
    },
    chatTurnRuntime: {
      agentSendChatMessage: fn((sessionId: string, input: unknown) => ({ method: "send", sessionId, input })),
      agentSendChatMessageStream: fn(async function* (sessionId: string, input: unknown) {
        yield { method: "sendStream", sessionId, input };
      }),
      cancelChatTurn: fn((sessionId: string, turnId: string, cancelledBy: string) => ({
        sessionId,
        turnId,
        cancelledBy,
      })),
      editChatTurn: fn((sessionId: string, turnId: string, input: unknown) => ({
        method: "edit",
        sessionId,
        turnId,
        input,
      })),
      editChatTurnStream: fn((sessionId: string, turnId: string, input: unknown) => ({
        method: "editStream",
        sessionId,
        turnId,
        input,
      })),
      resumeAgentChatTurnStream: fn((sessionId: string, turnId: string, sinceEventId: string) => ({
        sessionId,
        turnId,
        sinceEventId,
      })),
      retryChatTurn: fn((sessionId: string, turnId: string, input: unknown) => ({
        method: "retry",
        sessionId,
        turnId,
        input,
      })),
      retryChatTurnStream: fn((sessionId: string, turnId: string, input: unknown) => ({
        method: "retryStream",
        sessionId,
        turnId,
        input,
      })),
      routePreflight: fn((sessionId: string, input: unknown) => ({ sessionId, input, status: "ok" })),
    },
    chatProjectService: {
      archiveChatProject: fn((projectId: string, expectedRevision: number) => ({
        projectId,
        expectedRevision,
        archived: true,
      })),
      createChatProject: fn((input: unknown) => ({ projectId: "project-1", input })),
      hardDeleteChatProject: fn((projectId: string, expectedRevision: number) => ({
        projectId,
        expectedRevision,
        deleted: true,
      })),
      importChatProject: fn((input: unknown) => ({ projectId: "imported", input })),
      listChatProjects: fn((view: string, limit: number, workspaceId?: string) => ({ view, limit, workspaceId })),
      restoreChatProject: fn((projectId: string, expectedRevision: number) => ({
        projectId,
        expectedRevision,
        archived: false,
      })),
      updateChatProject: fn((projectId: string, input: unknown, expectedRevision: number) => ({
        projectId,
        input,
        expectedRevision,
      })),
    },
    memoryLifecycleService: {
      listSessionLearnedMemory: fn((sessionId: string, limit: number) => [{ sessionId, limit }]),
      rebuildSessionLearnedMemory: fn((sessionId: string) => ({ sessionId, rebuilt: true })),
      updateSessionLearnedMemory: fn((sessionId: string, itemId: string, input: unknown) => ({
        sessionId,
        itemId,
        input,
      })),
    },
    chatProactiveService: {
      getChatSessionProactiveStatus: fn((sessionId: string) => ({ sessionId, enabled: true })),
      listChatSessionProactiveRuns: fn((sessionId: string, limit: number) => [{ sessionId, limit }]),
      triggerChatSessionProactive: fn((sessionId: string, input: unknown) => ({ sessionId, input })),
      updateChatSessionProactivePolicy: fn((sessionId: string, input: unknown) => ({ sessionId, input })),
    },
    chatTimerService: {
      planLimitRetries: {
        get: fn((sessionId: string) => ({ sessionId, turnId: "turn-1" })),
        schedule: fn((sessionId: string, turnId: string, actor: unknown) => ({ sessionId, turnId, actor })),
        cancel: fn(() => undefined),
      },
      create: fn((sessionId: string, input: unknown, actorId: string) => ({ sessionId, input, actorId })),
      list: fn((sessionId: string) => [{ sessionId, timerId: "timer-1" }]),
      cancel: fn((sessionId: string, timerId: string, expectedRevision: number) => ({
        sessionId,
        timerId,
        expectedRevision,
        status: "cancelled",
      })),
    },
    chatSessionStatusService: {
      getOperatorStatus: fn((sessionId: string) => ({ sessionId, status: "idle" })),
      contextUsage: { saveRequest: fn(async () => undefined) },
    },
    chatCompactionBreakerActionService: {
      createAction: fn(async () => ({ actionId: "action-1", actionKind: "force", status: "pending" })),
    },
    researchService: {
      getRun: fn((sessionId: string, runId: string) => ({ sessionId, runId })),
    },
    normalizeWorkspaceId: fn((workspaceId?: string) => `normalized:${workspaceId?.trim() ?? "default"}`),
    // GatewayService.isFeatureEnabled is async; a sync stub hid unawaited gates.
    isFeatureEnabled: fn(async (_flag: string) => true),
    getSession: fn((sessionId: string) => ({ sessionId })),
    requireChatSession: fn((sessionId: string) => ({ sessionId, required: true })),
    ensureChatSessionRuntimeGrants: fn((sessionId: string) => ({ sessionId, granted: true })),
    getChatSessionPrefs: fn((sessionId: string) => ({ sessionId, mode: "chat" })),
    createChatSessionSpecialistCandidate: fn((sessionId: string, input: unknown) => ({ sessionId, input })),
    publishRealtime: fn((eventType: string, source: string, payload?: unknown, options?: unknown) => ({
      eventType,
      source,
      payload,
      options,
    })),
    clearChatTurnWriteLease: fn((sessionId: string) => ({ sessionId, cleared: true })),
    ensureChatSessionModelDefaults: fn((sessionId: string, prefs: unknown) => ({ sessionId, prefs, defaults: true })),
    hydrateChatPrefsWithAutonomy: fn((sessionId: string, prefs: unknown) => ({ sessionId, prefs, hydrated: true })),
    patchSessionAutonomyPrefs: fn((sessionId: string, patch: unknown) => ({ sessionId, patch })),
    acceptChatDelegation: fn((sessionId: string, input: unknown) => ({ sessionId, input, accepted: true })),
    reconcilePersistedWorkspaceExplorer: fn(() => ({ repaired: true, reentered: true })),
    runChatDelegation: fn((sessionId: string, input: unknown) => ({ sessionId, input, run: true })),
    runChatDelegationStream: fn((sessionId: string, input: unknown, options?: unknown) => ({
      sessionId,
      input,
      options,
      stream: true,
    })),
    suggestChatDelegation: fn((sessionId: string, input: unknown) => ({ sessionId, input, suggestions: [] })),
    listChatMessages: fn((sessionId: string, limit: number, cursor?: string) => ({ sessionId, limit, cursor })),
    parseChatCommand: fn((sessionId: string, commandText: string, options?: unknown) => ({
      sessionId,
      commandText,
      options,
    })),
    updateChatSessionPrefs: fn((sessionId: string, input: unknown) => ({ sessionId, input })),
    runChatResearch: fn((sessionId: string, input: unknown) => ({ sessionId, input })),
    invokeAndUnwrap: fn(async (request: unknown, realtimeType: string) => ({ request, realtimeType })),
  };
  return gateway;
}

describe("composeChatRouteDependencies", () => {
  beforeEach(() => {
    mocks.rm.mockClear();
    mocks.assertWritePathInJail.mockClear();
  });

  it("authorizes capability-profile scope before materializing full provider definitions", async () => {
    const gateway = createGateway() as any;
    const inspectByTurn = vi.fn(() => ({
      state: "available",
      profile: {
        profileId: "profile-1",
        identity: {
          turnId: "turn-1",
          sessionId: "session-1",
          workspaceId: "normalized:workspace-1",
          operatorId: "operator-1",
          authActorId: "operator-1",
        },
        hashes: { profileHash: "a".repeat(64) },
        selection: {
          tools: [
            {
              canonicalName: "context.list",
              providerDefinition: { secretDefinition: true },
            },
            {
              canonicalName: "context.read_range",
              providerDefinition: { secretDefinition: true },
            },
          ],
        },
      },
    }));
    const findScopeByTurn = vi.fn(() => ({
      profileId: "profile-1",
      turnId: "turn-1",
      sessionId: "session-1",
      workspaceId: "normalized:workspace-1",
      operatorId: "operator-1",
      authActorId: "operator-1",
      profileHash: "a".repeat(64),
    }));
    const findRoutedContextByTurn = vi.fn(() => ({
      snapshotId: "snapshot-1",
      snapshotHash: "b".repeat(64),
      sourceRequestHash: "c".repeat(64),
      contentHash: "d".repeat(64),
      turnId: "turn-1",
      sessionId: "session-1",
      workspaceId: "normalized:workspace-1",
      capabilityProfileId: "profile-1",
      capabilityProfileHash: "a".repeat(64),
      entries: [
        {
          index: 0,
          kind: "memory_item",
          ref: "memory-1",
          label: "Memory 1",
          disposition: "included",
          admittedBytes: 12,
          admittedTokens: 3,
          admittedText: "frozen truth",
          sourceHash: "f".repeat(64),
        },
      ],
    }));
    const inspectRoutedContextByTurn = vi.fn(() => ({
      snapshotId: "snapshot-1",
      snapshotHash: "b".repeat(64),
      sourceRequestHash: "c".repeat(64),
      contentHash: "d".repeat(64),
      includedCount: 1,
      truncatedCount: 0,
      omittedCount: 0,
      alreadyAttachedCount: 0,
      entries: [{ index: 0, kind: "memory_item", ref: "memory-1", label: "Memory 1" }],
    }));
    gateway.storage.chatTurnTraces = {
      get: vi.fn(() => ({
        turnId: "turn-1",
        sessionId: "session-1",
        capabilityProfileId: "profile-1",
        capabilityProfileHash: "a".repeat(64),
        routing: {
          routedContext: {
            snapshotId: "snapshot-1",
            snapshotHash: "b".repeat(64),
            sourceRequestHash: "c".repeat(64),
            contentHash: "d".repeat(64),
          },
        },
      })),
    };
    gateway.storage.chatSessionMeta.get = vi.fn(() => ({
      sessionId: "session-1",
      workspaceId: "workspace-1",
    }));
    gateway.storage.chatTurnCapabilityProfiles = { findScopeByTurn, inspectByTurn };
    gateway.storage.routedContextSnapshots = {
      findByTurn: findRoutedContextByTurn,
      inspectByTurn: inspectRoutedContextByTurn,
    };
    const deps = composeChatRouteDependencies(gateway as never) as any;

    await expect(
      deps.chatMessages.getChatTurnCapabilityProfile("session-1", "turn-1", {
        workspaceId: "wrong-workspace",
        operatorId: "operator-1",
      }),
    ).rejects.toThrow(NotFoundError);
    expect(findScopeByTurn).not.toHaveBeenCalled();
    expect(inspectByTurn).not.toHaveBeenCalled();

    await expect(
      deps.chatMessages.getChatTurnCapabilityProfile("session-1", "turn-1", {
        workspaceId: "workspace-1",
        operatorId: "other-operator",
      }),
    ).rejects.toThrow(NotFoundError);
    expect(findScopeByTurn).toHaveBeenCalledWith("turn-1");
    expect(inspectByTurn).not.toHaveBeenCalled();

    expect(
      await deps.chatMessages.getChatTurnCapabilityProfile("session-1", "turn-1", {
        workspaceId: "workspace-1",
        operatorId: "operator-1",
      }),
    ).toMatchObject({
      state: "available",
      profile: { profileId: "profile-1" },
      routedContext: {
        snapshotId: "snapshot-1",
        includedCount: 1,
        entries: [{ kind: "memory_item", ref: "memory-1" }],
      },
      availableContextTools: ["context.list", "context.read_range"],
    });
    expect(inspectByTurn).toHaveBeenCalledOnce();
    expect(findRoutedContextByTurn).toHaveBeenCalledWith("turn-1");
    expect(inspectRoutedContextByTurn).toHaveBeenCalledWith("turn-1");

    gateway.storage.chatTurnTraces.get = vi.fn(() => ({
      turnId: "turn-1",
      sessionId: "session-1",
      capabilityProfileId: "profile-1",
      capabilityProfileHash: "a".repeat(64),
      routing: {
        routedContext: {
          snapshotId: "snapshot-1",
          snapshotHash: "e".repeat(64),
          sourceRequestHash: "c".repeat(64),
          contentHash: "d".repeat(64),
        },
      },
    }));
    await expect(
      deps.chatMessages.getChatTurnCapabilityProfile("session-1", "turn-1", {
        workspaceId: "workspace-1",
        operatorId: "operator-1",
      }),
    ).rejects.toThrow(NotFoundError);
    expect(inspectRoutedContextByTurn).toHaveBeenCalledOnce();
  });

  it("wires chat route ports to gateway facade methods and extracted helpers", async () => {
    const gateway = createGateway();
    const deps = composeChatRouteDependencies(gateway as never) as any;

    expect(deps.agents.probeAgents()).toMatchObject({
      workspaceId: "normalized:Team",
      session: { sessionId: "session-1" },
      candidate: { sessionId: "session-1" },
    });
    expect(deps.chatAttachments.getChatAttachment("attachment-1")).toMatchObject({
      attachmentId: "attachment-1",
      session: { sessionId: "session-1" },
    });
    expect(deps.chatAttachments.readChatAttachmentContent("attachment-1")).toMatchObject({
      attachmentId: "attachment-1",
      workspaceId: "normalized:workspace-raw",
    });
    expect(deps.chatAttachments.uploadChatAttachment({ attachmentId: "attachment-2" })).toMatchObject({
      mediaJob: { jobId: "media-1" },
    });

    await expect(deps.chatSessions.createChatSession({ title: "New" })).resolves.toMatchObject({
      workspaceId: "normalized:Team",
      required: { required: true },
      defaults: { defaults: true },
      autonomy: { hydrated: true },
    });
    expect(mocks.assertWritePathInJail).toHaveBeenCalledWith("F:\\code\\personal-ai\\workspace\\notes\\session.md", [
      "F:/code/personal-ai/workspace",
    ]);
    expect(mocks.rm).toHaveBeenCalledWith("F:\\code\\personal-ai\\workspace\\notes\\session.md", { force: true });

    expect(await deps.chatSessions.archiveChatSession("session-1")).toMatchObject({ op: "archive" });
    expect(await deps.chatSessions.archiveChatSessionsBulk({ ids: ["session-1"] })).toMatchObject({
      op: "archiveBulk",
    });
    expect(await deps.chatSessions.applyChatSessionWorkbenchPatch("session-1", { diff: "x" })).toMatchObject({
      session: { required: true },
    });
    expect(await deps.chatSessions.assignChatSessionProject("session-1", "project-1")).toMatchObject({
      projectId: "project-1",
    });
    await expect(
      deps.chatSessions.attachChatThreadKnowledgeAttachment("session-1", { attachmentId: "a" }),
    ).resolves.toMatchObject({
      session: { sessionId: "session-1" },
      ingest: { realtimeType: "knowledge_docs_ingest" },
    });
    expect(await deps.chatSessions.createChatGeneratedArtifactFromTurn({ turnId: "turn-1" })).toMatchObject({
      session: { required: true },
    });
    expect(await deps.chatSessions.createChatTimer("session-1", { message: "Reminder" }, "operator")).toMatchObject({
      sessionId: "session-1",
      actorId: "operator",
    });
    expect(await deps.chatSessions.createChatSessionWorkbenchWorktree("session-1", { branch: "main" })).toMatchObject({
      sessionId: "session-1",
    });
    expect(await deps.chatSessions.deleteChatSession("session-1")).toMatchObject({ op: "delete" });
    expect(await deps.chatSessions.exportChatSessionWorkbenchPatch("session-1")).toMatchObject({ patch: "" });
    expect(await deps.chatSessions.getChatGeneratedArtifact("artifact-1", { includeContent: true })).toMatchObject({
      artifactId: "artifact-1",
    });
    expect(await deps.chatSessions.getChatSessionBinding("session-1")).toMatchObject({ binding: null });
    expect(await deps.chatSessions.getChatSessionWorkbench("session-1")).toMatchObject({ workbench: true });
    expect(await deps.chatSessions.getChatSessionWorkbenchDiff("session-1")).toMatchObject({ diff: "" });
    expect(await deps.chatSessions.getChatSessionWorkbenchFile("session-1", "README.md")).toMatchObject({
      relativePath: "README.md",
    });
    expect(await deps.chatSessions.getChatSessionWorkbenchFileDiff("session-1", "README.md")).toMatchObject({
      diff: "",
    });
    expect(await deps.chatSessions.getChatSessionWorkbenchOutput("session-1")).toMatchObject({ output: "" });
    expect(await deps.chatSessions.getChatSessionWorkbenchTree("session-1")).toMatchObject({ items: [] });
    expect(await deps.chatSessions.listChatGeneratedArtifacts({ sessionId: "session-1" })).toMatchObject({
      items: [{ sessionId: "session-1" }],
    });
    expect(await deps.chatSessions.listChatSessions({ limit: 1 })).toMatchObject({ items: [{ limit: 1 }] });
    const retryActor = { actorId: "operator-1", authActorSource: "token" };
    expect(await deps.chatSessions.getPlanLimitRetry("session-1")).toMatchObject({ turnId: "turn-1" });
    expect(await deps.chatSessions.schedulePlanLimitRetry("session-1", "turn-1", retryActor)).toEqual({
      sessionId: "session-1",
      turnId: "turn-1",
      actor: retryActor,
    });
    await deps.chatSessions.cancelPlanLimitRetry("session-1");
    expect(gateway.chatTimerService.planLimitRetries.cancel).toHaveBeenCalledWith("session-1");
    expect(await deps.chatSessions.listChatTimers("session-1")).toEqual([
      { sessionId: "session-1", timerId: "timer-1" },
    ]);
    expect(await deps.chatSessions.searchChatSessions({ query: "deploy" })).toMatchObject({
      query: "deploy",
      items: [{ query: "deploy" }],
    });
    await expect(deps.chatSessions.listChatThreadKnowledgeAttachments("session-1")).resolves.toMatchObject({
      content: { attachmentId: "attachment-1" },
      query: { realtimeType: "knowledge_embeddings_query" },
    });
    expect(await deps.chatSessions.pinChatSession("session-1")).toMatchObject({ pinned: true });
    expect(await deps.chatSessions.removeChatThreadKnowledgeAttachment("session-1", "attachment-1")).toMatchObject({
      attachmentId: "attachment-1",
    });
    expect(await deps.chatSessions.restoreChatSession("session-1")).toMatchObject({ archived: false });
    const review = { expectedRevision: "a".repeat(64) };
    expect(await deps.chatSessions.revertChatSessionWorkbenchChanges("session-1", review)).toMatchObject({
      reverted: true,
    });
    expect(
      await deps.chatSessions.revertChatSessionWorkbenchFile("session-1", { ...review, path: "README.md" }),
    ).toMatchObject({
      reverted: true,
    });
    expect(await deps.chatSessions.runChatSessionWorkbenchCommand("session-1", { command: "pnpm test" })).toMatchObject(
      {
        exitCode: 0,
      },
    );
    expect(
      await deps.chatSessions.runChatSessionWorkbenchFileOperation("session-1", {
        expectedRevision: "a".repeat(64),
        operation: "create_file",
        path: "src/new.ts",
      }),
    ).toMatchObject({ operated: true });
    expect(await deps.chatSessions.saveChatSessionWorkbenchFile("session-1", { path: "README.md" })).toMatchObject({
      saved: true,
    });
    expect(await deps.chatSessions.setChatSessionBinding({ sessionId: "session-1" })).toMatchObject({
      input: { sessionId: "session-1" },
    });
    expect(await deps.chatSessions.unpinChatSession("session-1")).toMatchObject({ pinned: false });
    expect(await deps.chatSessions.updateChatSession("session-1", { title: "Updated" })).toMatchObject({
      input: { title: "Updated" },
    });
    expect(await deps.chatSessions.cancelChatTimer("session-1", "timer-1", 2)).toMatchObject({
      status: "cancelled",
      expectedRevision: 2,
    });

    expect(await deps.chatDelegate.acceptChatDelegation("session-1", { accepted: true })).toMatchObject({
      accepted: true,
    });
    expect(await deps.chatDelegate.getChatDelegationRun("session-1", "run-1")).toMatchObject({
      run: { runId: "run-1" },
      steps: [{ stepId: "step-1" }],
    });
    expect(await deps.chatDelegate.getLatestChatWorkspaceExplorer("session-1")).toEqual({});
    expect(gateway.storage.chatDelegationRuns.findLatestBySessionAndWorkflowTemplate).toHaveBeenCalledWith(
      "session-1",
      "read_only_workspace_explorer",
    );
    gateway.storage.chatDelegationRuns.findLatestBySessionAndWorkflowTemplate.mockResolvedValue(
      await gateway.storage.chatDelegationRuns.get("explorer-run"),
    );
    expect(await deps.chatDelegate.getLatestChatWorkspaceExplorer("session-1")).toMatchObject({
      item: { run: { runId: "explorer-run" }, explorer: { partialResult: true } },
    });
    expect(gateway.reconcilePersistedWorkspaceExplorer).toHaveBeenCalledWith({
      sessionId: "session-1",
      delegationRunId: "explorer-run",
    });
    await expect(deps.chatDelegate.getChatDelegationRun("session-1", "foreign-run")).rejects.toThrow(NotFoundError);
    expect(await deps.chatDelegate.runChatDelegation("session-1", { goal: "ship" })).toMatchObject({ run: true });
    const abortController = new AbortController();
    expect(
      await deps.chatDelegate.runChatDelegationStream(
        "session-1",
        { goal: "ship" },
        { abortSignal: abortController.signal },
      ),
    ).toMatchObject({ stream: true, options: { abortSignal: abortController.signal } });
    expect(await deps.chatDelegate.suggestChatDelegation("session-1", { goal: "ship" })).toMatchObject({
      suggestions: [],
    });

    expect(await deps.chatTools.getChatToolArtifactContent("artifact-1", { encoding: "text" })).toMatchObject({
      artifactId: "artifact-1",
    });
    expect(await deps.chatTools.listChatPendingApprovals("session-1")).toEqual([
      { sessionId: "session-1", approvalId: "approval-1" },
    ]);
    expect(
      await deps.chatTools.resolveChatToolApproval("session-1", "approval-1", "approved", { actor: "operator" }),
    ).toMatchObject({
      decision: "approved",
    });

    expect(await deps.chatMessages.agentSendChatMessage("session-1", { content: "hi" })).toMatchObject({
      method: "send",
    });
    expect(
      await firstStreamItem(deps.chatMessages.agentSendChatMessageStream("session-1", { content: "hi" })),
    ).toMatchObject({
      method: "sendStream",
    });
    expect(
      await deps.chatMessages.answerChatUserInputPrompt(
        "session-1",
        "turn-1",
        "prompt-1",
        { value: "x" },
        { actorId: "operator-1", authActorSource: "token" },
      ),
    ).toMatchObject({
      promptId: "prompt-1",
      responder: { actorId: "operator-1", authActorSource: "token" },
    });
    expect(await deps.chatMessages.cancelChatTurn("session-1", "turn-1", "operator")).toMatchObject({
      cancelledBy: "operator",
    });
    expect(await deps.chatMessages.editChatTurn("session-1", "turn-1", { content: "edit" })).toMatchObject({
      method: "edit",
    });
    expect(await deps.chatMessages.editChatTurnStream("session-1", "turn-1", { content: "edit" })).toMatchObject({
      method: "editStream",
    });
    expect(await deps.chatMessages.getChatThread("session-1")).toMatchObject({ turns: [] });
    expect(await deps.chatMessages.getTurnContextManifestForSession("session-1", "turn-1")).toMatchObject({
      turnId: "turn-1",
    });
    expect(await deps.chatMessages.listChatMessages("session-1", 10, "cursor-1")).toMatchObject({ cursor: "cursor-1" });
    expect(await deps.chatMessages.resumeAgentChatTurnStream("session-1", "turn-1", "event-1")).toMatchObject({
      sinceEventId: "event-1",
    });
    expect(await deps.chatMessages.retryChatTurn("session-1", "turn-1", { reason: "again" })).toMatchObject({
      method: "retry",
    });
    expect(await deps.chatMessages.retryChatTurnStream("session-1", "turn-1", { reason: "again" })).toMatchObject({
      method: "retryStream",
    });
    expect(await deps.chatMessages.routePreflight("session-1", { content: "hi" })).toMatchObject({ status: "ok" });
    expect(await deps.chatMessages.selectChatBranchTurn("session-1", "turn-1")).toMatchObject({ turnId: "turn-1" });

    expect(await deps.chatProjects.archiveChatProject("project-1", 2)).toMatchObject({
      archived: true,
      expectedRevision: 2,
    });
    expect(await deps.chatProjects.createChatProject({ name: "Project" })).toMatchObject({ projectId: "project-1" });
    expect(await deps.chatProjects.hardDeleteChatProject("project-1", 3)).toMatchObject({
      deleted: true,
      expectedRevision: 3,
    });
    expect(await deps.chatProjects.importChatProject({ name: "Import" })).toMatchObject({ projectId: "imported" });
    expect(await deps.chatProjects.listChatProjects("active", 5, "workspace-1")).toMatchObject({
      view: "active",
      workspaceId: "normalized:workspace-1",
    });
    expect(await deps.chatProjects.restoreChatProject("project-1", 4)).toMatchObject({
      archived: false,
      expectedRevision: 4,
    });
    expect(await deps.chatProjects.updateChatProject("project-1", { name: "New" }, 5)).toMatchObject({
      input: { name: "New" },
      expectedRevision: 5,
    });

    expect(await deps.chatSupport.commands.listChatCommandCatalog()).toEqual([{ command: "/delegate" }]);
    expect(
      await deps.chatSupport.commands.parseChatCommand("session-1", "/delegate qa", { resolvedBy: "operator-test" }),
    ).toMatchObject({
      commandText: "/delegate qa",
      options: { resolvedBy: "operator-test" },
    });
    expect(await deps.chatSupport.learnedMemory.listChatSessionLearnedMemory("session-1", 3)).toEqual([
      { sessionId: "session-1", limit: 3 },
    ]);
    expect(await deps.chatSupport.learnedMemory.rebuildChatSessionLearnedMemory("session-1")).toMatchObject({
      rebuilt: true,
    });
    expect(
      await deps.chatSupport.learnedMemory.updateChatSessionLearnedMemory("session-1", "memory-1", { text: "x" }),
    ).toMatchObject({
      itemId: "memory-1",
    });
    expect(await deps.chatSupport.prefs.getChatSessionPrefs("session-1")).toMatchObject({ mode: "chat" });
    expect(await deps.chatSupport.prefs.updateChatSessionPrefs("session-1", { mode: "cowork" })).toMatchObject({
      input: { mode: "cowork" },
    });
    expect(await deps.chatSupport.proactive.getChatSessionProactiveStatus("session-1")).toMatchObject({
      enabled: true,
    });
    expect(await deps.chatSupport.proactive.listChatSessionProactiveRuns("session-1", 4)).toEqual([
      { sessionId: "session-1", limit: 4 },
    ]);
    expect(
      await deps.chatSupport.proactive.triggerChatSessionProactive("session-1", { reason: "manual" }),
    ).toMatchObject({
      input: { reason: "manual" },
    });
    expect(
      await deps.chatSupport.proactive.updateChatSessionProactivePolicy("session-1", { enabled: false }),
    ).toMatchObject({
      input: { enabled: false },
    });
    expect(await deps.chatSupport.research.getChatResearchRun("session-1", "research-1")).toMatchObject({
      runId: "research-1",
    });
    expect(await deps.chatSupport.research.runChatResearch("session-1", { query: "news" })).toMatchObject({
      input: { query: "news" },
    });
    expect(
      await deps.chatSupport.specialists.createChatSessionSpecialistCandidate("session-1", { role: "QA" }),
    ).toMatchObject({
      input: { role: "QA" },
    });
    expect(await deps.chatSupport.specialists.listChatSessionSpecialistCandidates("session-1")).toEqual({
      items: [{ sessionId: "session-1", limit: 200 }],
    });
    await expect(
      deps.chatSupport.steer.submitChatSteerInstruction("session-1", { expectedTurnId: "t-1", instruction: "focus" }),
    ).resolves.toMatchObject({
      sessionId: "session-1",
      turnId: "t-1",
      accepted: true,
    });
    await expect(deps.chatSupport.goal.getChatSessionGoal("session-1")).resolves.toMatchObject({
      sessionId: "session-1",
      goal: "ship kanban",
      turnBudget: 10,
      turnsUsed: 3,
    });
    await expect(
      deps.chatSupport.goal.setChatSessionGoal("session-1", { goal: "ship", turnBudget: 5 }),
    ).resolves.toMatchObject({
      sessionId: "session-1",
      goal: "ship",
      turnBudget: 5,
    });
    await expect(deps.chatSupport.goal.clearChatSessionGoal("session-1")).resolves.toMatchObject({
      sessionId: "session-1",
      goal: null,
      turnBudget: null,
    });
    expect(
      await deps.chatSupport.specialists.updateChatSessionSpecialistCandidate("session-1", "candidate-1", {
        role: "QA",
      }),
    ).toMatchObject({
      candidateId: "candidate-1",
    });
    await expect(
      deps.chatSupport.specialists.updateChatSessionSpecialistCandidate("session-1", "foreign-candidate", {
        role: "QA",
      }),
    ).rejects.toThrow("Specialist candidate does not belong to this session.");
  });

  it("forwards streamed Chat mutation lifecycle signals into the runtime options", async () => {
    const gateway = createGateway();
    const deps = composeChatRouteDependencies(gateway as never) as any;
    const controller = new AbortController();
    const mutationLifecycle = { markCommitted: vi.fn() };

    await firstStreamItem(
      deps.chatMessages.agentSendChatMessageStream(
        "session-1",
        { content: "send" },
        controller.signal,
        mutationLifecycle,
      ),
    );
    await deps.chatMessages.retryChatTurnStream(
      "session-1",
      "turn-1",
      { content: "retry" },
      controller.signal,
      mutationLifecycle,
    );
    await deps.chatMessages.editChatTurnStream(
      "session-1",
      "turn-1",
      { content: "edit" },
      controller.signal,
      mutationLifecycle,
    );

    expect(gateway.chatTurnRuntime.agentSendChatMessageStream).toHaveBeenCalledWith(
      "session-1",
      { content: "send" },
      { abortSignal: controller.signal, mutationLifecycle },
    );
    expect(gateway.chatTurnRuntime.retryChatTurnStream).toHaveBeenCalledWith(
      "session-1",
      "turn-1",
      { content: "retry" },
      { abortSignal: controller.signal, mutationLifecycle },
    );
    expect(gateway.chatTurnRuntime.editChatTurnStream).toHaveBeenCalledWith(
      "session-1",
      "turn-1",
      { content: "edit" },
      { abortSignal: controller.signal, mutationLifecycle },
    );
  });

  it("forwards the route-authenticated operator context separately from Chat request bodies", async () => {
    const gateway = createGateway();
    const deps = composeChatRouteDependencies(gateway as never) as any;
    const authenticatedOperator = createAuthenticatedOperatorAdmissionContext({
      actorId: "operator-1",
      authActorSource: "loopback",
    });

    await deps.chatMessages.agentSendChatMessage("session-1", { content: "send" }, authenticatedOperator);
    await firstStreamItem(
      deps.chatMessages.agentSendChatMessageStream(
        "session-1",
        { content: "send stream" },
        undefined,
        undefined,
        authenticatedOperator,
      ),
    );
    await deps.chatMessages.retryChatTurn("session-1", "turn-1", { content: "retry" }, authenticatedOperator);
    await deps.chatMessages.retryChatTurnStream(
      "session-1",
      "turn-1",
      { content: "retry stream" },
      undefined,
      undefined,
      authenticatedOperator,
    );
    await deps.chatMessages.editChatTurn("session-1", "turn-1", { content: "edit" }, authenticatedOperator);
    await deps.chatMessages.editChatTurnStream(
      "session-1",
      "turn-1",
      { content: "edit stream" },
      undefined,
      undefined,
      authenticatedOperator,
    );

    expect(gateway.chatTurnRuntime.agentSendChatMessage).toHaveBeenLastCalledWith(
      "session-1",
      { content: "send" },
      { authenticatedOperator },
    );
    expect(gateway.chatTurnRuntime.agentSendChatMessageStream).toHaveBeenLastCalledWith(
      "session-1",
      { content: "send stream" },
      { abortSignal: undefined, authenticatedOperator },
    );
    expect(gateway.chatTurnRuntime.retryChatTurn).toHaveBeenLastCalledWith(
      "session-1",
      "turn-1",
      { content: "retry" },
      { authenticatedOperator },
    );
    expect(gateway.chatTurnRuntime.retryChatTurnStream).toHaveBeenLastCalledWith(
      "session-1",
      "turn-1",
      { content: "retry stream" },
      { abortSignal: undefined, authenticatedOperator },
    );
    expect(gateway.chatTurnRuntime.editChatTurn).toHaveBeenLastCalledWith(
      "session-1",
      "turn-1",
      { content: "edit" },
      { authenticatedOperator },
    );
    expect(gateway.chatTurnRuntime.editChatTurnStream).toHaveBeenLastCalledWith(
      "session-1",
      "turn-1",
      { content: "edit stream" },
      { abortSignal: undefined, authenticatedOperator },
    );
  });

  it("threads the bound external-controller context into the canonical send facade without a new route", async () => {
    const gateway = createGateway();
    const deps = composeChatRouteDependencies(gateway as never) as any;
    const externalCompanion = createExternalCompanionAdmissionContext({
      companionSessionId: "companion-session-1",
      deviceGrantId: "device-grant-1",
      clientInstanceId: "client-instance-1",
      tokenHashSha256: "a".repeat(64),
      expectedGeneration: 4,
    });

    await deps.chatMessages.agentSendChatMessage("session-1", { content: "send" }, undefined, externalCompanion);
    await firstStreamItem(
      deps.chatMessages.agentSendChatMessageStream(
        "session-1",
        { content: "send stream" },
        undefined,
        undefined,
        undefined,
        externalCompanion,
      ),
    );

    expect(gateway.chatTurnRuntime.agentSendChatMessage).toHaveBeenLastCalledWith(
      "session-1",
      { content: "send" },
      { externalCompanion },
    );
    expect(gateway.chatTurnRuntime.agentSendChatMessageStream).toHaveBeenLastCalledWith(
      "session-1",
      { content: "send stream" },
      { abortSignal: undefined, externalCompanion },
    );
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    "awaits the async session status flag before asking for list and search activity (flag %s)",
    async (flag, expected) => {
      const gateway = createGateway();
      gateway.isFeatureEnabled = vi.fn(async () => flag) as never;
      const deps = composeChatRouteDependencies(gateway as never) as any;

      const listed = await deps.chatSessions.listChatSessions({ includeActivity: true });
      const searched = await deps.chatSessions.searchChatSessions({ query: "deploy", includeActivity: true });

      expect(listed.items[0].includeActivity).toBe(expected);
      expect(searched.items[0].includeActivity).toBe(expected);
      expect(gateway.isFeatureEnabled).toHaveBeenCalledWith("chatSessionStatusV1Enabled");
    },
  );

  it("does not read the session status flag when activity is not requested", async () => {
    const gateway = createGateway();
    gateway.isFeatureEnabled = vi.fn(async () => true) as never;
    const deps = composeChatRouteDependencies(gateway as never) as any;

    const listed = await deps.chatSessions.listChatSessions({ limit: 1 });

    expect(listed.items[0].includeActivity).toBe(false);
    expect(gateway.isFeatureEnabled).not.toHaveBeenCalled();
  });

  it("rejects explicit Citadel and workspace mismatches before chat project services run", async () => {
    const gateway = createGateway();
    const deps = composeChatRouteDependencies(gateway as never) as any;

    await expect(deps.chatProjects.listChatProjects("active", 5, "engineering", "personal")).rejects.toThrow(
      /belongs to citadel company, not personal/,
    );
    expect(gateway.chatProjectService.listChatProjects).not.toHaveBeenCalled();
  });

  it("answers 404 from every flag-gated chat route when the async feature flag resolves false", async () => {
    const gateway = createGateway();
    gateway.isFeatureEnabled.mockImplementation(async () => false);
    const forkChatSessionFromTurn = vi.mocked(chatSessionService.forkChatSessionFromTurn);
    forkChatSessionFromTurn.mockClear();
    const deps = composeChatRouteDependencies(gateway as never) as any;

    const gated: Array<[string, () => Promise<unknown>, RegExp]> = [
      [
        "chatTimersV1Enabled",
        () => deps.chatSessions.createChatTimer("session-1", { message: "Reminder" }, "operator"),
        /Chat timer session-1 not found/,
      ],
      ["chatTimersV1Enabled", () => deps.chatSessions.listChatTimers("session-1"), /Chat timer session-1 not found/],
      [
        "chatTimersV1Enabled",
        () => deps.chatSessions.cancelChatTimer("session-1", "timer-1", 2),
        /Chat timer timer-1 not found/,
      ],
      [
        "conversationForksV1Enabled",
        () => deps.chatSessions.forkChatSessionFromTurn("session-1", "turn-1", {}, "operator"),
        /Chat session fork turn-1 not found/,
      ],
      [
        "chatSessionStatusV1Enabled",
        () => deps.chatSessions.getChatSessionStatus("session-1"),
        /Chat session status session-1 not found/,
      ],
    ];
    for (const [flag, call, message] of gated) {
      gateway.isFeatureEnabled.mockClear();
      const rejection = await call().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rejection, flag).toBeInstanceOf(NotFoundError);
      expect((rejection as NotFoundError).httpStatus, flag).toBe(404);
      expect((rejection as Error).message, flag).toMatch(message);
      expect(gateway.isFeatureEnabled).toHaveBeenCalledWith(flag);
    }
    expect(gateway.chatTimerService.create).not.toHaveBeenCalled();
    expect(gateway.chatTimerService.list).not.toHaveBeenCalled();
    expect(gateway.chatTimerService.cancel).not.toHaveBeenCalled();
    expect(forkChatSessionFromTurn).not.toHaveBeenCalled();
    expect(gateway.chatSessionStatusService.getOperatorStatus).not.toHaveBeenCalled();
  });

  it("reaches the owning services once the async feature flags resolve true", async () => {
    const gateway = createGateway();
    const forkChatSessionFromTurn = vi.mocked(chatSessionService.forkChatSessionFromTurn);
    forkChatSessionFromTurn.mockClear();
    const deps = composeChatRouteDependencies(gateway as never) as any;

    await expect(deps.chatSessions.forkChatSessionFromTurn("session-1", "turn-1", {}, "operator")).resolves.toEqual({
      op: "fork",
      sessionId: "session-1",
      turnId: "turn-1",
    });
    await expect(deps.chatSessions.getChatSessionStatus("session-1")).resolves.toEqual({
      sessionId: "session-1",
      status: "idle",
    });
    expect(gateway.isFeatureEnabled).toHaveBeenCalledWith("conversationForksV1Enabled");
    expect(gateway.isFeatureEnabled).toHaveBeenCalledWith("chatSessionStatusV1Enabled");
    expect(forkChatSessionFromTurn).toHaveBeenCalledTimes(1);
    expect(gateway.chatSessionStatusService.getOperatorStatus).toHaveBeenCalledWith("session-1");
  });

  it("saves an approved shortening retry as a request for the next message too", async () => {
    const gateway = createGateway();
    const deps = composeChatRouteDependencies(gateway as never);
    const input = { sessionId: "session-1", actorId: "token:operator-1", request: {} };
    await deps.chatCompactionBreakerActions.createAction(input as never);
    expect(gateway.chatCompactionBreakerActionService.createAction).toHaveBeenCalledWith(input);
    expect(gateway.chatSessionStatusService.contextUsage.saveRequest).toHaveBeenCalledWith("session-1");
  });

  it("forwards bounded session attachment reads to the existing attachment owner", async () => {
    const deps = composeChatRouteDependencies(createGateway() as never);
    const options = { sessionId: "session-1", maxBytes: 4 * 1024 * 1024 };
    await deps.chatAttachments.readChatAttachmentContent("att-spotlight", options);
    expect(chatAttachmentService.readChatAttachmentContent).toHaveBeenCalledWith(
      expect.any(Object),
      "att-spotlight",
      options,
    );
  });

  it("preserves history owner receivers and checks scope before projection for every history route", async () => {
    const calls: string[] = [];
    const gateway = Object.assign(createGateway(), {
      ensureChatMessageProjection: vi.fn(async function (this: unknown, sessionId: string) {
        expect(this).toBe(gateway);
        calls.push(`project:${sessionId}`);
      }),
    });
    Object.assign(gateway.storage.chatSessionMeta, {
      get: async function (this: unknown, sessionId: string) {
        expect(this).toBe(gateway.storage.chatSessionMeta);
        calls.push(`scope:${sessionId}`);
        return { sessionId, workspaceId: "workspace-1" };
      },
    });
    const messageOwner = {
      async listPage(this: unknown, input: unknown) {
        expect(this).toBe(messageOwner);
        calls.push("page");
        expect(input).toMatchObject({ workspaceId: "workspace-1", sessionId: "session-1" });
        return { items: [], cursorState: "start", hasOlder: false };
      },
      async readAnchoredWindow(this: unknown, anchor: unknown, limit: number) {
        expect(this).toBe(messageOwner);
        calls.push("window");
        return { anchor, limit };
      },
      async readHistoryContinuation(this: unknown, input: unknown) {
        expect(this).toBe(messageOwner);
        calls.push("continuation");
        return input;
      },
    };
    Object.assign(gateway.storage, { chatMessages: messageOwner });
    const deps = composeChatRouteDependencies(gateway as never);
    const scope = { workspaceId: "workspace-1", sessionId: "session-1" };
    const anchor = { ...scope, messageId: "message-1", sequence: 4 };
    const continuation = {
      ...scope,
      direction: "older" as const,
      cursorMessageId: "message-1",
      cursorSequence: 4,
      snapshotMaxSequence: 9,
    };
    await deps.chatMessages.listChatMessagePage(scope);
    expect(await deps.chatMessages.readChatHistoryWindow(anchor, 7)).toEqual({ anchor, limit: 7 });
    expect(await deps.chatMessages.readChatHistoryContinuation(continuation)).toEqual(continuation);
    expect(calls).toEqual([
      "scope:session-1",
      "project:session-1",
      "page",
      "scope:session-1",
      "project:session-1",
      "window",
      "scope:session-1",
      "project:session-1",
      "continuation",
    ]);
    calls.length = 0;
    await expect(deps.chatMessages.listChatMessagePage({ ...scope, workspaceId: "foreign" })).rejects.toThrow();
    await expect(deps.chatMessages.readChatHistoryWindow({ ...anchor, workspaceId: "foreign" })).rejects.toThrow();
    await expect(
      deps.chatMessages.readChatHistoryContinuation({ ...continuation, workspaceId: "foreign" }),
    ).rejects.toThrow();
    expect(calls).toEqual(["scope:session-1", "scope:session-1", "scope:session-1"]);
  });
});
