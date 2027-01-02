import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { createHash, generateKeyPairSync, randomInt, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolInvokeRequest, ToolPolicyConfig } from "@goatcitadel/contracts";
import type { AsyncStorage, Storage } from "@goatcitadel/storage";
import { cleanupRecoveredBackgroundProcess } from "./tool-executor/background-process-identity.js";
import { resetGoogleChatAccessTokenCache } from "./tool-executor/google-chat-service-account.js";

vi.mock("node:crypto", { spy: true });

const mocked = vi.hoisted(() => ({
  isBrowserToolName: vi.fn<(name: string) => boolean>(),
  executeBrowserTool: vi.fn<
    (
      toolName: string,
      args: Record<string, unknown>,
      config: ToolPolicyConfig,
      executionContext?: {
        actorId?: string;
        assertBrowserSessionAccess?: unknown;
        sessionId?: string;
        signal?: AbortSignal;
        matchedGrantAllowedHosts?: string[];
        fullWebAccess?: boolean;
      },
    ) => Promise<Record<string, unknown>>
  >(),
}));

vi.mock("./browser-tools.js", () => ({
  isBrowserToolName: mocked.isBrowserToolName,
  executeBrowserTool: mocked.executeBrowserTool,
}));

import {
  executeTool as executeToolWithHooks,
  killAllBackgroundProcesses,
  killBackgroundProcess,
  resolveExecutableCommand,
  resolveFixedOutboundHostsForTool,
  resolveRestrictedCommand,
  setShellExecTimeoutMsForTesting,
  setShellOutputRetentionBytesForTesting,
  type ToolExecutorRuntimeHooks,
} from "./tool-executor.js";
import { createUntrustedContentEnvelope } from "./browser-content-guard.js";
import { channelEnvSecretStandIn } from "./tool-executor/channel-env-secret.test-support.js";
import { googleMailMaterial } from "./tool-executor/google-mail-compose.js";

/** A send reads a connection's variable only through the hook the Gateway supplies, so every test gets a stand-in. */
const executeTool: typeof executeToolWithHooks = (request, config, storage, runtimeHooks = {}) =>
  executeToolWithHooks(request, config, storage, { resolveChannelEnvSecret: channelEnvSecretStandIn, ...runtimeHooks });

const LOCALHOST_HOST = new URL("http://localhost").hostname;
const EXAMPLE_HOST = new URL("https://example.com").hostname;
const LOOPBACK_HOST = new URL("http://127.0.0.1").hostname;
const findPendingApprovalAction = vi.fn(() => undefined);

const storageStub = {
  approvals: {
    get: vi.fn((approvalId: string) => ({
      approvalId,
      kind: "tool",
      riskLevel: "caution",
      status: "approved",
      payload: {},
      preview: {},
      createdAt: new Date().toISOString(),
      explanationStatus: "not_requested",
    })),
  },
  pendingApprovalActions: {
    find: findPendingApprovalAction,
    findFreshPending: vi.fn(() => findPendingApprovalAction()),
  },
} as unknown as Storage & AsyncStorage;

const policyConfig: ToolPolicyConfig = {
  profiles: {
    minimal: ["session.status"],
  },
  tools: {
    profile: "minimal",
    allow: [],
    deny: [],
  },
  agents: {},
  sandbox: {
    writeJailRoots: ["./workspace"],
    readOnlyRoots: ["./skills"],
    networkAllowlist: [LOCALHOST_HOST, EXAMPLE_HOST, LOOPBACK_HOST],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
};

const testWorkspaceRoot = path.resolve(policyConfig.sandbox.writeJailRoots[0] ?? "./workspace", "tool-executor-test");

describe("executeTool", () => {
  beforeEach(() => {
    mocked.isBrowserToolName.mockReset();
    mocked.executeBrowserTool.mockReset();
    vi.mocked(storageStub.approvals.get).mockReset();
    vi.mocked(storageStub.approvals.get).mockImplementation(async (approvalId: string) => ({
      approvalId,
      kind: "tool",
      riskLevel: "caution",
      status: "approved",
      payload: {},
      preview: {},
      createdAt: new Date().toISOString(),
      explanationStatus: "not_requested",
    }));
    vi.mocked(storageStub.pendingApprovalActions.find).mockReset();
    vi.mocked(storageStub.pendingApprovalActions.find).mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.mocked(randomInt).mockReset();
    killAllBackgroundProcesses();
    await removeTestWorkspace(testWorkspaceRoot);
  });

  it("requires the optional-input feature hook and bounded ordinary arguments", async () => {
    const request: ToolInvokeRequest = {
      toolName: "user_input.request",
      sessionId: "sess-1",
      agentId: "assistant",
      args: { title: "Style", question: "Which style?" },
    };
    await expect(executeTool(request, policyConfig, storageStub)).rejects.toThrow("unavailable");
    const assertOptionalUserInputAvailable = vi.fn(async () => undefined);
    expect(await executeTool(request, policyConfig, storageStub, { assertOptionalUserInputAvailable })).toMatchObject({
      status: "optional_input_requested",
      question: "Which style?",
    });
    await expect(
      executeTool({ ...request, args: { ...request.args, required: true } }, policyConfig, storageStub, {
        assertOptionalUserInputAvailable,
      }),
    ).rejects.toThrow("bounded title and question");
    await expect(
      executeTool({ ...request, args: { ...request.args, question: "x".repeat(1001) } }, policyConfig, storageStub, {
        assertOptionalUserInputAvailable,
      }),
    ).rejects.toThrow("bounded title and question");
  });

  it("dispatches browser tools to browser executor", async () => {
    mocked.isBrowserToolName.mockReturnValue(true);
    mocked.executeBrowserTool.mockResolvedValue({
      action: "navigate",
      title: "Example",
    });

    const request: ToolInvokeRequest = {
      toolName: "browser.navigate",
      args: { url: "https://example.com" },
      agentId: "researcher",
      sessionId: "sess-1",
      signal: new AbortController().signal,
    };

    const result = await executeTool(request, policyConfig, storageStub);

    expect(mocked.executeBrowserTool).toHaveBeenCalledWith("browser.navigate", request.args, policyConfig, {
      sessionId: "sess-1",
      signal: request.signal,
      fullWebAccess: true,
      matchedGrantAllowedHosts: undefined,
      actorId: "researcher",
      assertBrowserSessionAccess: undefined,
    });
    expect(result).toMatchObject({ action: "navigate", title: "Example" });
  });

  it("rejects unknown non-browser tools instead of simulating success", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);

    const request: ToolInvokeRequest = {
      toolName: "custom.unknown",
      args: {},
      agentId: "agent",
      sessionId: "sess-2",
    };

    await expect(executeTool(request, policyConfig, storageStub)).rejects.toThrow(
      "Unsupported tool executor: custom.unknown",
    );
  });

  it("adds the fixed WhatsApp Graph host for reaction tools", () => {
    expect(resolveFixedOutboundHostsForTool("whatsapp.react")).toContain("graph.facebook.com");
  });

  it("adds the fixed QQBot and WeCom hosts for channel.send", () => {
    expect(resolveFixedOutboundHostsForTool("channel.send", "qqbot")).toEqual([
      "api.bot.qq.com",
      "sandbox.api.sgroup.qq.com",
      "bots.qq.com",
    ]);
    expect(resolveFixedOutboundHostsForTool("channel.send", "wecom")).toEqual(["qyapi.weixin.qq.com"]);
  });

  it("dispatches session.search to the chat-message repo scoped to the calling session", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const searchMessages = vi.fn(() => [
      {
        workspaceId: "workspace-search",
        messageId: "m1",
        sessionId: "sess-search",
        sequence: 1,
        role: "user",
        content: "deploy the gateway",
        timestamp: "2026-06-01T00:00:00.000Z",
        score: -1.2,
        context: [
          {
            messageId: "m1",
            role: "user",
            content: "deploy the gateway",
            timestamp: "2026-06-01T00:00:00.000Z",
            isHit: true,
          },
        ],
      },
    ]);
    const searchStorage = {
      chatMessages: { searchMessages },
      sessions: { getBySessionId: vi.fn(() => ({ kind: "dm" })) },
      chatSessionMeta: {
        get: vi.fn(() => ({ workspaceId: "workspace-search", includeInHistory: true })),
      },
    } as unknown as Storage & AsyncStorage;

    const request: ToolInvokeRequest = {
      toolName: "session.search",
      args: { query: "gateway deploy", limit: 5 },
      agentId: "agent",
      sessionId: "sess-search",
      workspaceId: "workspace-search",
    };

    const result = await executeTool(request, policyConfig, searchStorage);

    // Default scope is the calling session.
    expect(searchMessages).toHaveBeenCalledWith("gateway deploy", {
      workspaceId: "workspace-search",
      sessionId: "sess-search",
      includeHidden: true,
      limit: 5,
      contextRadius: 0,
    });
    expect(result).toMatchObject({ scope: "session", query: "gateway deploy" });
    expect(Array.isArray(result.hits)).toBe(true);
    expect((result.hits as unknown[]).length).toBe(1);
  });

  it("session.search with scope:all does not pass a sessionId filter", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const searchMessages = vi.fn(() => []);
    const searchStorage = {
      chatMessages: { searchMessages },
      sessions: { getBySessionId: vi.fn(() => ({ kind: "dm" })) },
      chatSessionMeta: {
        get: vi.fn(() => ({ workspaceId: "workspace-search", includeInHistory: true })),
      },
    } as unknown as Storage & AsyncStorage;

    const request: ToolInvokeRequest = {
      toolName: "session.search",
      args: { query: "anything", scope: "all" },
      agentId: "agent",
      sessionId: "sess-search",
      workspaceId: "workspace-search",
    };

    const result = await executeTool(request, policyConfig, searchStorage);

    expect(searchMessages).toHaveBeenCalledWith("anything", {
      workspaceId: "workspace-search",
      includeHidden: false,
      limit: 10,
      contextRadius: 0,
      withoutAgentNotesFor: "sess-search",
    });
    expect(result).toMatchObject({ scope: "all", query: "anything", hits: [] });
  });

  it("session.search fails closed when storage over-returns foreign or hidden hits", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const hit = (workspaceId: string, sessionId: string, messageId: string, sequence: number) => ({
      workspaceId,
      sessionId,
      messageId,
      sequence,
      role: "user" as const,
      content: `Bearer abcdefghijklmnopqrstuvwxyz ${messageId}`,
      timestamp: "2026-06-01T00:00:00.000Z",
      score: -1,
      context: [],
    });
    const searchMessages = vi.fn(() => [
      hit("workspace-search", "visible", "valid", 1),
      hit("workspace-foreign", "foreign", "foreign", 2),
      hit("workspace-search", "hidden", "hidden", 3),
    ]);
    const searchStorage = {
      chatMessages: { searchMessages },
      agentNotes: { hasUsedNotes: vi.fn(() => false) },
      sessions: { getBySessionId: vi.fn(() => ({ kind: "dm" })) },
      chatSessionMeta: {
        get: vi.fn((sessionId: string) =>
          sessionId === "foreign"
            ? { workspaceId: "workspace-foreign", includeInHistory: true }
            : { workspaceId: "workspace-search", includeInHistory: sessionId !== "hidden" },
        ),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "session.search",
        args: { query: "token", scope: "all" },
        agentId: "agent",
        sessionId: "sess-search",
        workspaceId: "workspace-search",
      },
      policyConfig,
      searchStorage,
    );

    const hits = result.hits as Array<Record<string, unknown>>;
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ workspaceId: "workspace-search", sessionId: "visible", messageId: "valid" });
    expect(JSON.stringify(hits)).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(hits[0]).not.toHaveProperty("content");
    expect(hits[0]).not.toHaveProperty("context");
  });

  it("session.history preserves the exact anchor while bounding and redacting provider output", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const oversized = `${"😀".repeat(5_000)} Bearer abcdefghijklmnopqrstuvwxyz`;
    const source = Array.from({ length: 7 }, (_, index) => ({
      sequence: index + 1,
      isAnchor: index === 3,
      message: {
        messageId: `m${index + 1}`,
        sessionId: "sess-search",
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        actorType: index % 2 === 0 ? ("user" as const) : ("agent" as const),
        actorId: "private-actor",
        content: oversized,
        timestamp: `2026-06-01T00:00:0${index}.000Z`,
        parts: [{ type: "text" as const, text: "private part" }],
        attachments: [{ attachmentId: "private-attachment", fileName: "secret.txt" }],
      },
    }));
    const readAnchoredWindow = vi.fn(() => ({
      anchor: {
        workspaceId: "workspace-search",
        sessionId: "sess-search",
        messageId: "m4",
        sequence: 4,
        state: "found" as const,
      },
      items: source,
      snapshotMaxSequence: 7,
      hasOlder: false,
      hasNewer: false,
    }));
    const historyStorage = {
      chatMessages: { readAnchoredWindow },
      sessions: { getBySessionId: vi.fn(() => ({ kind: "dm" })) },
      chatSessionMeta: {
        get: vi.fn(() => ({ workspaceId: "workspace-search", includeInHistory: true })),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "session.history",
        args: { messageId: "m4", sequence: 4, limit: 7 },
        agentId: "agent",
        sessionId: "sess-search",
        workspaceId: "workspace-search",
      },
      policyConfig,
      historyStorage,
    );

    const serialized = JSON.stringify(result);
    const items = result.items as Array<{ isAnchor: boolean; message: { content: string; contentTruncated?: true } }>;
    const anchors = items.filter((entry) => entry.isAnchor);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatchObject({ sequence: 4, message: { messageId: "m4" } });
    expect(result.anchor).toMatchObject({
      workspaceId: "workspace-search",
      sessionId: "sess-search",
      messageId: "m4",
      sequence: 4,
      state: "found",
    });
    const measuredBytes = Buffer.byteLength(JSON.stringify(items), "utf8");
    expect(result.byteLength).toBe(measuredBytes);
    expect(measuredBytes).toBeLessThanOrEqual(64 * 1024);
    expect(result.truncated).toBe(true);
    expect(result.hasOlder).toBe(true);
    expect(result.hasNewer).toBe(true);
    expect(result.anchorExceededByteLimit).toBeUndefined();
    expect(items.some((entry) => entry.message.contentTruncated)).toBe(true);
    expect(serialized).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(serialized).not.toContain("private-attachment");
    expect(serialized).not.toContain("private-actor");
    expect(serialized).not.toContain("�");
  });

  it("session.history denies cross-workspace and hidden cross-session targets", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const readAnchoredWindow = vi.fn();
    const historyStorage = {
      chatMessages: { readAnchoredWindow },
      sessions: { getBySessionId: vi.fn(() => ({ kind: "dm" })) },
      chatSessionMeta: {
        get: vi.fn((sessionId: string) =>
          sessionId === "caller"
            ? { workspaceId: "workspace-search", includeInHistory: true }
            : sessionId === "hidden"
              ? { workspaceId: "workspace-search", includeInHistory: false }
              : { workspaceId: "workspace-foreign", includeInHistory: true },
        ),
      },
    } as unknown as Storage & AsyncStorage;
    const base = {
      toolName: "session.history",
      agentId: "agent",
      sessionId: "caller",
      workspaceId: "workspace-search",
    } as const;

    await expect(
      executeTool(
        { ...base, args: { sessionId: "foreign", messageId: "m1", sequence: 1 } },
        policyConfig,
        historyStorage,
      ),
    ).rejects.toThrow(/unavailable/i);
    await expect(
      executeTool(
        { ...base, args: { sessionId: "hidden", messageId: "m1", sequence: 1 } },
        policyConfig,
        historyStorage,
      ),
    ).rejects.toThrow(/unavailable/i);
    expect(readAnchoredWindow).not.toHaveBeenCalled();
  });

  it("session.search returns empty without hitting the repo for a blank query", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const searchMessages = vi.fn(() => []);
    const searchStorage = { chatMessages: { searchMessages } } as unknown as Storage & AsyncStorage;

    const request: ToolInvokeRequest = {
      toolName: "session.search",
      args: { query: "   " },
      agentId: "agent",
      sessionId: "sess-search",
    };

    const result = await executeTool(request, policyConfig, searchStorage);

    expect(searchMessages).not.toHaveBeenCalled();
    expect(result).toMatchObject({ scope: "session", query: "", hits: [] });
  });

  it("blocks tool side effects that contain an active browser canary", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const envelope = createUntrustedContentEnvelope("browser.extract", "hostile page text");
    const request: ToolInvokeRequest = {
      toolName: "fs.write",
      args: { path: path.join(testWorkspaceRoot, "leak.txt"), content: envelope.canary },
      agentId: "agent",
      sessionId: "sess-browser-guard",
    };

    await expect(executeTool(request, policyConfig, storageStub)).rejects.toThrow(
      /Browser content guard blocked tool args/i,
    );
  });

  it("executes shell commands via execFile parsing", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const request: ToolInvokeRequest = {
      toolName: "shell.exec",
      args: { command: "node -e \"process.stdout.write('ok')\"" },
      agentId: "agent",
      sessionId: "sess-3",
    };

    const result = await executeTool(request, policyConfig, storageStub);
    expect(result).toMatchObject({
      command: request.args.command,
      executable: "node",
      exitCode: 0,
    });
    expect(String(result.stdout ?? "")).toContain("ok");
  });

  it("preserves single- and double-quoted empty command arguments", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const result = await executeTool(
      {
        toolName: "shell.exec",
        args: { command: `node -e "console.log(JSON.stringify(process.argv.slice(1)))" '' label ""` },
        agentId: "agent",
        sessionId: "sess-empty-args",
      },
      policyConfig,
      storageStub,
    );
    expect(JSON.parse(String(result.stdout))).toEqual(["", "label", ""]);
  });

  it.runIf(process.platform === "win32")("preserves quoted and unquoted UNC arguments", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const unc = String.raw`\\server\share\file.txt`;
    const withSpaces = String.raw`\\server\shared folder\file.txt`;
    const result = await executeTool(
      {
        toolName: "shell.exec",
        args: { command: `node -e "console.log(JSON.stringify(process.argv.slice(1)))" "${withSpaces}" ${unc}` },
        agentId: "agent",
        sessionId: "sess-unc-args",
      },
      policyConfig,
      storageStub,
    );
    expect(JSON.parse(String(result.stdout))).toEqual([withSpaces, unc]);
  });

  it("preserves backslashes within a single-quoted command argument", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const literal = String.raw`C:\temp\\literal\"quote`;
    const result = await executeTool(
      {
        toolName: "shell.exec",
        args: { command: `node -e "console.log(JSON.stringify(process.argv[1]))" '${literal}'` },
        agentId: "agent",
        sessionId: "sess-single-quoted-literal",
      },
      policyConfig,
      storageStub,
    );
    expect(JSON.parse(String(result.stdout))).toBe(literal);
  });

  it("reads a targeted file range", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const filePath = path.join(testWorkspaceRoot, "sample.ts");
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, ["alpha", "beta", "gamma", "delta"].join("\n"), "utf8");

    const request: ToolInvokeRequest = {
      toolName: "file.read_range",
      args: { path: filePath, startLine: 2, endLine: 3 },
      agentId: "agent",
      sessionId: "sess-range",
    };

    const result = await executeTool(request, policyConfig, storageStub);
    expect(result).toMatchObject({
      path: filePath,
      startLine: 2,
      endLine: 3,
      lineCount: 2,
      content: "beta\ngamma",
    });
  });

  it("allows outside-root file reads when a matching grant allows wildcard paths", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const filePath = path.join(os.tmpdir(), `tool-executor-outside-${randomUUID()}.ts`);
    await fs.writeFile(filePath, ["one", "two", "three"].join("\n"), "utf8");

    const storageWithGrant = {
      toolGrants: {
        listActive: vi.fn(() => [
          {
            grantId: "grant-1",
            toolPattern: "file.read_range",
            decision: "allow",
            scope: "session",
            scopeRef: "sess-grant",
            grantType: "persistent",
            constraints: { allowedPaths: ["*"] },
            createdBy: "test",
            createdAt: new Date().toISOString(),
          },
        ]),
      },
    } as unknown as Storage & AsyncStorage;

    try {
      const result = await executeTool(
        {
          toolName: "file.read_range",
          args: { path: filePath, startLine: 1, endLine: 2 },
          agentId: "agent",
          sessionId: "sess-grant",
        },
        policyConfig,
        storageWithGrant,
      );

      expect(result).toMatchObject({
        path: filePath,
        startLine: 1,
        endLine: 2,
        content: "one\ntwo",
      });
    } finally {
      await fs.rm(filePath, { force: true });
    }
  });

  it("uses the database-active grant listing during physical file execution", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const filePath = path.join(os.tmpdir(), `tool-executor-uncapped-grant-${randomUUID()}.ts`);
    await fs.writeFile(filePath, ["one", "two", "three"].join("\n"), "utf8");
    const nonMatchingGrants = Array.from({ length: 500 }, (_, index) => ({
      grantId: `grant-other-${index}`,
      toolPattern: "file.write",
      decision: "allow",
      scope: "session",
      scopeRef: "sess-grant",
      grantType: "persistent",
      constraints: { allowedPaths: ["*"] },
      createdBy: "test",
      createdAt: new Date(Date.UTC(2026, 2, 22, 12, 0, index + 1)).toISOString(),
    }));
    const grants = [
      ...nonMatchingGrants,
      {
        grantId: "grant-old-read",
        toolPattern: "file.read_range",
        decision: "allow",
        scope: "session",
        scopeRef: "sess-grant",
        grantType: "persistent",
        constraints: { allowedPaths: ["*"] },
        createdBy: "test",
        createdAt: "2026-03-22T12:00:00.000Z",
      },
    ];
    const listActive = vi.fn((scope: string, scopeRef: string) =>
      scope === "session" && scopeRef === "sess-grant" ? grants : [],
    );
    const storageWithGrant = {
      toolGrants: { listActive },
    } as unknown as Storage & AsyncStorage;

    try {
      const result = await executeTool(
        {
          toolName: "file.read_range",
          args: { path: filePath, startLine: 1, endLine: 1 },
          agentId: "agent",
          sessionId: "sess-grant",
        },
        policyConfig,
        storageWithGrant,
      );

      expect(result).toMatchObject({ path: filePath, content: "one" });
      expect(listActive).toHaveBeenCalledWith("session", "sess-grant");
    } finally {
      await fs.rm(filePath, { force: true });
    }
  });

  it("matches missing grant paths by platform case rules while rejecting sibling prefixes", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    // With no realpath yet, the lexical comparison must agree with engine admission.
    const root = path.join(os.tmpdir(), `grant-${randomUUID()}`);
    const grant = {
      grantId: "grant-stat",
      toolPattern: "fs.stat",
      decision: "allow",
      scope: "session",
      scopeRef: "sess-grant",
      grantType: "persistent",
      constraints: { allowedPaths: [path.join(root, "Granted")] },
    };
    const storage = {
      toolGrants: { findActive: vi.fn(() => grant), listActive: vi.fn(() => []) },
    } as unknown as AsyncStorage;
    const stat = (target: string) =>
      executeTool(
        {
          toolName: "fs.stat",
          args: { path: target },
          agentId: "agent",
          sessionId: "sess-grant",
          policyContext: { matchedGrantId: grant.grantId },
        },
        policyConfig,
        storage,
      );
    await expect(stat(path.join(root, "Granted-sibling", "a"))).rejects.toThrow(/outside read allowlist/i);
    const mixed = path.join(root, "granted", "a");
    if (process.platform === "win32") {
      await expect(stat(mixed.toLowerCase())).rejects.toThrow(/ENOENT/);
    } else {
      await expect(stat(mixed)).rejects.toThrow(/outside read allowlist/i);
    }
  });

  it("uses the matched consumed grant path constraints during execution", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `tool-executor-consumed-grant-${randomUUID()}-`));
    const grantedRoot = path.join(root, "granted");
    const sourcePath = path.join(grantedRoot, "notes.md");
    await fs.mkdir(grantedRoot, { recursive: true });
    await fs.writeFile(sourcePath, "# Granted\n\nOne-time grant content.", "utf8");
    const grant = {
      grantId: "grant-consumed-path",
      toolPattern: "docs.ingest",
      decision: "allow" as const,
      scope: "session" as const,
      scopeRef: "sess-grant",
      grantType: "one_time" as const,
      constraints: { allowedPaths: [grantedRoot] },
      createdBy: "test",
      createdAt: new Date().toISOString(),
      usesRemaining: 0,
    };
    const { storage: knowledgeHarness } = createExecutorKnowledgeHarness();
    const storageWithConsumedGrant = {
      toolGrants: {
        findActive: vi.fn(() => grant),
        listActive: vi.fn(() => []),
      },
      knowledge: knowledgeHarness.knowledge,
    } as unknown as Storage & AsyncStorage;

    try {
      const result = await executeTool(
        {
          toolName: "docs.ingest",
          args: { sourceType: "file", source: sourcePath, namespace: "research" },
          agentId: "agent",
          sessionId: "sess-grant",
          policyContext: { matchedGrantId: "grant-consumed-path" },
        },
        policyConfig,
        storageWithConsumedGrant,
      );

      expect(result.document).toMatchObject({ sourceRef: sourcePath });
      expect(storageWithConsumedGrant.toolGrants.listActive).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not let scoped read grants bypass realpath checks through a symlinked child path", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `tool-executor-grant-realpath-${randomUUID()}-`));
    const grantedRoot = path.join(root, "granted");
    const outsideRoot = path.join(root, "outside");
    const linkPath = path.join(grantedRoot, "linked");
    await fs.mkdir(grantedRoot, { recursive: true });
    await fs.mkdir(outsideRoot, { recursive: true });
    await fs.writeFile(path.join(outsideRoot, "secret.txt"), "outside secret", "utf8");
    await fs.symlink(outsideRoot, linkPath, "junction");

    const storageWithGrant = {
      toolGrants: {
        listActive: vi.fn(() => [
          {
            grantId: "grant-realpath",
            toolPattern: "file.read_range",
            decision: "allow",
            scope: "session",
            scopeRef: "sess-grant",
            grantType: "persistent",
            constraints: { allowedPaths: [grantedRoot] },
            createdBy: "test",
            createdAt: new Date().toISOString(),
          },
        ]),
      },
    } as unknown as Storage & AsyncStorage;

    try {
      await expect(
        executeTool(
          {
            toolName: "file.read_range",
            args: { path: path.join(linkPath, "secret.txt"), startLine: 1, endLine: 1 },
            agentId: "agent",
            sessionId: "sess-grant",
          },
          policyConfig,
          storageWithGrant,
        ),
      ).rejects.toThrow(/outside read allowlist/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not let scoped read grants widen full-disk read execution through a symlinked child path", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `tool-executor-grant-full-disk-${randomUUID()}-`));
    const grantedRoot = path.join(root, "granted");
    const outsideRoot = path.join(root, "outside");
    const linkPath = path.join(grantedRoot, "linked");
    await fs.mkdir(grantedRoot, { recursive: true });
    await fs.mkdir(outsideRoot, { recursive: true });
    await fs.writeFile(path.join(outsideRoot, "secret.txt"), "outside secret", "utf8");
    await fs.symlink(outsideRoot, linkPath, "junction");

    const storageWithGrant = {
      toolGrants: {
        listActive: vi.fn(() => [
          {
            grantId: "grant-full-disk-realpath",
            toolPattern: "file.read_range",
            decision: "allow",
            scope: "session",
            scopeRef: "sess-grant",
            grantType: "persistent",
            constraints: { allowedPaths: [grantedRoot] },
            createdBy: "test",
            createdAt: new Date().toISOString(),
          },
        ]),
      },
    } as unknown as Storage & AsyncStorage;

    try {
      await expect(
        executeTool(
          {
            toolName: "file.read_range",
            args: { path: path.join(linkPath, "secret.txt"), startLine: 1, endLine: 1 },
            agentId: "agent",
            sessionId: "sess-grant",
          },
          {
            ...policyConfig,
            sandbox: {
              ...policyConfig.sandbox,
              writeJailRoots: [grantedRoot],
              readOnlyRoots: [],
              readAccessMode: "full_disk",
            },
          },
          storageWithGrant,
        ),
      ).rejects.toThrow(/outside read allowlist/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("applies workspace-scoped read grants during physical file execution", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const filePath = path.join(os.tmpdir(), `tool-executor-workspace-${randomUUID()}.ts`);
    await fs.writeFile(filePath, ["red", "green", "blue"].join("\n"), "utf8");

    const storageWithGrant = {
      toolGrants: {
        listActive: vi.fn((scope: string, scopeRef: string) => {
          if (scope !== "workspace" || scopeRef !== "workspace-1") {
            return [];
          }
          return [
            {
              grantId: "grant-workspace-1",
              toolPattern: "file.read_range",
              decision: "allow",
              scope: "workspace",
              scopeRef: "workspace-1",
              grantType: "persistent",
              constraints: { allowedPaths: ["*"] },
              createdBy: "test",
              createdAt: new Date().toISOString(),
            },
          ];
        }),
      },
    } as unknown as Storage & AsyncStorage;

    try {
      const result = await executeTool(
        {
          toolName: "file.read_range",
          args: { path: filePath, startLine: 1, endLine: 2 },
          agentId: "agent",
          sessionId: "sess-workspace",
          workspaceId: "workspace-1",
        },
        policyConfig,
        storageWithGrant,
      );

      expect(result).toMatchObject({
        path: filePath,
        startLine: 1,
        endLine: 2,
        content: "red\ngreen",
      });
      expect(storageWithGrant.toolGrants.listActive).toHaveBeenCalledWith("workspace", "workspace-1");
    } finally {
      await fs.rm(filePath, { force: true });
    }
  });

  it("allows outside-root file reads only when approval context matches a pending approval action", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const filePath = path.join(os.tmpdir(), `tool-executor-approved-${randomUUID()}.ts`);
    await fs.writeFile(filePath, ["alpha", "beta"].join("\n"), "utf8");
    vi.mocked(storageStub.pendingApprovalActions.find).mockResolvedValue({
      approvalId: "apr_read_123",
      actionType: "tool.invoke",
      request: {
        toolName: "file.read_range",
        args: { path: filePath, startLine: 1, endLine: 2 },
        agentId: "agent",
        sessionId: "sess-approved-read",
      },
      createdAt: "2026-03-21T00:00:00.000Z",
      expiresAt: "2099-03-21T00:15:00.000Z",
      resolutionStatus: "pending",
    });

    try {
      const result = await executeTool(
        {
          toolName: "file.read_range",
          args: { path: filePath, startLine: 1, endLine: 2 },
          agentId: "agent",
          sessionId: "sess-approved-read",
          consentContext: {
            source: "ui",
            reason: "approval:apr_read_123",
          },
        },
        {
          ...policyConfig,
          sandbox: {
            ...policyConfig.sandbox,
            readAccessMode: "approval_required",
          },
        },
        storageStub,
      );

      expect(result).toMatchObject({
        path: filePath,
        content: "alpha\nbeta",
      });
    } finally {
      await fs.rm(filePath, { force: true });
    }
  });

  it("does not let approval context bypass roots-only read posture", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const filePath = path.join(os.tmpdir(), `tool-executor-roots-only-${randomUUID()}.ts`);
    await fs.writeFile(filePath, ["alpha", "beta"].join("\n"), "utf8");
    vi.mocked(storageStub.pendingApprovalActions.find).mockResolvedValue({
      approvalId: "apr_roots_only",
      actionType: "tool.invoke",
      request: {
        toolName: "file.read_range",
        args: { path: filePath, startLine: 1, endLine: 2 },
        agentId: "agent",
        sessionId: "sess-roots-only",
      },
      createdAt: "2026-03-21T00:00:00.000Z",
      expiresAt: "2099-03-21T00:15:00.000Z",
      resolutionStatus: "pending",
    });

    try {
      await expect(
        executeTool(
          {
            toolName: "file.read_range",
            args: { path: filePath, startLine: 1, endLine: 2 },
            agentId: "agent",
            sessionId: "sess-roots-only",
            consentContext: {
              source: "ui",
              reason: "approval:apr_roots_only",
            },
            policyContext: {
              permissionProfile: {
                profileId: "profile-approval-reads",
                label: "Approval reads",
                approvalMode: "approve_risky",
                readAccessMode: "approval_required",
              } as never,
            },
          },
          {
            ...policyConfig,
            sandbox: {
              ...policyConfig.sandbox,
              readAccessMode: "roots_only",
            },
          },
          storageStub,
        ),
      ).rejects.toThrow(/outside read allowlist/i);
    } finally {
      await fs.rm(filePath, { force: true });
    }
  });

  it("searches code content with code.search", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const filePath = path.join(testWorkspaceRoot, "src", "service.ts");
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "export const failureGuidance = 'retry';\n", "utf8");

    const request: ToolInvokeRequest = {
      toolName: "code.search",
      args: { path: testWorkspaceRoot, query: "failureGuidance" },
      agentId: "agent",
      sessionId: "sess-search",
    };

    const result = await executeTool(request, policyConfig, storageStub);
    expect(result).toMatchObject({
      path: testWorkspaceRoot,
      pattern: "failureGuidance",
      count: 1,
    });
    expect(Array.isArray(result.matches)).toBe(true);
    expect((result.matches as Array<Record<string, unknown>>)[0]?.path).toBe(filePath);
  });

  it("skips eval-assets from root code searches but allows explicit eval-assets searches", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const packPath = path.join(testWorkspaceRoot, "eval-assets", "goatcitadel_prompt_pack_v4_agentic_focused.md");
    await fs.mkdir(path.dirname(packPath), { recursive: true });
    await fs.writeFile(packPath, "unique-eval-self-reference\n", "utf8");

    const rootResult = await executeTool(
      {
        toolName: "code.search",
        args: { path: testWorkspaceRoot, query: "unique-eval-self-reference" },
        agentId: "agent",
        sessionId: "sess-eval-assets-root-search",
      },
      policyConfig,
      storageStub,
    );
    expect(rootResult).toMatchObject({
      path: testWorkspaceRoot,
      pattern: "unique-eval-self-reference",
      count: 0,
    });

    const explicitResult = await executeTool(
      {
        toolName: "code.search",
        args: { path: path.dirname(packPath), query: "unique-eval-self-reference" },
        agentId: "agent",
        sessionId: "sess-eval-assets-explicit-search",
      },
      policyConfig,
      storageStub,
    );
    expect(explicitResult).toMatchObject({
      path: path.dirname(packPath),
      pattern: "unique-eval-self-reference",
      count: 1,
    });
    expect((explicitResult.matches as Array<Record<string, unknown>>)[0]?.path).toBe(packPath);
  });

  it("searches file names with code.search_files", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    // Fixture name is deliberately synthetic (not a real module name) so
    // repo-wide renames can never desync it from the query below.
    const filePath = path.join(testWorkspaceRoot, "src", "sample-orchestrator.test.ts");
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "test('ok')\n", "utf8");

    const request: ToolInvokeRequest = {
      toolName: "code.search_files",
      args: { path: testWorkspaceRoot, query: "orchestrator" },
      agentId: "agent",
      sessionId: "sess-files",
    };

    const result = await executeTool(request, policyConfig, storageStub);
    expect(result).toMatchObject({
      path: testWorkspaceRoot,
      query: "orchestrator",
      count: 1,
    });
    expect((result.matches as Array<Record<string, unknown>>)[0]?.path).toBe(filePath);
  });

  it("reads saved memory entries with memory.read", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const searchMemory = vi.fn(async () => ({
      namespace: "user",
      query: "dark mode",
      items: [
        {
          docId: "doc-1",
          title: "Preferences",
          snippet: "User prefers dark mode and vim keybindings.",
        },
      ],
    }));

    const request: ToolInvokeRequest = {
      toolName: "memory.read",
      args: { namespace: "user", query: "dark mode" },
      agentId: "agent",
      sessionId: "sess-memory-read",
    };

    const result = await executeTool(request, policyConfig, storageStub, { searchMemory });
    expect(searchMemory).toHaveBeenCalledWith(request);
    expect(result).toMatchObject({
      namespace: "user",
      query: "dark mode",
    });
    expect(Array.isArray(result.items)).toBe(true);
    expect((result.items as Array<Record<string, unknown>>)[0]).toMatchObject({
      docId: "doc-1",
      title: "Preferences",
    });
    expect(String((result.items as Array<Record<string, unknown>>)[0]?.snippet ?? "")).toContain("dark mode");
  });

  it("builds citation bundles without failing when sources are provided", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const request: ToolInvokeRequest = {
      toolName: "citations.build",
      args: {
        sources: [
          {
            title: "Express release notes",
            url: "https://expressjs.com/",
            description: "Latest stable release notes",
            sourceType: "web",
          },
        ],
      },
      agentId: "agent",
      sessionId: "sess-citations",
    };

    const result = await executeTool(request, policyConfig, storageStub);
    expect(result).toMatchObject({
      count: 1,
    });
    expect(Array.isArray(result.results)).toBe(true);
    expect((result.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      title: "Express release notes",
      url: "https://expressjs.com/",
      sourceType: "web",
    });
  });

  it("starts background shell commands without blocking", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const request: ToolInvokeRequest = {
      toolName: "shell.exec_background",
      args: { command: 'node -e "setTimeout(() => process.exit(0), 50)"' },
      agentId: "agent",
      sessionId: "sess-bg",
    };

    const result = await executeTool(request, policyConfig, storageStub);
    expect(result).toMatchObject({
      command: request.args.command,
      executable: "node",
      detached: true,
      started: true,
    });
    expect(typeof result.pid).toBe("number");
  });

  it.runIf(process.platform === "win32")(
    "returns a retained exact Windows process identity from the real background executor",
    async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const owner = { sessionId: "background-identity-session", turnId: "background-identity-turn" };
      const result = await executeTool(
        {
          toolName: "shell.exec_background",
          ...owner,
          agentId: "agent",
          args: { command: `"${process.execPath}" -e "setInterval(() => {}, 1000)"` },
        },
        policyConfig,
        storageStub,
      );
      let terminated = false;
      try {
        expect(result).toMatchObject({
          started: true,
          restartCleanup: "identity_bound_process_only",
          processIdentity: { ...owner, pid: result.pid, platform: "win32", version: "background-process.identity.v1" },
        });
        const retained = JSON.parse(JSON.stringify(result));
        expect(await cleanupRecoveredBackgroundProcess(retained.processIdentity, owner)).toBe("terminated");
        terminated = true;
      } finally {
        if (!terminated && typeof result.pid === "number") killBackgroundProcess(result.pid);
      }
    },
    45_000,
  );

  it("runs shell commands from the provided cwd", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const packageDir = path.join(testWorkspaceRoot, "runner");
    await fs.mkdir(packageDir, { recursive: true });

    const request: ToolInvokeRequest = {
      toolName: "shell.exec",
      args: { command: 'node -e "process.stdout.write(process.cwd())"', cwd: packageDir },
      agentId: "agent",
      sessionId: "sess-runner",
    };

    const result = await executeTool(request, policyConfig, storageStub);
    expect(result).toMatchObject({
      cwd: packageDir,
      executable: "node",
      exitCode: 0,
    });
    expect(String(result.stdout ?? "")).toContain(packageDir);
  });

  it("runs restricted tools from the provided cwd", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const packageDir = path.join(testWorkspaceRoot, "restricted-runner");
    await fs.mkdir(packageDir, { recursive: true });
    await fs.writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify(
        {
          name: "restricted-runner",
          private: true,
          scripts: {
            test: 'node -e "process.stdout.write(process.cwd())"',
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const request: ToolInvokeRequest = {
      toolName: "tests.run",
      args: { manager: "npm", cwd: packageDir },
      agentId: "agent",
      sessionId: "sess-restricted-cwd",
    };

    const result = await executeTool(request, policyConfig, storageStub);
    expect(result).toMatchObject({
      manager: "npm",
      kind: "test",
      cwd: packageDir,
    });
    expect(String(result.stdout ?? "")).toContain(packageDir);
    // Keep the real npm boundary: under the full Windows V8 coverage wave its
    // cold process startup can exceed 15 seconds even though the restricted
    // runner remains inside its independent 120-second production deadline.
  }, 45_000);

  it("rejects an npm filter before spawning a package script", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const beforeProcessSpawn = vi.fn();
    await expect(
      executeTool(
        toolRequest("tests.run", { manager: "npm", filter: "@goatcitadel/gateway" }),
        policyConfig,
        storageStub,
        { beforeProcessSpawn },
      ),
    ).rejects.toThrow(/filter option requires pnpm/u);
    expect(beforeProcessSpawn).not.toHaveBeenCalled();
  });

  it("includes stdout when a restricted script fails", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const cwd = path.join(testWorkspaceRoot, "restricted-failure");
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(
      path.join(cwd, "package.json"),
      JSON.stringify({ scripts: { test: "echo assertion failed && exit 7" } }),
    );
    await expect(
      executeTool(
        { toolName: "tests.run", args: { cwd, manager: "npm" }, agentId: "agent", sessionId: "sess-test-failure" },
        policyConfig,
        storageStub,
      ),
    ).rejects.toThrow(/exit code 7[\s\S]*stdout:[\s\S]*\nassertion failed[ \t]*\r?\n/u);
  }, 45_000);

  it("passes Windows package-manager arguments directly to Node regardless of ComSpec", () => {
    vi.stubEnv("ComSpec", "C:\\untrusted\\cmd.exe");
    vi.stubEnv("PNPM_HOME", ".");
    vi.stubEnv("PATH", ".;node_modules\\.bin");
    try {
      const args = ["--filter", "workspace/pkg", "run", "test"];
      const restricted = resolveRestrictedCommand("pnpm", args, "win32");
      expect(restricted.file).toBe(process.execPath);
      expect(restricted.args[0]).toMatch(/[\\/]pnpm\.(?:cjs|js)$/i);
      expect(restricted.args.slice(1)).toEqual(args);
      const npm = resolveExecutableCommand("npm", ["run", "test:unit", "--", "path with spaces"], "win32");
      expect(npm.file).toBe(process.execPath);
      expect(npm.args[0]).toMatch(/[\\/]npm-cli\.js$/i);
      expect(npm.args.slice(1)).toEqual(["run", "test:unit", "--", "path with spaces"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.runIf(process.platform === "win32")("uses a standalone pnpm executable without a shell", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "pnpm standalone "));
    const executable = path.join(home, "pnpm.exe");
    try {
      await fs.writeFile(executable, "");
      const args = ["run", "a&b", "two words"];
      vi.stubEnv("PNPM_HOME", home);
      vi.stubEnv("PATH", "");
      expect(resolveRestrictedCommand("pnpm", args)).toEqual({ file: executable, args });
      vi.stubEnv("PNPM_HOME", "");
      vi.stubEnv("PATH", home);
      expect(resolveExecutableCommand("pnpm", args)).toEqual({ file: executable, args });
      vi.stubEnv("PATH", ".");
      expect(resolveExecutableCommand("pnpm", args).file).toBe(process.execPath);
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it("refuses double quotes in Windows package-manager arguments", () => {
    // A package manager may relaunch itself through a version-specific shim.
    for (const value of ['x" & echo INJECTED & "y', '"&echo INJECTED', 'q\\" | more', 'two "words"']) {
      expect(() => resolveExecutableCommand("npm", ["run", "x", value], "win32")).toThrow(/double quotes/);
      expect(() => resolveRestrictedCommand("pnpm", ["run", value], "win32")).toThrow(/double quotes/);
    }
    expect(resolveExecutableCommand("npm", ["run", "x", 'two "words"'], "linux")).toEqual({
      file: "npm",
      args: ["run", "x", 'two "words"'],
    });
    expect(resolveExecutableCommand("node", ["-e", 'console.log("hi")'], "win32")).toEqual({
      file: "node",
      args: ["-e", 'console.log("hi")'],
    });
  });

  it("runs restricted package-manager commands directly on non-Windows platforms", () => {
    const resolved = resolveRestrictedCommand("npm", ["run", "lint"], "linux");

    expect(resolved).toEqual({
      file: "npm",
      args: ["run", "lint"],
    });
  });

  it("rejects ambiguous pnpm relaunch arguments only on Windows", () => {
    for (const arg of ["single trailing \\", "nested\\\\path", "50% off"]) {
      expect(() => resolveExecutableCommand("pnpm", ["run", arg], "win32")).not.toThrow();
    }
    expect(() => resolveExecutableCommand("pnpm", ["run", "\\".repeat(3)], "win32")).toThrow(/cannot preserve/);
    for (const arg of ["%PATH%", "prefix%TEMP%suffix", "two trailing \\\\"]) {
      expect(() => resolveExecutableCommand("pnpm", ["run", arg], "win32")).toThrow(/cannot preserve/);
      expect(resolveExecutableCommand("pnpm", ["run", arg], "linux").args).toEqual(["run", arg]);
      expect(resolveExecutableCommand("npm", ["run", arg], "win32").args.slice(1)).toEqual(["run", arg]);
    }
  });

  it.runIf(process.platform === "win32")("round-trips literal Windows package-manager arguments", async () => {
    const cwd = path.join(testWorkspaceRoot, "package-manager-argv");
    await fs.mkdir(cwd, { recursive: true });
    const echo = path.join(cwd, "argv.cjs");
    await fs.writeFile(echo, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const values = [
      "a&b",
      "50% off",
      "!PATH!",
      "^mark",
      "a^&b",
      "",
      "end \\",
      "a|b",
      "a<b",
      "a>b",
      "(x)",
      "' & echo INJECTED & '",
    ];
    const resolved = resolveExecutableCommand("pnpm", ["exec", process.execPath, echo, ...values]);
    const result = spawnSync(resolved.file, resolved.args, {
      cwd,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(values);
  });

  it("terminates a running restricted package script when its request is cancelled", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const cwd = path.join(testWorkspaceRoot, "restricted-package-cancel");
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(cwd, "package.json"), JSON.stringify({ scripts: { lint: "node fixture.cjs" } }));
    await fs.writeFile(
      path.join(cwd, "fixture.cjs"),
      'require("node:fs").writeFileSync("started", "ready"); setInterval(() => {}, 1000);',
    );
    const controller = new AbortController();
    const outcome = executeTool(
      {
        toolName: "lint.run",
        args: { cwd, manager: "pnpm" },
        agentId: "agent",
        sessionId: "sess-restricted-package-cancel",
        signal: controller.signal,
      },
      policyConfig,
      storageStub,
    ).catch((error: unknown) => error);
    try {
      await vi.waitFor(
        async () => {
          expect(await fs.readFile(path.join(cwd, "started"), "utf8")).toBe("ready");
        },
        { timeout: 8_000, interval: 50 },
      );
      controller.abort();
      expect(await outcome).toMatchObject({ message: expect.stringContaining("aborted; process tree killed") });
    } finally {
      controller.abort();
      await outcome;
    }
  }, 15_000);

  it("runs pnpm-backed restricted tools as package scripts", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const packageDir = path.join(testWorkspaceRoot, "restricted-pnpm-runner");
    await fs.mkdir(packageDir, { recursive: true });
    await fs.writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify(
        {
          name: "restricted-pnpm-runner",
          private: true,
          scripts: {
            lint: "node -e \"process.stdout.write('lint-script')\"",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const request: ToolInvokeRequest = {
      toolName: "lint.run",
      args: { manager: "pnpm", cwd: packageDir },
      agentId: "agent",
      sessionId: "sess-restricted-pnpm",
    };

    const result = await executeTool(request, policyConfig, storageStub);
    expect(result).toMatchObject({
      manager: "pnpm",
      kind: "lint",
      cwd: packageDir,
    });
    expect(String(result.stdout ?? "")).toContain("lint-script");
  }, 15_000);

  it("rejects malformed shell command parsing", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const request: ToolInvokeRequest = {
      toolName: "shell.exec",
      args: { command: 'echo "unterminated' },
      agentId: "agent",
      sessionId: "sess-4",
    };

    await expect(executeTool(request, policyConfig, storageStub)).rejects.toThrow(
      "unmatched quotes or escape sequence",
    );
  });

  it("blocks risky shell command without approval context", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const riskyPolicy: ToolPolicyConfig = {
      ...policyConfig,
      sandbox: {
        ...policyConfig.sandbox,
        riskyShellPatterns: ["rm -rf"],
        requireApprovalForRiskyShell: true,
      },
    };
    const request: ToolInvokeRequest = {
      toolName: "shell.exec",
      args: { command: "rm -rf ./tmp" },
      agentId: "agent",
      sessionId: "sess-5",
    };

    await expect(executeTool(request, riskyPolicy, storageStub)).rejects.toThrow(
      "Risky shell command requires approval",
    );
  });

  it("allows risky shell command when approval context is provided", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const riskyPolicy: ToolPolicyConfig = {
      ...policyConfig,
      sandbox: {
        ...policyConfig.sandbox,
        riskyShellPatterns: ["node --version"],
        requireApprovalForRiskyShell: true,
      },
    };
    vi.mocked(storageStub.pendingApprovalActions.find).mockResolvedValue({
      approvalId: "apr_123",
      actionType: "tool.invoke",
      request: {
        toolName: "shell.exec",
        args: { command: "node --version" },
        agentId: "agent",
        sessionId: "sess-6",
      },
      createdAt: "2026-03-21T00:00:00.000Z",
      expiresAt: "2099-03-21T00:15:00.000Z",
      resolutionStatus: "pending",
    });
    const request: ToolInvokeRequest = {
      toolName: "shell.exec",
      args: { command: "node --version" },
      agentId: "agent",
      sessionId: "sess-6",
      consentContext: {
        source: "ui",
        reason: "approval:apr_123",
      },
    };

    const result = await executeTool(request, riskyPolicy, storageStub);
    expect(result).toMatchObject({
      command: "node --version",
    });
  });

  it("rejects risky shell command with an unverified approval id", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const riskyPolicy: ToolPolicyConfig = {
      ...policyConfig,
      sandbox: {
        ...policyConfig.sandbox,
        riskyShellPatterns: ["rm -rf"],
        requireApprovalForRiskyShell: true,
      },
    };
    const request: ToolInvokeRequest = {
      toolName: "shell.exec",
      args: { command: "rm -rf ./tmp" },
      agentId: "agent",
      sessionId: "sess-spoofed-approval",
      consentContext: {
        source: "ui",
        reason: "approval:apr_spoofed",
      },
    };

    await expect(executeTool(request, riskyPolicy, storageStub)).rejects.toThrow(
      "Risky shell command requires approval",
    );
  });

  it("rejects risky background shell command with an unverified approval id", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const riskyPolicy: ToolPolicyConfig = {
      ...policyConfig,
      sandbox: {
        ...policyConfig.sandbox,
        riskyShellPatterns: ["node --version"],
        requireApprovalForRiskyShell: true,
      },
    };
    const request: ToolInvokeRequest = {
      toolName: "shell.exec_background",
      args: { command: "node --version" },
      agentId: "agent",
      sessionId: "sess-bg-spoofed-approval",
      consentContext: {
        source: "ui",
        reason: "approval:apr_spoofed",
      },
    };

    await expect(executeTool(request, riskyPolicy, storageStub)).rejects.toThrow(
      "Risky shell command requires approval",
    );
  });

  it("allows risky background shell command only with a verified approval context", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const riskyPolicy: ToolPolicyConfig = {
      ...policyConfig,
      sandbox: {
        ...policyConfig.sandbox,
        riskyShellPatterns: ["node --version"],
        requireApprovalForRiskyShell: true,
      },
    };
    vi.mocked(storageStub.pendingApprovalActions.find).mockResolvedValue({
      approvalId: "apr_bg_123",
      actionType: "tool.invoke",
      request: {
        toolName: "shell.exec_background",
        args: { command: "node --version" },
        agentId: "agent",
        sessionId: "sess-bg-approved",
      },
      createdAt: "2026-03-21T00:00:00.000Z",
      expiresAt: "2099-03-21T00:15:00.000Z",
      resolutionStatus: "pending",
    });

    const result = await executeTool(
      {
        toolName: "shell.exec_background",
        args: { command: "node --version" },
        agentId: "agent",
        sessionId: "sess-bg-approved",
        consentContext: {
          source: "ui",
          reason: "approval:apr_bg_123",
        },
      },
      riskyPolicy,
      storageStub,
    );

    expect(result).toMatchObject({
      command: "node --version",
      detached: true,
      started: true,
    });
  });

  it("hydrates protected Telegram approval actions only inside the provider adapter", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const rawToken = `grat_${"p".repeat(43)}`;
    const tokenId = "rat_provider_boundary";
    const tokenRef = `keychain:goatcitadel:approval-remote-action:${tokenId}`;
    const expiresAt = "2099-07-10T00:15:00.000Z";
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, result: { message_id: 2468 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const queuedSpy = vi.fn((input: Record<string, unknown>) => ({
      deliveryId: "delivery-provider-boundary",
      status: "queued",
      channelKey: input.channelKey,
      target: input.target,
      createdAt: "2026-07-10T00:00:00.000Z",
      updatedAt: "2026-07-10T00:00:00.000Z",
    }));
    const resolveApprovalActionTokenSecret = vi.fn(() => rawToken);
    const deleteApprovalActionTokenSecret = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-telegram",
          key: "telegram",
          config: {
            botToken: "telegram-provider-token",
            defaultChatId: "-1001234567890",
          },
        })),
      },
      remoteActionTokens: {
        get: vi.fn(() => ({
          tokenId,
          actionType: "approval.resolve",
          approvalId: "approval-provider-boundary",
          connectorId: "integration:conn-telegram",
          mutation: { approvalId: "approval-provider-boundary" },
          createdAt: "2026-07-10T00:00:00.000Z",
          expiresAt,
          state: "pending",
        })),
      },
      commsDeliveries: {
        createQueued: queuedSpy,
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const request: ToolInvokeRequest = {
      toolName: "channel.send",
      args: {
        connectionId: "conn-telegram",
        target: "-1001234567890",
        message: "Approval requested.",
        interactiveActionTemplate: {
          platform: "telegram",
          tokenId,
          tokenRef,
          expiresAt,
          buttons: [
            { label: "Approve", decision: "a" },
            { label: "Deny", decision: "r" },
          ],
        },
      },
      agentId: "operator",
      sessionId: "sess-telegram-approval",
      authContext: {
        boundary: "tool_host_boundary",
        secretRefs: [tokenRef],
      },
    };
    const result = await executeTool(
      request,
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["api.telegram.org"],
        },
      },
      commsStorage,
      {
        resolveApprovalActionTokenSecret,
        deleteApprovalActionTokenSecret,
        isApprovalActionConnectorReady: vi.fn(async () => true),
      },
    );

    expect(JSON.stringify(request)).not.toContain(rawToken);
    expect(JSON.stringify(queuedSpy.mock.calls)).not.toContain(rawToken);
    expect(JSON.stringify(queuedSpy.mock.calls)).toContain(tokenRef);
    expect(resolveApprovalActionTokenSecret).toHaveBeenCalledWith(tokenRef);
    expect(deleteApprovalActionTokenSecret).toHaveBeenCalledWith(tokenRef);
    const telegramCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { body?: BodyInit | null }];
    const telegramBody = JSON.parse(String(telegramCall[1]?.body ?? "{}")) as Record<string, unknown>;
    expect(telegramBody).toMatchObject({
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Approve", callback_data: `gca:${rawToken}:a` },
            { text: "Deny", callback_data: `gca:${rawToken}:r` },
          ],
        ],
      },
    });
    expect(result).toMatchObject({ status: "sent", providerMessageId: "2468" });
  });

  it("sends channel messages through Slack bot API with rendered attachments", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const auditOnlySecret = "slack-callback-secret-value-1234567890";
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            ts: "1712345678.000100",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const queuedSpy = vi.fn((input: Record<string, unknown>) => ({
      deliveryId: "delivery-1",
      status: "queued",
      channelKey: input.channelKey,
      target: input.target,
      createdAt: "2026-03-18T00:00:00.000Z",
      updatedAt: "2026-03-18T00:00:00.000Z",
    }));

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack",
          key: "slack",
          config: {
            botTokenEnv: "SLACK_BOT_TOKEN",
            defaultChannel: "#build-alerts",
          },
        })),
      },
      commsDeliveries: {
        createQueued: queuedSpy,
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-slack",
          message: "Build green again.",
          attachments: [{ title: "Runbook", url: "https://example.com/runbook" }],
          interactiveActions: {
            platform: "slack",
            tokenId: "rat-secret-proof",
            buttons: [
              {
                label: "Approve",
                callbackData: `Authorization: Bearer ${auditOnlySecret}`,
              },
            ],
          },
        },
        agentId: "operator",
        sessionId: "sess-slack",
        authContext: {
          boundary: "tool_host_boundary",
          secretRefs: ["keychain:goatcitadel:test:slack-callback"],
        },
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["slack.com"],
        },
      },
      commsStorage,
    );

    expect(queuedSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        target: "#build-alerts",
      }),
    );
    expect(JSON.stringify(queuedSpy.mock.calls[0]?.[0]?.payload)).not.toContain(auditOnlySecret);
    expect(JSON.stringify(queuedSpy.mock.calls[0]?.[0]?.payload)).toContain("[REDACTED]");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://slack.com/api/chat.postMessage",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer xoxb-test",
        }),
      }),
    );
    const slackCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { body?: BodyInit | null }];
    expect(String(slackCall[1]?.body ?? "")).toContain("Runbook");
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "1712345678.000100",
    });
  });

  it("ignores inherited channel connection config keys when resolving secrets and targets", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const inheritedConfig = Object.create({
      botToken: "xoxb-inherited",
      defaultChannel: "#inherited",
    }) as Record<string, unknown>;
    const queuedSpy = vi.fn((input: Record<string, unknown>) => ({
      deliveryId: "delivery-inherited-config",
      status: "queued",
      channelKey: input.channelKey,
      target: input.target,
      createdAt: "2026-03-18T00:00:00.000Z",
      updatedAt: "2026-03-18T00:00:00.000Z",
    }));
    const markFailed = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack-inherited",
          key: "slack",
          config: inheritedConfig,
        })),
      },
      commsDeliveries: {
        createQueued: queuedSpy,
        markSent: vi.fn(),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-slack-inherited",
          message: "Inherited config must not authorize delivery.",
        },
        agentId: "operator",
        sessionId: "sess-slack-inherited",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["slack.com"],
        },
      },
      commsStorage,
    );

    expect(queuedSpy).toHaveBeenCalledWith(expect.objectContaining({ target: "slack" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(markFailed).toHaveBeenCalledWith(
      "delivery-inherited-config",
      expect.stringContaining("Missing Slack"),
      expect.any(String),
      "not_available",
    );
    expect(result).toMatchObject({
      status: "failed",
      deliveryStatus: "not_available",
    });
  });

  it("keeps matched grant host constraints enforced across webhook redirects", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://other.example/hook" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const markFailed = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-webhook",
          key: "webhook",
          config: {
            url: "https://allowed.example/hook",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-webhook",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "webhook.send",
        args: {
          connectionId: "conn-webhook",
          message: "Only the approved webhook host may receive this.",
        },
        agentId: "operator",
        sessionId: "sess-webhook-grant",
        policyContext: {
          matchedGrantAllowedHosts: ["allowed.example"],
        } as ToolInvokeRequest["policyContext"],
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["allowed.example", "other.example"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("https://allowed.example/hook", expect.any(Object));
    expect(markFailed).toHaveBeenCalledWith(
      "delivery-webhook",
      expect.stringMatching(/unknown_after_send|manual reconciliation/i),
      expect.any(String),
      "manual_reconciliation_required",
    );
    expect(result).toMatchObject({
      status: "failed",
      deliveryStatus: "manual_reconciliation_required",
    });
  });

  it("keeps matched grant host constraints enforced across channel attachment redirects", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("MATTERMOST_BOT_TOKEN", "mattermost-token");
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === "https://mattermost.example/api/v4/users/me") {
        return new Response(JSON.stringify({ id: "bot-user-id" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (href === "https://allowed.example/file.txt") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.example/file.txt" },
        });
      }
      throw new Error(`unexpected fetch ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const markFailed = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-mattermost",
          key: "mattermost",
          config: {
            serverUrl: "https://mattermost.example",
            botTokenEnv: "MATTERMOST_BOT_TOKEN",
            defaultChannel: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-attachment",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-mattermost",
          message: "Attachment is constrained by the approved grant.",
          attachments: [{ title: "file.txt", url: "https://allowed.example/file.txt" }],
        },
        agentId: "operator",
        sessionId: "sess-attachment-grant",
        policyContext: {
          matchedGrantAllowedHosts: ["mattermost.example", "allowed.example"],
        } as ToolInvokeRequest["policyContext"],
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["mattermost.example", "allowed.example", "other.example"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalledWith("https://other.example/file.txt", expect.any(Object));
    expect(markFailed).toHaveBeenCalledWith(
      "delivery-attachment",
      expect.not.stringMatching(/unknown_after_send|manual reconciliation/i),
      expect.any(String),
      "blocked",
    );
    expect(result).toMatchObject({
      status: "failed",
      deliveryStatus: "blocked",
    });
  });

  it("blocks channel provider API calls outside the matched grant host boundary", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const markFailed = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-line",
          key: "line",
          config: {
            channelAccessToken: "line-token",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-line",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "line.send",
        args: {
          connectionId: "conn-line",
          target: "user-line-1",
          message: "Grant does not allow the LINE provider host.",
        },
        agentId: "operator",
        sessionId: "sess-line-grant",
        policyContext: {
          matchedGrantAllowedHosts: ["approved.example"],
        } as ToolInvokeRequest["policyContext"],
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["api.line.me", "approved.example"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(markFailed).toHaveBeenCalledWith(
      "delivery-line",
      expect.stringMatching(/allowlisted/i),
      expect.any(String),
      "blocked",
    );
    expect(result).toMatchObject({
      status: "failed",
      deliveryStatus: "blocked",
    });
  });

  it("blocks reaction provider API calls outside the matched grant host boundary", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const markFailed = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack",
          key: "slack",
          config: {
            botToken: "xoxb-test",
            defaultChannel: "C0123456789",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-slack-react",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "slack.react",
        args: {
          connectionId: "conn-slack",
          messageId: "1712345678.000100",
          reaction: "white_check_mark",
        },
        agentId: "operator",
        sessionId: "sess-slack-react-grant",
        policyContext: {
          matchedGrantAllowedHosts: ["approved.example"],
        } as ToolInvokeRequest["policyContext"],
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["slack.com", "approved.example"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(markFailed).toHaveBeenCalledWith(
      "delivery-slack-react",
      expect.stringMatching(/allowlisted/i),
      expect.any(String),
      "blocked",
    );
    expect(result).toMatchObject({
      status: "failed",
      deliveryStatus: "blocked",
    });
  });

  it("marks a direct mutation adapter redirect as unknown after send without contacting hop two", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://other.example/reactions.add" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const markFailed = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack",
          key: "slack",
          config: { botToken: "xoxb-test", defaultChannel: "C0123456789" },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-slack-react-redirect",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "slack.react",
        args: {
          connectionId: "conn-slack",
          messageId: "1712345678.000100",
          reaction: "white_check_mark",
        },
        agentId: "operator",
        sessionId: "sess-slack-react-redirect",
        policyContext: {
          matchedGrantAllowedHosts: ["slack.com", "other.example"],
        } as ToolInvokeRequest["policyContext"],
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["slack.com", "other.example"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(markFailed).toHaveBeenCalledWith(
      "delivery-slack-react-redirect",
      expect.stringMatching(/unknown_after_send|manual reconciliation/i),
      expect.any(String),
      "manual_reconciliation_required",
    );
    expect(result).toMatchObject({
      status: "failed",
      deliveryStatus: "manual_reconciliation_required",
      error: expect.stringContaining("unknown_after_send"),
    });
  });

  it("marks a mutation response-body limit failure as unknown after send", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("x".repeat(2 * 1024 * 1024 + 1), { status: 200 })),
    );
    const markFailed = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack",
          key: "slack",
          config: { botToken: "xoxb-test", defaultChannel: "C0123456789" },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-slack-react-large-response",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "slack.react",
        args: {
          connectionId: "conn-slack",
          messageId: "1712345678.000100",
          reaction: "white_check_mark",
        },
        agentId: "operator",
        sessionId: "sess-slack-react-large-response",
      },
      { ...policyConfig, sandbox: { ...policyConfig.sandbox, networkAllowlist: ["slack.com"] } },
      commsStorage,
    );

    expect(markFailed).toHaveBeenCalledWith(
      "delivery-slack-react-large-response",
      expect.stringMatching(/unknown_after_send|manual reconciliation/i),
      expect.any(String),
      "manual_reconciliation_required",
    );
    expect(result).toMatchObject({ status: "failed", deliveryStatus: "manual_reconciliation_required" });
  });

  it("blocks Gmail side-effect calls outside the matched grant host boundary", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "gmail-1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const markFailed = vi.fn();
    const beforeExternalSideEffect = vi.fn();
    const args = {
      connectionId: "conn-gmail",
      to: ["operator@example.com"],
      subject: "Grant check",
      bodyText: "This should not leave through Gmail.",
    };
    const mime = Buffer.from(
      [
        `To: ${args.to[0]}`,
        `Subject: ${args.subject}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "",
        args.bodyText,
        "",
      ].join("\r\n"),
    );
    // Exercise the provider boundary with the MIME the Gateway's review hook would already have frozen.
    const resolveGoogleWorkspacePreparedMail = vi.fn(async () => ({
      toolName: "gmail.send",
      raw: mime.toString("base64url"),
      sha256: createHash("sha256").update(mime).digest("hex"),
      materialHash: googleMailMaterial(args),
    }));
    const resolveGoogleWorkspaceAccessToken = vi.fn(async () => "google-token");
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-gmail",
          key: "gmail",
          catalogId: "automation.gmail",
          kind: "automation",
          status: "connected",
          enabled: true,
          workspaceId: "workspace-gmail",
          config: {},
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-gmail",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "gmail.send",
        args,
        agentId: "operator",
        sessionId: "sess-gmail-grant",
        workspaceId: "workspace-gmail",
        googleReadSignInId: "bound-sign-in",
        policyContext: {
          matchedGrantAllowedHosts: ["approved.example"],
        } as ToolInvokeRequest["policyContext"],
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["gmail.googleapis.com", "approved.example"],
        },
      },
      commsStorage,
      { resolveGoogleWorkspaceAccessToken, resolveGoogleWorkspacePreparedMail, beforeExternalSideEffect },
    );

    expect(resolveGoogleWorkspaceAccessToken).toHaveBeenCalledWith({
      connectionId: args.connectionId,
      toolName: "gmail.send",
      signInId: "bound-sign-in",
    });
    expect(resolveGoogleWorkspacePreparedMail).toHaveBeenCalledOnce();
    expect(beforeExternalSideEffect).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(markFailed).toHaveBeenCalledWith(
      "delivery-gmail",
      expect.stringMatching(/allowlisted/i),
      expect.any(String),
      "blocked",
    );
    expect(result).toMatchObject({
      status: "failed",
      deliveryStatus: "blocked",
    });
  });

  it("does not retry ambiguous Slack mutations and requires manual reconciliation", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false }), { status: 429, headers: { "retry-after": "0" } }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, ts: "1712345678.000200" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack",
          key: "slack",
          config: {
            botTokenEnv: "SLACK_BOT_TOKEN",
            defaultChannel: "#build-alerts",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-retry",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-slack",
          message: "Retry this.",
        },
        agentId: "operator",
        sessionId: "sess-slack",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["slack.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "failed",
      deliveryStatus: "manual_reconciliation_required",
    });
  });

  it("quarantines a sent mutation when delivery-ledger finalization fails", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, ts: "1712345678.000300", channel: "C123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const markFailed = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack-ledger-failure",
          key: "slack",
          config: { botTokenEnv: "SLACK_BOT_TOKEN", defaultChannel: "#build-alerts" },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn(() => ({
          deliveryId: "delivery-ledger-failure",
          status: "queued",
          channelKey: "slack",
          target: "#build-alerts",
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(() => {
          throw new Error("delivery ledger unavailable");
        }),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: { connectionId: "conn-slack-ledger-failure", message: "Send exactly once." },
        agentId: "operator",
        sessionId: "sess-slack-ledger-failure",
      },
      { ...policyConfig, sandbox: { ...policyConfig.sandbox, networkAllowlist: ["slack.com"] } },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "failed",
      deliveryStatus: "manual_reconciliation_required",
      providerMessageId: "1712345678.000300",
    });
    expect(markFailed).toHaveBeenCalledWith(
      "delivery-ledger-failure",
      expect.stringMatching(/post_send_bookkeeping_failed/i),
      expect.any(String),
      "manual_reconciliation_required",
      undefined,
      "1712345678.000300",
    );
  });

  it("sends Discord webhook messages with inline uploads and URL embeds", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "discord-msg-123",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-discord",
          key: "discord",
          config: {
            webhookUrl: "https://discord.com/api/webhooks/123/abc",
            defaultChannelId: "1234567890",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-discord-send",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-discord",
          message: "Deployment artifacts attached.",
          attachments: [
            { title: "Screenshot", url: "https://example.com/screenshot.png", mimeType: "image/png" },
            { title: "build.log", mimeType: "text/plain", dataBase64: Buffer.from("log-bytes").toString("base64") },
          ],
        },
        agentId: "operator",
        sessionId: "sess-discord-send",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["discord.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://discord.com/api/webhooks/123/abc?wait=true",
      expect.objectContaining({ method: "POST" }),
    );
    const discordCall = fetchMock.mock.calls[0] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    expect(discordCall?.[1]?.body).toBeInstanceOf(FormData);
    const formData = discordCall?.[1]?.body as FormData;
    expect(String(formData.get("payload_json") ?? "")).toContain('"content":"Deployment artifacts attached."');
    expect(String(formData.get("payload_json") ?? "")).toContain('"allowed_mentions":{"parse":[]}');
    expect(String(formData.get("payload_json") ?? "")).toContain("https://example.com/screenshot.png");
    const uploadedFile = formData.get("files[0]");
    expect(uploadedFile).toBeInstanceOf(File);
    expect((uploadedFile as File).name).toBe("build.log");
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "discord-msg-123",
    });
  });

  it("sanitizes Discord outbound messages before delivery and disables mentions", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "discord-msg-sanitized" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-discord",
          key: "discord",
          config: {
            webhookUrl: "https://discord.com/api/webhooks/123/abc",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-discord-sanitized",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-discord",
          message: ["Deploy ready @everyone", "<thinking>internal provider trace</thinking>"].join("\n"),
        },
        agentId: "operator",
        sessionId: "sess-discord-sanitized",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["discord.com"],
        },
      },
      commsStorage,
    );

    const call = fetchMock.mock.calls[0] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    const body = JSON.parse(String(call?.[1]?.body ?? "{}")) as Record<string, unknown>;
    expect(body).toMatchObject({
      content: "Deploy ready @ everyone",
      allowed_mentions: { parse: [] },
    });
  });

  it("sends Telegram URL image attachments through sendPhoto with a caption", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "tg-token");
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 321 },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-telegram",
          key: "telegram",
          config: {
            botTokenEnv: "TELEGRAM_BOT_TOKEN",
            defaultChatId: "-1001234567890",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-telegram-send",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-telegram",
          message: "Screenshot attached.",
          attachments: [{ title: "graph.png", url: "https://example.com/graph.png", mimeType: "image/png" }],
        },
        agentId: "operator",
        sessionId: "sess-telegram-send",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["api.telegram.org"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bottg-token/sendPhoto",
      expect.objectContaining({ method: "POST" }),
    );
    const telegramCall = fetchMock.mock.calls[0] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    expect(String(telegramCall?.[1]?.body ?? "")).toContain('"chat_id":"-1001234567890"');
    expect(String(telegramCall?.[1]?.body ?? "")).toContain('"photo":"https://example.com/graph.png"');
    expect(String(telegramCall?.[1]?.body ?? "")).toContain('"caption":"Screenshot attached."');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "321",
    });
  });

  it("reports a Telegram mutation redirect as unknown after send without contacting hop two", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "tg-token");
    const contactedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      contactedUrls.push(String(url));
      return new Response(null, {
        status: 302,
        headers: { location: "https://other.example/telegram-result" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const markFailed = vi.fn();
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-telegram-redirect",
          key: "telegram",
          config: { botTokenEnv: "TELEGRAM_BOT_TOKEN", defaultChatId: "-1001234567890" },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-telegram-redirect",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed,
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: { connectionId: "conn-telegram-redirect", message: "send once" },
        agentId: "operator",
        sessionId: "sess-telegram-redirect",
      },
      {
        ...policyConfig,
        sandbox: { ...policyConfig.sandbox, networkAllowlist: ["api.telegram.org", "other.example"] },
      },
      commsStorage,
    );

    expect(contactedUrls).toEqual(["https://api.telegram.org/bottg-token/sendMessage"]);
    expect(markFailed).toHaveBeenCalledWith(
      "delivery-telegram-redirect",
      expect.stringMatching(/unknown_after_send|manual reconciliation/i),
      expect.any(String),
      "manual_reconciliation_required",
    );
    expect(result).toMatchObject({ status: "failed", deliveryStatus: "manual_reconciliation_required" });
  });

  it("sends Telegram replies with reply parameters", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "tg-token");
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 654 },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-telegram-reply",
          key: "telegram",
          config: {
            botTokenEnv: "TELEGRAM_BOT_TOKEN",
            defaultChatId: "-1001234567890",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-telegram-reply",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-telegram-reply",
          message: "Following up in thread.",
          replyToMessageId: "987654321",
        },
        agentId: "operator",
        sessionId: "sess-telegram-reply",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["api.telegram.org"],
        },
      },
      commsStorage,
    );

    const telegramCall = fetchMock.mock.calls[0] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    expect(String(telegramCall?.[1]?.body ?? "")).toContain('"message_id":987654321');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "654",
    });
  });

  it("uploads inline Slack attachments through the external upload flow", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === "https://slack.com/api/chat.postMessage") {
        return new Response(
          JSON.stringify({
            ok: true,
            ts: "1712345678.000200",
            channel: "C123UPLOAD",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (url === "https://slack.com/api/files.getUploadURLExternal") {
        return new Response(
          JSON.stringify({
            ok: true,
            upload_url: "https://files.slack.com/upload/v1/test-upload",
            file_id: "F123UPLOAD",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (url === "https://files.slack.com/upload/v1/test-upload") {
        return new Response("", { status: 200 });
      }
      if (url === "https://slack.com/api/files.completeUploadExternal") {
        return new Response(
          JSON.stringify({
            ok: true,
            files: [{ id: "F123UPLOAD", title: "evidence.txt" }],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack-inline",
          key: "slack",
          config: {
            botTokenEnv: "SLACK_BOT_TOKEN",
            defaultChannel: "#build-alerts",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-slack-inline",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-slack-inline",
          message: "Evidence attached.",
          attachments: [
            {
              title: "evidence.txt",
              mimeType: "text/plain",
              dataBase64: Buffer.from("slack-inline-evidence", "utf8").toString("base64"),
            },
          ],
        },
        agentId: "operator",
        sessionId: "sess-slack-inline",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["slack.com", "*.slack.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledTimes(4);
    const uploadMetaCall = fetchMock.mock.calls[1] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    expect(String(uploadMetaCall?.[1]?.body ?? "")).toContain('"filename":"evidence.txt"');
    expect(String(uploadMetaCall?.[1]?.body ?? "")).toContain('"length":21');

    const completeCall = fetchMock.mock.calls[3] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    expect(String(completeCall?.[1]?.body ?? "")).toContain('"channel_id":"C123UPLOAD"');
    expect(String(completeCall?.[1]?.body ?? "")).toContain('"thread_ts":"1712345678.000200"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "1712345678.000200",
    });
  });

  it("threads Slack bot-token replies from generic replyToMessageId inputs", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === "https://slack.com/api/chat.postMessage") {
        return new Response(
          JSON.stringify({
            ok: true,
            ts: "1712345678.000300",
            channel: "C123THREAD",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack-thread",
          key: "slack",
          config: {
            botTokenEnv: "SLACK_BOT_TOKEN",
            defaultChannel: "C123THREAD",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-slack-thread",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-slack-thread",
          target: "C123THREAD",
          message: "Thread reply",
          replyToMessageId: "1712109984.100000",
        },
        agentId: "operator",
        sessionId: "sess-slack-thread",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["slack.com", "*.slack.com"],
        },
      },
      commsStorage,
    );

    const chatPostCall = fetchMock.mock.calls[0] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    expect(String(chatPostCall?.[1]?.body ?? "")).toContain('"thread_ts":"1712109984.100000"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "1712345678.000300",
    });
  });

  it("sends channel messages through Teams webhook adapters", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(async () => new Response("1", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-teams",
          key: "teams",
          config: {
            webhookUrl: "https://outlook.office.com/webhook/example",
            cardTitle: "GoatCitadel Test",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-2",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-teams",
          target: "ops-room",
          message: "Nightly validation passed.",
        },
        agentId: "operator",
        sessionId: "sess-teams",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["outlook.office.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://outlook.office.com/webhook/example",
      expect.objectContaining({
        method: "POST",
      }),
    );
    const teamsCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { body?: BodyInit | null }];
    expect(String(teamsCall[1]?.body ?? "")).toContain("AdaptiveCard");
    expect(result).toMatchObject({
      status: "sent",
    });
  });

  it("sends Teams webhook attachments as adaptive card content", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(async () => new Response("1", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-teams-rich",
          key: "teams",
          config: {
            webhookUrl: "https://outlook.office.com/webhook/example-rich",
            cardTitle: "GoatCitadel Test",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-teams-rich",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-teams-rich",
          message: "Nightly validation passed.",
          attachments: [
            { title: "Graph", url: "https://example.com/graph.png", mimeType: "image/png" },
            { title: "Runbook", url: "https://example.com/runbook", mimeType: "text/html" },
          ],
        },
        agentId: "operator",
        sessionId: "sess-teams-rich",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["outlook.office.com"],
        },
      },
      commsStorage,
    );

    const teamsCall = fetchMock.mock.calls[0] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    const teamsBody = String(teamsCall?.[1]?.body ?? "");
    expect(teamsBody).toContain('"type":"Image"');
    expect(teamsBody).toContain("https://example.com/graph.png");
    expect(teamsBody).toContain("[Runbook](https://example.com/runbook)");
  });

  it("sends Google Chat webhook attachments as rich cards", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            name: "spaces/AAAA/messages/123",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-google-chat",
          key: "google-chat",
          config: {
            webhookUrl: "https://chat.googleapis.com/v1/spaces/AAAA/messages?key=test&token=test",
            defaultThreadKey: "ops-thread",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-google-chat",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-google-chat",
          message: "Artifact summary attached.",
          attachments: [
            { title: "Screenshot", url: "https://example.com/screenshot.png", mimeType: "image/png" },
            { title: "Runbook", url: "https://example.com/runbook", mimeType: "text/html" },
          ],
        },
        agentId: "operator",
        sessionId: "sess-google-chat",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["chat.googleapis.com"],
        },
      },
      commsStorage,
    );

    const googleChatCall = fetchMock.mock.calls[0] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    expect(googleChatCall?.[0]).toContain("threadKey=ops-thread");
    const googleChatBody = String(googleChatCall?.[1]?.body ?? "");
    expect(googleChatBody).toContain('"cardsV2"');
    expect(googleChatBody).toContain('"imageUrl":"https://example.com/screenshot.png"');
    expect(googleChatBody).toContain('"text":"Runbook"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "spaces/AAAA/messages/123",
    });
  });

  describe("Google Chat app (service-account) mode", () => {
    const googleChatKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const googleChatPolicy: ToolPolicyConfig = {
      ...policyConfig,
      sandbox: {
        ...policyConfig.sandbox,
        networkAllowlist: ["chat.googleapis.com", "oauth2.googleapis.com"],
      },
    };

    beforeEach(() => {
      resetGoogleChatAccessTokenCache();
      vi.stubEnv(
        "GOOGLE_CHAT_SA_KEY",
        JSON.stringify({
          type: "service_account",
          client_email: "goatcitadel-chat@example-project.iam.gserviceaccount.com",
          private_key_id: "key-id-1",
          private_key: googleChatKey,
          token_uri: "https://oauth2.googleapis.com/token",
        }),
      );
    });

    afterEach(() => {
      resetGoogleChatAccessTokenCache();
    });

    function googleChatAppStorage(deliveryId: string) {
      return {
        integrationConnections: {
          get: vi.fn(() => ({
            connectionId: "conn-google-chat-app",
            key: "google-chat",
            config: {
              serviceAccountKeyEnv: "GOOGLE_CHAT_SA_KEY",
              audienceType: "project_number",
              audience: "123456789012",
              defaultSpace: "spaces/AAAA",
            },
          })),
        },
        commsDeliveries: {
          createQueued: vi.fn((input: Record<string, unknown>) => ({
            deliveryId,
            status: "queued",
            channelKey: input.channelKey,
            target: input.target,
            createdAt: "2026-10-16T00:00:00.000Z",
            updatedAt: "2026-10-16T00:00:00.000Z",
          })),
          markSent: vi.fn(),
          markFailed: vi.fn(),
        },
      } as unknown as Storage & AsyncStorage;
    }

    function googleChatApiFetchMock() {
      let created = 0;
      return vi.fn(async (input: string | URL, _init?: RequestInit) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          return new Response(JSON.stringify({ access_token: "ya29.app-token", expires_in: 3600 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.startsWith("https://chat.googleapis.com/v1/spaces/AAAA/messages/")) {
          return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        created += 1;
        return new Response(JSON.stringify({ name: `spaces/AAAA/messages/m${created}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
    }

    it("sends Google Chat app messages through the service-account API", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const fetchMock = googleChatApiFetchMock();
      vi.stubGlobal("fetch", fetchMock);
      const storage = googleChatAppStorage("delivery-google-chat-app");

      const first = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-google-chat-app", target: "spaces/AAAA", message: "Deploy finished." },
          agentId: "operator",
          sessionId: "sess-google-chat-app",
        },
        googleChatPolicy,
        storage,
      );
      const second = await executeTool(
        {
          toolName: "channel.send",
          args: {
            connectionId: "conn-google-chat-app",
            target: "spaces/AAAA",
            message: "Threaded follow-up.",
            replyToMessageId: "spaces/AAAA/threads/TTT",
          },
          agentId: "operator",
          sessionId: "sess-google-chat-app",
        },
        googleChatPolicy,
        storage,
      );

      expect(first).toMatchObject({ status: "sent", providerMessageId: "spaces/AAAA/messages/m1" });
      expect(second).toMatchObject({ status: "sent", providerMessageId: "spaces/AAAA/messages/m2" });
      const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
      expect(calls.filter(([url]) => url === "https://oauth2.googleapis.com/token")).toHaveLength(1);
      const sends = calls.filter(([url]) => url.startsWith("https://chat.googleapis.com/"));
      expect(sends).toHaveLength(2);
      expect(sends[0]?.[0]).toBe("https://chat.googleapis.com/v1/spaces/AAAA/messages");
      expect(sends[0]?.[1].method).toBe("POST");
      expect(new Headers(sends[0]?.[1].headers).get("authorization")).toBe("Bearer ya29.app-token");
      expect(JSON.parse(String(sends[0]?.[1].body))).toEqual({ text: "Deploy finished." });
      expect(sends[1]?.[0]).toBe(
        "https://chat.googleapis.com/v1/spaces/AAAA/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD",
      );
      expect(JSON.parse(String(sends[1]?.[1].body))).toEqual({
        text: "Threaded follow-up.",
        thread: { name: "spaces/AAAA/threads/TTT" },
      });
      expect(JSON.stringify(calls)).not.toContain("BEGIN PRIVATE KEY");
    });

    it("unsends Google Chat app messages through the service-account API", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const fetchMock = googleChatApiFetchMock();
      vi.stubGlobal("fetch", fetchMock);

      const result = await executeTool(
        {
          toolName: "channel.unsend",
          args: { connectionId: "conn-google-chat-app", messageId: "spaces/AAAA/messages/m1" },
          agentId: "operator",
          sessionId: "sess-google-chat-app-unsend",
        },
        googleChatPolicy,
        googleChatAppStorage("delivery-google-chat-app-unsend"),
      );

      expect(result).toMatchObject({ status: "sent", providerMessageId: "spaces/AAAA/messages/m1" });
      const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
      const deleteCall = calls.find(([url]) => url.startsWith("https://chat.googleapis.com/"));
      expect(deleteCall?.[0]).toBe("https://chat.googleapis.com/v1/spaces/AAAA/messages/m1");
      expect(deleteCall?.[1].method).toBe("DELETE");
      expect(new Headers(deleteCall?.[1].headers).get("authorization")).toBe("Bearer ya29.app-token");
    });

    it("rejects Google Chat unsend in webhook mode because only Chat app mode can delete", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const fetchMock = googleChatApiFetchMock();
      vi.stubGlobal("fetch", fetchMock);
      const webhookStorage = {
        integrationConnections: {
          get: vi.fn(() => ({
            connectionId: "conn-google-chat-webhook",
            key: "google-chat",
            config: { webhookUrl: "https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t" },
          })),
        },
        commsDeliveries: googleChatAppStorage("delivery-google-chat-webhook-unsend").commsDeliveries,
      } as unknown as Storage & AsyncStorage;

      const outcome = await executeTool(
        {
          toolName: "channel.unsend",
          args: { connectionId: "conn-google-chat-webhook", messageId: "spaces/AAAA/messages/m1" },
          agentId: "operator",
          sessionId: "sess-google-chat-webhook-unsend",
        },
        googleChatPolicy,
        webhookStorage,
      ).catch((error: unknown) => ({
        status: "thrown",
        error: error instanceof Error ? error.message : String(error),
      }));

      expect(JSON.stringify(outcome)).toContain("requires Chat app (service-account) mode");
      expect(outcome).not.toMatchObject({ status: "sent" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects an invalid Google Chat message name before any fetch", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const fetchMock = googleChatApiFetchMock();
      vi.stubGlobal("fetch", fetchMock);

      const outcome = await executeTool(
        {
          toolName: "channel.unsend",
          args: { connectionId: "conn-google-chat-app", messageId: "spaces/AAAA/messages/m1/../../other" },
          agentId: "operator",
          sessionId: "sess-google-chat-app-unsend-invalid",
        },
        googleChatPolicy,
        googleChatAppStorage("delivery-google-chat-app-unsend-invalid"),
      ).catch((error: unknown) => ({ status: "thrown", error }));

      expect(outcome).not.toMatchObject({ status: "sent" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("sends channel messages through Mattermost bot adapters", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("MATTERMOST_BOT_TOKEN", "mm-token");
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v4/users/me")) {
        return new Response(JSON.stringify({ id: "botuserid01234567890123456" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/v4/teams/name/goatcitadel")) {
        return new Response(JSON.stringify({ id: "teamid12345678901234567890" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/v4/teams/teamid12345678901234567890/channels/name/town-square")) {
        return new Response(JSON.stringify({ id: "channelid12345678901234567" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/v4/posts")) {
        return new Response(JSON.stringify({ id: "post-123" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const queuedSpy = vi.fn((input: Record<string, unknown>) => ({
      deliveryId: "delivery-mm",
      status: "queued",
      channelKey: input.channelKey,
      target: input.target,
      createdAt: "2026-03-18T00:00:00.000Z",
      updatedAt: "2026-03-18T00:00:00.000Z",
    }));

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-mm",
          key: "mattermost",
          config: {
            serverUrl: "https://chat.example.com",
            botTokenEnv: "MATTERMOST_BOT_TOKEN",
            defaultChannel: "town-square",
            defaultTeam: "goatcitadel",
          },
        })),
      },
      commsDeliveries: {
        createQueued: queuedSpy,
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-mm",
          message: "Deploy finished.",
        },
        agentId: "operator",
        sessionId: "sess-mm",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["chat.example.com"],
        },
      },
      commsStorage,
    );

    expect(queuedSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        target: "town-square",
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "https://chat.example.com/api/v4/posts",
      expect.objectContaining({
        method: "POST",
        headers: expect.any(Headers),
      }),
    );
    const postCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/api/v4/posts"));
    const postCallArgs = postCall as unknown[] | undefined;
    const postBody = (postCallArgs?.[1] as (RequestInit & { body?: BodyInit | null }) | undefined)?.body;
    expect(String(postBody ?? "")).toContain('"channel_id":"channelid12345678901234567"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "post-123",
    });
  });

  it("uploads Mattermost attachments before creating the post", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("MATTERMOST_BOT_TOKEN", "mm-token");
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v4/users/me")) {
        return new Response(JSON.stringify({ id: "botuserid01234567890123456" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/v4/teams/name/goatcitadel")) {
        return new Response(JSON.stringify({ id: "teamid12345678901234567890" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/v4/teams/teamid12345678901234567890/channels/name/town-square")) {
        return new Response(JSON.stringify({ id: "channelid12345678901234567" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/v4/files")) {
        return new Response(JSON.stringify({ file_infos: [{ id: "file-123" }] }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/v4/posts")) {
        return new Response(JSON.stringify({ id: "post-attachment-123" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-mm",
          key: "mattermost",
          config: {
            serverUrl: "https://chat.example.com",
            botTokenEnv: "MATTERMOST_BOT_TOKEN",
            defaultChannel: "town-square",
            defaultTeam: "goatcitadel",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-mm-attachment",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-mm",
          message: "Deployment evidence attached.",
          attachments: [
            {
              title: "evidence.txt",
              mimeType: "text/plain",
              dataBase64: Buffer.from("mattermost-bytes").toString("base64"),
            },
          ],
        },
        agentId: "operator",
        sessionId: "sess-mm-attachment",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["chat.example.com"],
        },
      },
      commsStorage,
    );

    const uploadCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/api/v4/files")) as
      | [string, RequestInit & { body?: BodyInit | null }]
      | undefined;
    expect(uploadCall?.[1]?.body).toBeInstanceOf(FormData);
    const uploadBody = uploadCall?.[1]?.body as FormData;
    expect(uploadBody.get("channel_id")).toBe("channelid12345678901234567");
    const uploadedFile = uploadBody.get("files");
    expect(uploadedFile).toBeInstanceOf(File);
    expect((uploadedFile as File).name).toBe("evidence.txt");

    const postCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/api/v4/posts")) as
      | [string, RequestInit & { body?: BodyInit | null }]
      | undefined;
    expect(String(postCall?.[1]?.body ?? "")).toContain('"file_ids":["file-123"]');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "post-attachment-123",
    });
  });

  it("sends channel messages through LINE bot adapters using shared target keys", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "line-token");
    const fetchMock = vi.fn(
      async () =>
        new Response("", {
          status: 200,
          headers: { "x-line-request-id": "line-request-123" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const queuedSpy = vi.fn((input: Record<string, unknown>) => ({
      deliveryId: "delivery-line",
      status: "queued",
      channelKey: input.channelKey,
      target: input.target,
      createdAt: "2026-03-18T00:00:00.000Z",
      updatedAt: "2026-03-18T00:00:00.000Z",
    }));

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-line",
          key: "line",
          config: {
            channelAccessTokenEnv: "LINE_CHANNEL_ACCESS_TOKEN",
            defaultGroupId: "line:group:C1234567890abcdef1234567890abcd",
          },
        })),
      },
      commsDeliveries: {
        createQueued: queuedSpy,
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-line",
          message: "Weekly digest is ready.",
        },
        agentId: "operator",
        sessionId: "sess-line",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["api.line.me"],
        },
      },
      commsStorage,
    );

    expect(queuedSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        target: "line:group:C1234567890abcdef1234567890abcd",
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.line.me/v2/bot/message/push",
      expect.objectContaining({
        method: "POST",
      }),
    );
    const lineCallArgs = fetchMock.mock.calls[0] as unknown[] | undefined;
    const lineBody = (lineCallArgs?.[1] as (RequestInit & { body?: BodyInit | null }) | undefined)?.body;
    expect(String(lineBody ?? "")).toContain('"to":"C1234567890abcdef1234567890abcd"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "line-request-123",
    });
  });

  it("sends channel messages through Nextcloud Talk bot adapters", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("NEXTCLOUD_TALK_TOKEN", "nextcloud-secret");
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ocs: { data: { id: 9988 } },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-nextcloud",
          key: "nextcloud-talk",
          config: {
            baseUrl: "https://cloud.example.com",
            tokenEnv: "NEXTCLOUD_TALK_TOKEN",
            defaultConversationId: "nc:room:room-token-123",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-nextcloud",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-nextcloud",
          message: "Room update complete.",
        },
        agentId: "operator",
        sessionId: "sess-nextcloud",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["cloud.example.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://cloud.example.com/ocs/v2.php/apps/spreed/api/v1/bot/room-token-123/message",
      expect.objectContaining({
        method: "POST",
      }),
    );
    const nextcloudCallArgs = fetchMock.mock.calls[0] as unknown[] | undefined;
    const nextcloudInit = nextcloudCallArgs?.[1] as
      | (RequestInit & { body?: BodyInit | null; headers?: HeadersInit })
      | undefined;
    expect(String(nextcloudInit?.body ?? "")).toContain('"message":"Room update complete."');
    const nextcloudHeaders = new Headers(nextcloudInit?.headers);
    expect(nextcloudHeaders.get("OCS-APIRequest")).toBe("true");
    expect(nextcloudHeaders.get("X-Nextcloud-Talk-Bot-Random")).toBeTruthy();
    expect(nextcloudHeaders.get("X-Nextcloud-Talk-Bot-Signature")).toBeTruthy();
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "9988",
    });
  });

  it("forwards Nextcloud Talk reply targets for quoted replies", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("NEXTCLOUD_TALK_TOKEN", "nextcloud-secret");
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ocs: { data: { id: 9988 } },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-nextcloud",
          key: "nextcloud-talk",
          config: {
            baseUrl: "https://cloud.example.com",
            tokenEnv: "NEXTCLOUD_TALK_TOKEN",
            defaultConversationId: "room-token-123",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-nextcloud",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-nextcloud",
          message: "Quoted follow-up",
          replyTo: "1567",
        },
        agentId: "operator",
        sessionId: "sess-nextcloud",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["cloud.example.com"],
        },
      },
      commsStorage,
    );

    const nextcloudCallArgs = fetchMock.mock.calls[0] as unknown[] | undefined;
    const nextcloudInit = nextcloudCallArgs?.[1] as (RequestInit & { body?: BodyInit | null }) | undefined;
    expect(String(nextcloudInit?.body ?? "")).toContain('"replyTo":"1567"');
  });

  it("rejects Nextcloud Talk attachments because the adapter is send-only", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("NEXTCLOUD_TALK_TOKEN", "nextcloud-secret");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-nextcloud",
          key: "nextcloud-talk",
          config: {
            baseUrl: "https://cloud.example.com",
            tokenEnv: "NEXTCLOUD_TALK_TOKEN",
            defaultConversationId: "room-token-123",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-nextcloud",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-nextcloud",
          message: "Attachment check",
          attachments: [{ url: "https://example.com/photo.png" }],
        },
        agentId: "operator",
        sessionId: "sess-nextcloud",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["cloud.example.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "failed",
      error: "Nextcloud Talk does not support attachments in this adapter",
    });
  });

  it("adds reactions through Nextcloud Talk bot adapters", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("NEXTCLOUD_TALK_TOKEN", "nextcloud-secret");
    const fetchMock = vi.fn(
      async () =>
        new Response("", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-nextcloud",
          key: "nextcloud-talk",
          config: {
            baseUrl: "https://cloud.example.com",
            tokenEnv: "NEXTCLOUD_TALK_TOKEN",
            defaultConversationId: "room-token-123",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-nextcloud-react",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.react",
        args: {
          connectionId: "conn-nextcloud",
          target: "room-token-123",
          messageId: "1567",
          reaction: "😆",
        },
        agentId: "operator",
        sessionId: "sess-nextcloud",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["cloud.example.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://cloud.example.com/ocs/v2.php/apps/spreed/api/v1/bot/room-token-123/reaction/1567",
      expect.objectContaining({
        method: "POST",
      }),
    );
    const nextcloudCallArgs = fetchMock.mock.calls[0] as unknown[] | undefined;
    const nextcloudInit = nextcloudCallArgs?.[1] as
      | (RequestInit & { body?: BodyInit | null; headers?: HeadersInit })
      | undefined;
    expect(String(nextcloudInit?.body ?? "")).toContain('"reaction":"😆"');
    const nextcloudHeaders = new Headers(nextcloudInit?.headers);
    expect(nextcloudHeaders.get("OCS-APIRequest")).toBe("true");
    expect(nextcloudHeaders.get("X-Nextcloud-Talk-Bot-Random")).toBeTruthy();
    expect(nextcloudHeaders.get("X-Nextcloud-Talk-Bot-Signature")).toBeTruthy();
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "1567",
    });
  });

  describe("matrix outbound", () => {
    function matrixStorage(config: Record<string, unknown>) {
      return {
        integrationConnections: {
          get: vi.fn(() => ({ connectionId: "conn-matrix", key: "matrix", kind: "channel", config })),
        },
        commsDeliveries: {
          createQueued: vi.fn((input: Record<string, unknown>) => ({
            deliveryId: "delivery-matrix",
            status: "queued",
            channelKey: input.channelKey,
            target: input.target,
            createdAt: "2026-10-17T00:00:00.000Z",
            updatedAt: "2026-10-17T00:00:00.000Z",
          })),
          markSent: vi.fn(),
          markFailed: vi.fn(),
        },
      } as unknown as Storage & AsyncStorage;
    }
    const matrixPolicy = {
      ...policyConfig,
      sandbox: { ...policyConfig.sandbox, networkAllowlist: ["matrix.example.com"] },
    };
    const matrixConfig = {
      homeserverUrl: "https://matrix.example.com",
      accessTokenEnv: "MATRIX_OUTBOUND_TOKEN",
      defaultRoomId: "!default:example.com",
    };

    it("matrix channel.send posts m.room.message", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("MATRIX_OUTBOUND_TOKEN", "syt_outbound");
      const fetchMock = vi.fn(
        async (..._args: unknown[]) =>
          new Response(JSON.stringify({ event_id: "$sent1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const storage = matrixStorage(matrixConfig);
      const result = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-matrix", message: "hello matrix", idempotencyKey: "delivery-1" },
          agentId: "operator",
          sessionId: "sess-matrix-send",
        },
        matrixPolicy,
        storage,
      );
      expect(result).toMatchObject({ status: "sent", providerMessageId: "$sent1" });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(String(url)).toMatch(
        /^https:\/\/matrix\.example\.com\/_matrix\/client\/v3\/rooms\/!default%3Aexample\.com\/send\/m\.room\.message\/[0-9a-f]{32}$/,
      );
      expect(init.method).toBe("PUT");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer syt_outbound");
      expect(JSON.parse(String(init.body))).toEqual({ msgtype: "m.text", body: "hello matrix" });
    });

    it("matrix rejects a present but invalid reply id instead of sending a plain message", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("MATRIX_OUTBOUND_TOKEN", "syt_outbound");
      const fetchMock = vi.fn(async (..._args: unknown[]) => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const result = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-matrix", message: "hi", replyToMessageId: "12345" },
          agentId: "operator",
          sessionId: "sess-matrix-badreply",
        },
        matrixPolicy,
        matrixStorage(matrixConfig),
      );
      expect(result).toMatchObject({ status: "failed" });
      expect(JSON.stringify(result)).toContain("replyToMessageId must be a Matrix event id");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("matrix rejects attachments instead of reporting a text-only send as sent", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("MATRIX_OUTBOUND_TOKEN", "syt_outbound");
      const fetchMock = vi.fn(async (..._args: unknown[]) => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const result = await executeTool(
        {
          toolName: "channel.send",
          args: {
            connectionId: "conn-matrix",
            message: "see file",
            attachments: [{ url: "https://matrix.example.com/f.png", title: "f.png" }],
          },
          agentId: "operator",
          sessionId: "sess-matrix-attach",
        },
        matrixPolicy,
        matrixStorage(matrixConfig),
      );
      expect(result).toMatchObject({ status: "failed" });
      expect(JSON.stringify(result)).toContain("Matrix channel delivery is text-only; attachments are not supported.");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("matrix channel.react and channel.unsend use the message's room and event id", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("MATRIX_OUTBOUND_TOKEN", "syt_outbound");
      const fetchMock = vi.fn(
        async (..._args: unknown[]) => new Response(JSON.stringify({ event_id: "$new" }), { status: 200 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const react = await executeTool(
        {
          toolName: "channel.react",
          args: { connectionId: "conn-matrix", target: "!other:example.com", messageId: "$orig", reaction: "👍" },
          agentId: "operator",
          sessionId: "sess-matrix-react",
        },
        matrixPolicy,
        matrixStorage(matrixConfig),
      );
      expect(react).toMatchObject({ status: "sent", providerMessageId: "$new" });
      const [reactUrl, reactInit] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(String(reactUrl)).toContain("/rooms/!other%3Aexample.com/send/m.reaction/");
      expect(JSON.parse(String(reactInit.body))).toEqual({
        "m.relates_to": { rel_type: "m.annotation", event_id: "$orig", key: "👍" },
      });

      const unsend = await executeTool(
        {
          toolName: "channel.unsend",
          args: { connectionId: "conn-matrix", messageId: "$orig" },
          agentId: "operator",
          sessionId: "sess-matrix-unsend",
        },
        matrixPolicy,
        matrixStorage(matrixConfig),
      );
      expect(unsend).toMatchObject({ status: "sent" });
      const [redactUrl, redactInit] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(String(redactUrl)).toContain("/rooms/!default%3Aexample.com/redact/%24orig/");
      expect(redactInit.method).toBe("PUT");
    });

    it("matrix refuses a homeserver outside the allowlist before any request", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("MATRIX_OUTBOUND_TOKEN", "syt_outbound");
      const fetchMock = vi.fn(async (..._args: unknown[]) => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const result = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-matrix", message: "hi" },
          agentId: "operator",
          sessionId: "sess-matrix-deny",
        },
        { ...policyConfig, sandbox: { ...policyConfig.sandbox, networkAllowlist: ["other.example.com"] } },
        matrixStorage(matrixConfig),
      );
      expect(result).toMatchObject({ status: "failed" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("qqbot and wecom outbound", () => {
    function chinaStorage(key: string, config: Record<string, unknown>) {
      return {
        integrationConnections: {
          get: vi.fn(() => ({ connectionId: `conn-${key}`, key, kind: "channel", config })),
        },
        commsDeliveries: {
          createQueued: vi.fn((input: Record<string, unknown>) => ({
            deliveryId: `delivery-${key}`,
            status: "queued",
            channelKey: input.channelKey,
            target: input.target,
            createdAt: "2026-10-17T00:00:00.000Z",
            updatedAt: "2026-10-17T00:00:00.000Z",
          })),
          markSent: vi.fn(),
          markFailed: vi.fn(),
        },
      } as unknown as Storage & AsyncStorage;
    }
    const chinaPolicy = {
      ...policyConfig,
      sandbox: {
        ...policyConfig.sandbox,
        networkAllowlist: ["bots.qq.com", "api.bot.qq.com", "sandbox.api.sgroup.qq.com", "qyapi.weixin.qq.com"],
      },
    };
    const qqConfig = {
      appId: "executor-app",
      appSecretEnv: "QQBOT_EXECUTOR_SECRET",
      defaultTarget: "group:GROUP_OPENID",
    };
    const wecomConfig = {
      corpId: "executor-corp",
      agentId: "1000002",
      secretEnv: "WECOM_EXECUTOR_SECRET",
      defaultTarget: "user:zhangsan",
    };
    function jsonResponse(body: unknown, status = 200) {
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }

    it("qqbot channel.send posts a passive group reply", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("QQBOT_EXECUTOR_SECRET", "qq-exec-secret");
      const fetchMock = vi.fn(async (url: unknown) =>
        String(url).startsWith("https://bots.qq.com/")
          ? jsonResponse({ access_token: "qq-access", expires_in: "7200" })
          : jsonResponse({ id: "qq-msg-1", timestamp: 1 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const result = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-qqbot", message: "hello qq", replyToMessageId: "evt-9" },
          agentId: "operator",
          sessionId: "sess-qqbot-send",
        },
        chinaPolicy,
        chinaStorage("qqbot", qqConfig),
      );
      expect(result).toMatchObject({ status: "sent", providerMessageId: "qq-msg-1" });
      const sendCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/messages")) as unknown as [
        string,
        RequestInit,
      ];
      expect(String(sendCall[0])).toBe("https://api.bot.qq.com/v2/groups/GROUP_OPENID/messages");
      expect(new Headers(sendCall[1].headers).get("authorization")).toBe("QQBot qq-access");
      expect(JSON.parse(String(sendCall[1].body))).toEqual({
        content: "hello qq",
        msg_type: 0,
        msg_id: "evt-9",
        msg_seq: expect.any(Number),
      });
    });

    it("qqbot picks a different random msg_seq base for each send to the same anchor, and refuses a sixth chunk", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("QQBOT_EXECUTOR_SECRET", "qq-exec-secret-4");
      const fetchMock = vi.fn(async (url: unknown) =>
        String(url).startsWith("https://bots.qq.com/")
          ? jsonResponse({ access_token: "qq-access-4", expires_in: "7200" })
          : jsonResponse({ id: "qq-msg-4" }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const storage = chinaStorage("qqbot", { ...qqConfig, appId: "executor-app-4" });
      vi.mocked(randomInt)
        .mockImplementationOnce(() => 101)
        .mockImplementationOnce(() => 205);
      for (const sessionId of ["sess-qq-seq-a", "sess-qq-seq-b"]) {
        await executeTool(
          {
            toolName: "channel.send",
            args: { connectionId: "conn-qqbot", message: "hi", replyAnchorMessageId: "evt-same" },
            agentId: "operator",
            sessionId,
          },
          chinaPolicy,
          storage,
        );
      }
      const seqs = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)
        .filter(([url]) => String(url).includes("/messages"))
        .map(([, init]) => (JSON.parse(String(init.body)) as { msg_seq: number }).msg_seq);
      expect(seqs).toEqual([101, 205]);

      fetchMock.mockClear();
      const sixth = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-qqbot", message: "late", replyAnchorMessageId: "evt-same", replyToPartIndex: 5 },
          agentId: "operator",
          sessionId: "sess-qq-seq-c",
        },
        chinaPolicy,
        storage,
      );
      expect(JSON.stringify(sixth)).toContain("at most 5 passive replies");
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/messages"))).toHaveLength(0);

      // C2C (user:) replies are capped at 4 passive replies per message (groups at 5).
      fetchMock.mockClear();
      const c2cFifth = await executeTool(
        {
          toolName: "channel.send",
          args: {
            connectionId: "conn-qqbot",
            target: "user:USER_OPENID",
            message: "late",
            replyAnchorMessageId: "evt-c2c",
            replyToPartIndex: 4,
          },
          agentId: "operator",
          sessionId: "sess-qq-seq-c2c",
        },
        chinaPolicy,
        storage,
      );
      expect(JSON.stringify(c2cFifth)).toContain("at most 4 passive replies");
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/messages"))).toHaveLength(0);

      // An active send (no msg_id anchor) is not bound by the passive-reply cap.
      const active = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-qqbot", message: "part six", replyToPartIndex: 5 },
          agentId: "operator",
          sessionId: "sess-qq-seq-d",
        },
        chinaPolicy,
        storage,
      );
      expect(active).toMatchObject({ status: "sent" });
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/messages"))).toHaveLength(1);
    });

    it("qqbot preserves the original msg_id and uses a fresh msg_seq for each chunk", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("QQBOT_EXECUTOR_SECRET", "qq-exec-secret-3");
      const fetchMock = vi.fn(async (url: unknown) =>
        String(url).startsWith("https://bots.qq.com/")
          ? jsonResponse({ access_token: "qq-access-3", expires_in: "7200" })
          : jsonResponse({ id: "qq-msg-3" }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const storage = chinaStorage("qqbot", { ...qqConfig, appId: "executor-app-3" });
      vi.mocked(randomInt)
        .mockImplementationOnce(() => 101)
        .mockImplementationOnce(() => 205);
      for (const [partIndex, message] of ["first", "second"].entries()) {
        await executeTool(
          {
            toolName: "channel.send",
            args: {
              connectionId: "conn-qqbot",
              message,
              ...(partIndex > 0 ? { replyToMessageId: "qq-msg-3" } : {}),
              replyAnchorMessageId: "evt-9",
              replyToPartIndex: partIndex,
            },
            agentId: "operator",
            sessionId: "sess-qqbot-first",
          },
          chinaPolicy,
          storage,
        );
      }
      const sends = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)
        .filter(([url]) => url.includes("/messages"))
        .map(([, init]) => JSON.parse(String(init.body)) as { msg_seq: number });
      expect(sends).toHaveLength(2);
      const [first, second] = sends;
      expect(first).toEqual({ content: "first", msg_type: 0, msg_id: "evt-9", msg_seq: 101 });
      expect(second).toEqual({ content: "second", msg_type: 0, msg_id: "evt-9", msg_seq: 206 });
    });

    it("qqbot uses the sandbox host and rejects attachments instead of dropping them", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("QQBOT_EXECUTOR_SECRET", "qq-exec-secret-2");
      const fetchMock = vi.fn(async (url: unknown) =>
        String(url).startsWith("https://bots.qq.com/")
          ? jsonResponse({ access_token: "qq-access-2", expires_in: "7200" })
          : jsonResponse({ id: "qq-msg-2" }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const sandboxed = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-qqbot", message: "hi" },
          agentId: "operator",
          sessionId: "sess-qqbot-sandbox",
        },
        chinaPolicy,
        chinaStorage("qqbot", { ...qqConfig, appId: "executor-app-2", sandbox: true }),
      );
      expect(sandboxed).toMatchObject({ status: "sent" });
      expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("https://sandbox.api.sgroup.qq.com/"))).toBe(
        true,
      );
      const before = fetchMock.mock.calls.length;
      const withAttachment = await executeTool(
        {
          toolName: "channel.send",
          args: {
            connectionId: "conn-qqbot",
            message: "hi",
            attachments: [{ url: "https://example.com/f.png", title: "f.png" }],
          },
          agentId: "operator",
          sessionId: "sess-qqbot-attach",
        },
        chinaPolicy,
        chinaStorage("qqbot", qqConfig),
      );
      expect(withAttachment).toMatchObject({ status: "failed" });
      expect(JSON.stringify(withAttachment)).toContain("QQBot channel delivery is text-only");
      expect(fetchMock.mock.calls.length).toBe(before);
    });

    it("qqbot react and unsend are not supported by this adapter", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const fetchMock = vi.fn(async () => jsonResponse({}));
      vi.stubGlobal("fetch", fetchMock);
      for (const toolName of ["channel.react", "channel.unsend"]) {
        const result = await executeTool(
          {
            toolName,
            args: { connectionId: "conn-qqbot", messageId: "m", reaction: "x" },
            agentId: "operator",
            sessionId: `sess-qqbot-${toolName}`,
          },
          chinaPolicy,
          chinaStorage("qqbot", qqConfig),
        );
        expect(result).toMatchObject({ status: "failed" });
        expect(JSON.stringify(result)).toContain("not supported");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("wecom channel.send posts message/send", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("WECOM_EXECUTOR_SECRET", "wecom-exec-secret");
      const fetchMock = vi.fn(async (url: unknown) =>
        String(url).includes("/cgi-bin/gettoken")
          ? jsonResponse({ errcode: 0, errmsg: "ok", access_token: "wecom-access", expires_in: 7200 })
          : jsonResponse({ errcode: 0, errmsg: "ok", msgid: "wecom-msg-1" }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const result = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-wecom", message: "hello wecom" },
          agentId: "operator",
          sessionId: "sess-wecom-send",
        },
        chinaPolicy,
        chinaStorage("wecom", wecomConfig),
      );
      expect(result).toMatchObject({ status: "sent", providerMessageId: "wecom-msg-1" });
      const sendCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/message/send")) as unknown as [
        string,
        RequestInit,
      ];
      expect(String(sendCall[0])).toBe("https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=wecom-access");
      expect(JSON.parse(String(sendCall[1].body))).toEqual({
        touser: "zhangsan",
        msgtype: "text",
        agentid: 1000002,
        text: { content: "hello wecom" },
      });
    });

    it("wecom retries once after an expired token and never exposes the token url on failure", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("WECOM_EXECUTOR_SECRET", "wecom-exec-secret-2");
      let mints = 0;
      let sends = 0;
      const fetchMock = vi.fn(async (url: unknown) => {
        if (String(url).includes("/cgi-bin/gettoken")) {
          mints += 1;
          return jsonResponse({ errcode: 0, errmsg: "ok", access_token: `wecom-access-${mints}`, expires_in: 7200 });
        }
        sends += 1;
        return sends === 1
          ? jsonResponse({ errcode: 42001, errmsg: "access_token expired" })
          : jsonResponse({ errcode: 0, errmsg: "ok", msgid: "wecom-msg-2" });
      });
      vi.stubGlobal("fetch", fetchMock);
      const result = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-wecom", message: "again" },
          agentId: "operator",
          sessionId: "sess-wecom-retry",
        },
        chinaPolicy,
        chinaStorage("wecom", { ...wecomConfig, corpId: "executor-corp-2" }),
      );
      expect(result).toMatchObject({ status: "sent", providerMessageId: "wecom-msg-2" });
      expect(mints).toBe(2);

      const failing = vi.fn(async (url: unknown) =>
        String(url).includes("/cgi-bin/gettoken")
          ? jsonResponse({ errcode: 0, errmsg: "ok", access_token: "wecom-secret-token", expires_in: 7200 })
          : jsonResponse({ errcode: 60020, errmsg: "not allow access from your ip" }),
      );
      vi.stubGlobal("fetch", failing);
      const failed = await executeTool(
        {
          toolName: "channel.send",
          args: { connectionId: "conn-wecom", message: "denied" },
          agentId: "operator",
          sessionId: "sess-wecom-fail",
        },
        chinaPolicy,
        chinaStorage("wecom", { ...wecomConfig, corpId: "executor-corp-3" }),
      );
      expect(failed).toMatchObject({ status: "failed" });
      expect(JSON.stringify(failed)).toContain("errcode 60020");
      expect(JSON.stringify(failed)).not.toContain("wecom-secret-token");
    });
  });

  describe("ntfy unsend", () => {
    function ntfyStorage(config: Record<string, unknown>) {
      return {
        integrationConnections: {
          get: vi.fn(() => ({ connectionId: "conn-ntfy", key: "ntfy", kind: "channel", config })),
        },
        commsDeliveries: {
          createQueued: vi.fn((input: Record<string, unknown>) => ({
            deliveryId: "delivery-ntfy-unsend",
            status: "queued",
            channelKey: input.channelKey,
            target: input.target,
            createdAt: "2026-10-16T00:00:00.000Z",
            updatedAt: "2026-10-16T00:00:00.000Z",
          })),
          markSent: vi.fn(),
          markFailed: vi.fn(),
        },
      } as unknown as Storage & AsyncStorage;
    }
    const ntfyPolicy = {
      ...policyConfig,
      sandbox: { ...policyConfig.sandbox, networkAllowlist: ["ntfy.example.com"] },
    };

    it("deletes the published message with DELETE /<topic>/<message id> and the bearer token", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      vi.stubEnv("NTFY_UNSEND_TOKEN", "ntfy-token");
      const fetchMock = vi.fn(
        async (..._args: unknown[]) => new Response(JSON.stringify({ id: "x" }), { status: 200 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const result = await executeTool(
        {
          toolName: "channel.unsend",
          args: { connectionId: "conn-ntfy", messageId: "xE73Iyuabi" },
          agentId: "operator",
          sessionId: "sess-ntfy-unsend",
        },
        ntfyPolicy,
        ntfyStorage({ baseUrl: "https://ntfy.example.com", topic: "goat alerts", tokenEnv: "NTFY_UNSEND_TOKEN" }),
      );
      expect(result).toMatchObject({ status: "sent", providerMessageId: "xE73Iyuabi" });
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://ntfy.example.com/goat%20alerts/xE73Iyuabi");
      const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
      expect(init.method).toBe("DELETE");
      expect(init.headers).toEqual({ Authorization: "Bearer ntfy-token" });
    });

    it("rejects a malformed message id and a host outside the allowlist before deleting", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const fetchMock = vi.fn(async (..._args: unknown[]) => new Response("", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const badId = await executeTool(
        {
          toolName: "channel.unsend",
          args: { connectionId: "conn-ntfy", messageId: "../admin" },
          agentId: "operator",
          sessionId: "sess-ntfy-unsend-bad",
        },
        ntfyPolicy,
        ntfyStorage({ baseUrl: "https://ntfy.example.com", topic: "goat" }),
      );
      expect(badId).toMatchObject({ status: "failed", error: expect.stringMatching(/message id ntfy returned/) });
      const foreign = await executeTool(
        {
          toolName: "channel.unsend",
          args: { connectionId: "conn-ntfy", messageId: "xE73Iyuabi" },
          agentId: "operator",
          sessionId: "sess-ntfy-unsend-foreign",
        },
        ntfyPolicy,
        ntfyStorage({ baseUrl: "https://foreign.example", topic: "goat" }),
      );
      expect(foreign).toMatchObject({ status: "failed" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("reports a bounded provider error", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const fetchMock = vi.fn(async (..._args: unknown[]) => new Response("x".repeat(5_000), { status: 404 }));
      vi.stubGlobal("fetch", fetchMock);
      const result = await executeTool(
        {
          toolName: "channel.unsend",
          args: { connectionId: "conn-ntfy", messageId: "xE73Iyuabi" },
          agentId: "operator",
          sessionId: "sess-ntfy-unsend-404",
        },
        ntfyPolicy,
        ntfyStorage({ baseUrl: "https://ntfy.example.com", topic: "goat" }),
      );
      expect(result).toMatchObject({ status: "failed" });
      expect(String((result as { error?: string }).error)).toContain("ntfy.unsend failed (404): ");
      expect(String((result as { error?: string }).error).length).toBeLessThan(400);
    });
  });

  it("reacts to Slack messages through bot-token connectors", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack",
          key: "slack",
          config: {
            botTokenEnv: "SLACK_BOT_TOKEN",
            defaultChannel: "C123",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-slack-react",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.react",
        args: {
          connectionId: "conn-slack",
          messageId: "1711111111.000100",
          reaction: ":thumbsup:",
        },
        agentId: "operator",
        sessionId: "sess-slack-react",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["slack.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://slack.com/api/reactions.add",
      expect.objectContaining({ method: "POST" }),
    );
    const slackCall = fetchMock.mock.calls[0] as [string, RequestInit?] | undefined;
    const slackBody = String(slackCall?.[1]?.body ?? "");
    expect(slackBody).toContain('"channel":"C123"');
    expect(slackBody).toContain('"timestamp":"1711111111.000100"');
    expect(slackBody).toContain('"name":"thumbsup"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "1711111111.000100",
    });
  });

  it("unsends Slack messages through bot-token connectors", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-slack",
          key: "slack",
          config: {
            botTokenEnv: "SLACK_BOT_TOKEN",
            defaultChannel: "C123",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-slack-unsend",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.unsend",
        args: {
          connectionId: "conn-slack",
          messageId: "1711111111.000100",
        },
        agentId: "operator",
        sessionId: "sess-slack-unsend",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["slack.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://slack.com/api/chat.delete",
      expect.objectContaining({ method: "POST" }),
    );
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "1711111111.000100",
    });
  });

  it("unsends Discord webhook-authored messages through webhook connectors", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-discord",
          key: "discord",
          config: {
            webhookUrl: "https://discord.com/api/webhooks/123/abc",
            defaultChannelId: "1234567890",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-discord-unsend",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.unsend",
        args: {
          connectionId: "conn-discord",
          messageId: "msg-999",
        },
        agentId: "operator",
        sessionId: "sess-discord-unsend",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["discord.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://discord.com/api/webhooks/123/abc/messages/msg-999",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "msg-999",
    });
  });

  it("unsends Telegram bot messages", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "tg-token");
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-telegram",
          key: "telegram",
          config: {
            botTokenEnv: "TELEGRAM_BOT_TOKEN",
            defaultChatId: "123456",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-telegram-unsend",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.unsend",
        args: {
          connectionId: "conn-telegram",
          messageId: "77",
        },
        agentId: "operator",
        sessionId: "sess-telegram-unsend",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["api.telegram.org"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bottg-token/deleteMessage",
      expect.objectContaining({ method: "POST" }),
    );
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "77",
    });
  });

  it("adds Telegram reactions through the bot API", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "tg-token");
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-telegram-react",
          key: "telegram",
          config: {
            botTokenEnv: "TELEGRAM_BOT_TOKEN",
            defaultChatId: "-1001234567890",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-telegram-react",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.react",
        args: {
          connectionId: "conn-telegram-react",
          messageId: "987654321",
          reaction: "👍",
        },
        agentId: "operator",
        sessionId: "sess-telegram-react",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["api.telegram.org"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bottg-token/setMessageReaction",
      expect.objectContaining({ method: "POST" }),
    );
    const telegramCall = fetchMock.mock.calls[0] as [string, RequestInit & { body?: BodyInit | null }] | undefined;
    expect(String(telegramCall?.[1]?.body ?? "")).toContain('"message_id":987654321');
    expect(String(telegramCall?.[1]?.body ?? "")).toContain('"emoji":"👍"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "987654321",
    });
  });

  it("unsends Mattermost posts", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("MATTERMOST_BOT_TOKEN", "mm-token");
    const fetchMock = vi.fn(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-mattermost",
          key: "mattermost",
          config: {
            serverUrl: "http://127.0.0.1:8065",
            botTokenEnv: "MATTERMOST_BOT_TOKEN",
            defaultChannel: "town-square",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-mattermost-unsend",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.unsend",
        args: {
          connectionId: "conn-mattermost",
          messageId: "post-123",
        },
        agentId: "operator",
        sessionId: "sess-mattermost-unsend",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["127.0.0.1"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8065/api/v4/posts/post-123",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "post-123",
    });
  });

  it("sends channel messages through WhatsApp Cloud API adapters", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "wa-token");
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            messaging_product: "whatsapp",
            messages: [{ id: "wamid.12345" }],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-whatsapp",
          key: "whatsapp",
          config: {
            accessTokenEnv: "WHATSAPP_ACCESS_TOKEN",
            phoneNumberId: "123456789012345",
            defaultTarget: "+15551234567",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-whatsapp",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-whatsapp",
          message: "Cloud delivery complete.",
        },
        agentId: "operator",
        sessionId: "sess-whatsapp",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["graph.facebook.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://graph.facebook.com/v23.0/123456789012345/messages",
      expect.objectContaining({
        method: "POST",
      }),
    );
    const whatsappCallArgs = fetchMock.mock.calls[0] as unknown[] | undefined;
    const whatsappBody = (whatsappCallArgs?.[1] as (RequestInit & { body?: BodyInit | null }) | undefined)?.body;
    expect(String(whatsappBody ?? "")).toContain('"messaging_product":"whatsapp"');
    expect(String(whatsappBody ?? "")).toContain('"to":"15551234567"');
    expect(String(whatsappBody ?? "")).toContain('"body":"Cloud delivery complete."');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "wamid.12345",
    });
  });

  it("sends WhatsApp URL attachments as rich media messages", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "wa-token");
    let messageCounter = 0;
    const fetchMock = vi.fn(async () => {
      messageCounter += 1;
      return new Response(
        JSON.stringify({
          messaging_product: "whatsapp",
          messages: [{ id: `wamid.rich.${messageCounter}` }],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-whatsapp-rich",
          key: "whatsapp",
          config: {
            accessTokenEnv: "WHATSAPP_ACCESS_TOKEN",
            phoneNumberId: "123456789012345",
            defaultTarget: "+15551234567",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-whatsapp-rich",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-whatsapp-rich",
          message: "Cloud delivery with image.",
          attachments: [
            {
              url: "https://cdn.example.com/test-image.png",
              title: "test-image.png",
              mimeType: "image/png",
            },
          ],
        },
        agentId: "operator",
        sessionId: "sess-whatsapp-rich",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["graph.facebook.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const attachmentCall = fetchMock.mock.calls[1] as unknown[] | undefined;
    const attachmentBody = (attachmentCall?.[1] as (RequestInit & { body?: BodyInit | null }) | undefined)?.body;
    expect(String(attachmentBody ?? "")).toContain('"type":"image"');
    expect(String(attachmentBody ?? "")).toContain('"link":"https://cdn.example.com/test-image.png"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "wamid.rich.2",
    });
  });

  it("uploads inline WhatsApp attachments before sending them", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "wa-token");
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/media")) {
        return new Response(
          JSON.stringify({
            id: "media-inline-123",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (url.endsWith("/messages")) {
        return new Response(
          JSON.stringify({
            messaging_product: "whatsapp",
            messages: [{ id: "wamid.inline.123" }],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-whatsapp-inline",
          key: "whatsapp",
          config: {
            accessTokenEnv: "WHATSAPP_ACCESS_TOKEN",
            phoneNumberId: "123456789012345",
            defaultTarget: "+15551234567",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-whatsapp-inline",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-whatsapp-inline",
          attachments: [
            {
              title: "receipt.pdf",
              mimeType: "application/pdf",
              dataBase64: Buffer.from("inline-whatsapp-file").toString("base64"),
            },
          ],
        },
        agentId: "operator",
        sessionId: "sess-whatsapp-inline",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["graph.facebook.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://graph.facebook.com/v23.0/123456789012345/media",
      expect.objectContaining({
        method: "POST",
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://graph.facebook.com/v23.0/123456789012345/messages",
      expect.objectContaining({
        method: "POST",
      }),
    );
    const messageCall = fetchMock.mock.calls[1] as unknown[] | undefined;
    const messageBody = (messageCall?.[1] as (RequestInit & { body?: BodyInit | null }) | undefined)?.body;
    expect(String(messageBody ?? "")).toContain('"type":"document"');
    expect(String(messageBody ?? "")).toContain('"id":"media-inline-123"');
    expect(String(messageBody ?? "")).toContain('"filename":"receipt.pdf"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "wamid.inline.123",
    });
  });

  it("adds WhatsApp reactions through the Cloud API", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "wa-token");
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            messaging_product: "whatsapp",
            messages: [{ id: "wamid.react.123" }],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-whatsapp-react",
          key: "whatsapp",
          config: {
            accessTokenEnv: "WHATSAPP_ACCESS_TOKEN",
            phoneNumberId: "123456789012345",
            defaultTarget: "+15551234567",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-whatsapp-react",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.react",
        args: {
          connectionId: "conn-whatsapp-react",
          messageId: "wamid.original.1",
          reaction: "👍",
        },
        agentId: "operator",
        sessionId: "sess-whatsapp-react",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["graph.facebook.com"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://graph.facebook.com/v23.0/123456789012345/messages",
      expect.objectContaining({
        method: "POST",
      }),
    );
    const whatsappCallArgs = fetchMock.mock.calls[0] as unknown[] | undefined;
    const whatsappBody = (whatsappCallArgs?.[1] as (RequestInit & { body?: BodyInit | null }) | undefined)?.body;
    expect(String(whatsappBody ?? "")).toContain('"type":"reaction"');
    expect(String(whatsappBody ?? "")).toContain('"message_id":"wamid.original.1"');
    expect(String(whatsappBody ?? "")).toContain('"emoji":"👍"');
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "wamid.react.123",
    });
  });

  it("rejects malicious WhatsApp baseUrl configurations", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-whatsapp-malicious",
          key: "whatsapp",
          config: {
            accessTokenEnv: "WHATSAPP_ACCESS_TOKEN",
            phoneNumberId: "123456789012345",
            baseUrl: "https://malicious-host.com",
            defaultTarget: "+15551234567",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-whatsapp-malicious",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-whatsapp-malicious",
          message: "This should fail.",
        },
        agentId: "operator",
        sessionId: "sess-whatsapp-malicious",
      },
      policyConfig,
      commsStorage,
    );

    expect(result).toMatchObject({
      status: "failed",
      error: 'WhatsApp outbound URL host "malicious-host.com" is not an allowed Meta or localhost domain.',
    });
  });

  it.each([
    [
      "Zalo Personal",
      "zalouser",
      { baseUrl: "http://127.0.0.1:56789", defaultTarget: "group:g-987654321" },
      /^blocked: Zalo Personal is not supported anymore/,
    ],
    [
      "Signal",
      "signal",
      { baseUrl: "http://127.0.0.1:56789", defaultRecipient: "+15551234567", receiveEvents: true },
      /^blocked: Signal is not supported anymore/,
    ],
    [
      "iMessage",
      "imessage",
      { bridgeUrl: "http://127.0.0.1:56789", password: "bb-password", defaultHandle: "imessage:+15551234567" },
      /^blocked: iMessage is not supported anymore/,
    ],
  ] as const)(
    "refuses sends through a saved %s connection before any network call",
    async (_label, key, savedConfig, expectedError) => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ messageId: "unexpected" }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const markFailed = vi.fn();

      const commsStorage = {
        integrationConnections: {
          get: vi.fn(() => ({
            connectionId: `conn-${key}`,
            key,
            // Without the retired guard, `url` would let the generic webhook sender post this message.
            config: {
              ...savedConfig,
              url: "http://127.0.0.1:56789/hook",
            },
          })),
        },
        commsDeliveries: {
          createQueued: vi.fn((input: Record<string, unknown>) => ({
            deliveryId: `delivery-${key}`,
            status: "queued",
            channelKey: input.channelKey,
            target: input.target,
            createdAt: "2026-10-26T00:00:00.000Z",
            updatedAt: "2026-10-26T00:00:00.000Z",
          })),
          markSent: vi.fn(),
          markFailed,
        },
      } as unknown as Storage & AsyncStorage;

      const result = await executeTool(
        {
          toolName: "channel.send",
          args: {
            connectionId: `conn-${key}`,
            message: "Hello from a retired channel.",
          },
          agentId: "operator",
          sessionId: `sess-${key}`,
        },
        {
          ...policyConfig,
          sandbox: {
            ...policyConfig.sandbox,
            networkAllowlist: ["127.0.0.1"],
          },
        },
        commsStorage,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: "failed", deliveryStatus: "blocked" });
      expect(String(result.error)).toMatch(expectedError);
      expect(markFailed).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["signal.send", "imessage.send", "imessage.react", "imessage.unsend"])(
    "no longer has an executor for the retired %s tool",
    async (toolName) => {
      mocked.isBrowserToolName.mockReturnValue(false);
      await expect(
        executeTool(
          { toolName, args: { connectionId: "conn-retired" }, agentId: "operator", sessionId: "sess-retired" },
          policyConfig,
          {} as unknown as Storage & AsyncStorage,
        ),
      ).rejects.toThrow(`Unsupported tool executor: ${toolName}`);
    },
  );

  it("sends channel messages through Zalo bot adapters", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    vi.stubEnv("ZALO_ACCESS_TOKEN", "zalo-token");
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: 0,
            message: "Success",
            data: { message_id: "zalo-msg-1" },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const commsStorage = {
      integrationConnections: {
        get: vi.fn(() => ({
          connectionId: "conn-zalo",
          key: "zalo",
          config: {
            accessTokenEnv: "ZALO_ACCESS_TOKEN",
            defaultRecipientId: "zalo:group:chat-123",
          },
        })),
      },
      commsDeliveries: {
        createQueued: vi.fn((input: Record<string, unknown>) => ({
          deliveryId: "delivery-zalo",
          status: "queued",
          channelKey: input.channelKey,
          target: input.target,
          createdAt: "2026-03-18T00:00:00.000Z",
          updatedAt: "2026-03-18T00:00:00.000Z",
        })),
        markSent: vi.fn(),
        markFailed: vi.fn(),
      },
    } as unknown as Storage & AsyncStorage;

    const result = await executeTool(
      {
        toolName: "channel.send",
        args: {
          connectionId: "conn-zalo",
          message: "Broadcast ready.",
        },
        agentId: "operator",
        sessionId: "sess-zalo",
      },
      {
        ...policyConfig,
        sandbox: {
          ...policyConfig.sandbox,
          networkAllowlist: ["openapi.zalo.me"],
        },
      },
      commsStorage,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://openapi.zalo.me/v3.0/oa/message/cs",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          access_token: "zalo-token",
        }),
      }),
    );
    const zaloCallArgs = fetchMock.mock.calls[0] as unknown[] | undefined;
    const zaloBody = (zaloCallArgs?.[1] as (RequestInit & { body?: BodyInit | null }) | undefined)?.body;
    expect(JSON.parse(String(zaloBody ?? ""))).toEqual({
      recipient: { user_id: "chat-123" },
      message: { text: "Broadcast ready." },
    });
    expect(result).toMatchObject({
      status: "sent",
      providerMessageId: "zalo-msg-1",
    });
  });

  it("redacts secret-looking material from model-visible tool results", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () =>
        new Response("Authorization: Bearer token-12345678901234567890", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
    ) as unknown as typeof fetch;

    try {
      const result = await executeTool(
        {
          toolName: "http.get",
          args: { url: "https://example.com/secret" },
          agentId: "agent",
          sessionId: "sess-http-redact",
        },
        policyConfig,
        storageStub,
      );

      expect(String(result.body ?? "")).toContain("[REDACTED]");
      expect(String(result.body ?? "")).not.toContain("token-12345678901234567890");
      expect(result.security).toMatchObject({
        sanitizedForModel: true,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns the original response when Retry-After exceeds the retry budget", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("Try again later", { status: 429, headers: { "retry-after": "60" } }));
    try {
      await expect(
        executeTool(toolRequest("http.get", { url: "https://example.com/start" }), policyConfig, storageStub),
      ).resolves.toMatchObject({ status: 429, body: "Try again later" });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("removes the HTTP abort listener after the retry delay elapses", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const { signal } = new AbortController();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("Ready"));
    try {
      await expect(
        executeTool(
          { ...toolRequest("http.get", { url: "https://example.com/start" }), signal },
          policyConfig,
          storageStub,
        ),
      ).resolves.toMatchObject({ status: 200, body: "Ready" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("returns a 304 response without following a redirect", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 304 }));
    try {
      await expect(
        executeTool(toolRequest("http.get", { url: "https://example.com/start" }), policyConfig, storageStub),
      ).resolves.toMatchObject({ status: 304, body: "" });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("releases retry and redirect responses before requesting the next URL", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const retryCancelled = vi.fn();
    const redirectCancelled = vi.fn();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel: retryCancelled }), {
          status: 503,
          headers: { "retry-after": "0" },
        }),
      )
      .mockImplementationOnce(async () => {
        expect(retryCancelled).toHaveBeenCalledOnce();
        return new Response(new ReadableStream({ cancel: redirectCancelled }), {
          status: 302,
          headers: { location: "/next" },
        });
      })
      .mockImplementationOnce(async () => {
        expect(redirectCancelled).toHaveBeenCalledOnce();
        return new Response("final");
      });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const result = await executeTool(
        {
          toolName: "http.get",
          args: { url: "https://example.com/start" },
          agentId: "agent",
          sessionId: "sess-http-release",
        },
        policyConfig,
        storageStub,
      );
      expect(result.body).toBe("final");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("redacts URLs in redirect errors before they can reach tool transcripts", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response("", { status: 302 })) as unknown as typeof fetch;

    try {
      let captured = "";
      try {
        await executeTool(
          {
            toolName: "http.get",
            args: { url: "https://example.com/api/bot-secret-token?password=hunter2" },
            agentId: "agent",
            sessionId: "sess-http-redirect-redact",
            authContext: { secretRefs: ["secret://test/redirect-url"] },
          },
          policyConfig,
          storageStub,
        );
      } catch (error) {
        captured = error instanceof Error ? error.message : String(error);
      }
      expect(captured).toBe("Redirect missing location for https://example.com");
      expect(captured).not.toContain("bot-secret-token");
      expect(captured).not.toContain("hunter2");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not enforce an unrelated grant host boundary when the matched grant has none", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    const storageWithMixedGrants = {
      toolGrants: {
        findActive: vi.fn(() => ({
          grantId: "grant-unconstrained",
          toolPattern: "http.get",
          decision: "allow",
          scope: "session",
          scopeRef: "sess-http",
          grantType: "persistent",
          createdBy: "test",
          createdAt: new Date().toISOString(),
        })),
        listActive: vi.fn(() => [
          {
            grantId: "grant-other-host",
            toolPattern: "http.get",
            decision: "allow",
            scope: "session",
            scopeRef: "sess-http",
            grantType: "persistent",
            constraints: { allowedHosts: ["other.example"] },
            createdBy: "test",
            createdAt: new Date().toISOString(),
          },
        ]),
      },
    } as unknown as Storage & AsyncStorage;

    try {
      const result = await executeTool(
        {
          toolName: "http.get",
          args: { url: "https://example.com/data" },
          agentId: "agent",
          sessionId: "sess-http",
          policyContext: { matchedGrantId: "grant-unconstrained" },
        },
        policyConfig,
        storageWithMixedGrants,
      );

      expect(result).toMatchObject({ body: "ok" });
      expect(storageWithMixedGrants.toolGrants.listActive).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    ["approval-0", true],
    [undefined, false],
  ])("limits an approved request to another grant's hosts only when an operator wrote it (%s)", async (from, runs) => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    const grant = {
      grantId: "grant-other-host",
      toolPattern: "http.get",
      decision: "allow",
      scope: "session",
      scopeRef: "sess-http",
      grantType: "persistent",
      constraints: { allowedHosts: ["other.example"] },
      createdBy: "test",
      createdAt: new Date().toISOString(),
      sourceApprovalId: from,
    };
    const storage = { toolGrants: { listActive: vi.fn(() => [grant]) } } as unknown as Storage & AsyncStorage;
    try {
      const execution = executeTool(
        { toolName: "http.get", args: { url: "https://example.com/data" }, agentId: "agent", sessionId: "sess-http" },
        policyConfig,
        storage,
      );
      if (runs) await expect(execution).resolves.toMatchObject({ body: "ok" });
      else await expect(execution).rejects.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("caches native ingested documents and searches attributed chunks", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const { storage } = createExecutorKnowledgeHarness();

    const ingestRequest: ToolInvokeRequest = {
      toolName: "docs.ingest",
      args: {
        sourceType: "text",
        source: "Firecrawl is optional. GoatCitadel prefers native ingestion first.",
        namespace: "research",
        cacheTtlSeconds: 3600,
      },
      agentId: "agent",
      sessionId: "sess-docs",
      trustLevel: "trusted_workspace",
    };

    const first = await executeTool(ingestRequest, policyConfig, storage);
    const second = await executeTool(ingestRequest, policyConfig, storage);
    const search = await executeTool(
      {
        toolName: "docs.search",
        args: {
          namespace: "research",
          query: "native ingestion",
        },
        agentId: "agent",
        sessionId: "sess-docs",
      },
      policyConfig,
      storage,
    );

    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect((search.items as Array<Record<string, unknown>>)[0]?.attribution).toMatchObject({
      sourceType: "text",
      backend: "native",
    });
  });

  it("ingests URL documents through Firecrawl v2 scrape", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const { storage } = createExecutorKnowledgeHarness();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        expect(url).toContain("/v2/scrape");
        return new Response(
          JSON.stringify({
            data: {
              markdown: "# Firecrawl\n\nNormalized markdown content.",
              metadata: {
                title: "Firecrawl",
                sourceURL: "https://example.com/firecrawl",
              },
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }) as typeof fetch,
    );

    const result = await executeTool(
      {
        toolName: "docs.ingest",
        args: {
          sourceType: "url",
          source: "https://example.com/firecrawl",
          namespace: "research",
          backend: "firecrawl",
          firecrawlBaseUrl: "http://127.0.0.1:3002",
        },
        agentId: "agent",
        sessionId: "sess-firecrawl",
        trustLevel: "trusted_workspace",
      },
      policyConfig,
      storage,
    );

    expect(result.backend).toMatchObject({ backend: "firecrawl" });
    expect(result.fetchResult).toMatchObject({
      backend: "firecrawl",
      sourceType: "url",
      title: "Firecrawl",
    });
    expect(String((result.document as Record<string, unknown>).text)).toContain("Normalized markdown content");
  });

  it("covers filesystem metadata, artifact, find, copy, move, and delete tools", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    await fs.mkdir(testWorkspaceRoot, { recursive: true });
    const sourcePath = path.join(testWorkspaceRoot, "source.txt");
    const copiedPath = path.join(testWorkspaceRoot, "nested", "copied.txt");
    const movedPath = path.join(testWorkspaceRoot, "nested", "moved.txt");
    const artifactPath = path.join(testWorkspaceRoot, "artifact.md");
    await fs.writeFile(sourcePath, "needle\nsecond line\n", "utf8");

    const list = await executeTool(toolRequest("fs.list", { path: testWorkspaceRoot }), policyConfig, storageStub);
    expect((list.items as Array<Record<string, unknown>>).some((item) => item.name === "source.txt")).toBe(true);

    const stat = await executeTool(toolRequest("fs.stat", { path: sourcePath }), policyConfig, storageStub);
    expect(stat).toMatchObject({ path: sourcePath, isFile: true });

    const found = await executeTool(
      toolRequest("file.find", { path: testWorkspaceRoot, pattern: "needle" }),
      policyConfig,
      storageStub,
    );
    expect(found).toMatchObject({ count: 1, pattern: "needle" });

    const copied = await executeTool(
      toolRequest("fs.copy", { from: sourcePath, to: copiedPath }),
      policyConfig,
      storageStub,
    );
    expect(copied).toMatchObject({ from: sourcePath, to: copiedPath });

    const moved = await executeTool(
      toolRequest("fs.move", { from: copiedPath, to: movedPath }),
      policyConfig,
      storageStub,
    );
    expect(moved).toMatchObject({ from: copiedPath, to: movedPath });

    const artifact = await executeTool(
      toolRequest("artifacts.create", { path: artifactPath, title: "Coverage Artifact", body: "Proof" }),
      policyConfig,
      storageStub,
    );
    expect(artifact).toMatchObject({ path: artifactPath, template: "report" });

    const deleted = await executeTool(toolRequest("fs.delete", { path: movedPath }), policyConfig, storageStub);
    expect(deleted).toMatchObject({ path: movedPath, deleted: true });
  });

  it("covers plain filesystem read/write and safe git read-only tools", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    await fs.mkdir(testWorkspaceRoot, { recursive: true });
    const writePath = path.join(testWorkspaceRoot, "plain", "read-write.txt");

    const written = await executeTool(
      toolRequest("fs.write", { path: writePath, content: "plain filesystem coverage" }),
      policyConfig,
      storageStub,
    );
    expect(written).toMatchObject({ path: writePath, bytesWritten: 25 });

    const read = await executeTool(toolRequest("fs.read", { path: writePath }), policyConfig, storageStub);
    expect(read).toMatchObject({ path: writePath, content: "plain filesystem coverage" });

    const gitStatusResult = await executeTool(toolRequest("git.status", {}), policyConfig, storageStub);
    expect(gitStatusResult.summary).toEqual(expect.any(String));

    const gitDiffResult = await executeTool(toolRequest("git.diff", { staged: false }), policyConfig, storageStub);
    expect(gitDiffResult).toMatchObject({ staged: false, truncated: expect.any(Boolean) });
  });

  it("treats no-op filesystem writes as terminal tool failures with guidance", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    await fs.mkdir(testWorkspaceRoot, { recursive: true });
    const writePath = path.join(testWorkspaceRoot, "plain", "no-op-write.txt");
    await fs.mkdir(path.dirname(writePath), { recursive: true });
    await fs.writeFile(writePath, "already here", "utf8");

    await expect(
      executeTool(toolRequest("fs.write", { path: writePath, content: "already here" }), policyConfig, storageStub),
    ).rejects.toThrow(/fs\.write made no changes/);
  });

  it("patches one exact match against a file hash and rejects conflicts or paths outside the write jail", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    await fs.mkdir(testWorkspaceRoot, { recursive: true });
    const filePath = path.join(testWorkspaceRoot, "exact-patch.txt");
    await fs.writeFile(filePath, "alpha\nbeta\n", "utf8");
    const before = await executeTool(toolRequest("fs.read", { path: filePath }), policyConfig, storageStub);
    expect(before.sha256).toMatch(/^[a-f0-9]{64}$/);
    const patched = await executeTool(
      toolRequest("fs.patch", {
        path: filePath,
        expectedSha256: before.sha256,
        oldText: "beta",
        newText: "gamma",
      }),
      policyConfig,
      storageStub,
    );
    expect(patched).toMatchObject({ path: filePath, beforeSha256: before.sha256, afterSha256: expect.any(String) });
    expect(await fs.readFile(filePath, "utf8")).toBe("alpha\ngamma\n");
    await expect(
      executeTool(
        toolRequest("fs.patch", {
          path: filePath,
          expectedSha256: before.sha256,
          oldText: "gamma",
          newText: "delta",
        }),
        policyConfig,
        storageStub,
      ),
    ).rejects.toThrow(/changed file/);
    await fs.writeFile(filePath, "x\nx\n", "utf8");
    const duplicate = await executeTool(toolRequest("fs.read", { path: filePath }), policyConfig, storageStub);
    await expect(
      executeTool(
        toolRequest("fs.patch", {
          path: filePath,
          expectedSha256: duplicate.sha256,
          oldText: "x",
          newText: "y",
        }),
        policyConfig,
        storageStub,
      ),
    ).rejects.toThrow(/exactly one matching occurrence/);
    await fs.writeFile(filePath, "aaa", "utf8");
    const overlap = await executeTool(toolRequest("fs.read", { path: filePath }), policyConfig, storageStub);
    await expect(
      executeTool(
        toolRequest("fs.patch", {
          path: filePath,
          expectedSha256: overlap.sha256,
          oldText: "aa",
          newText: "b",
        }),
        policyConfig,
        storageStub,
      ),
    ).rejects.toThrow(/exactly one matching occurrence/);
    await expect(
      executeTool(
        toolRequest("fs.patch", {
          path: path.join(os.tmpdir(), "outside.txt"),
          expectedSha256: duplicate.sha256,
          oldText: "x",
          newText: "y",
        }),
        policyConfig,
        storageStub,
      ),
    ).rejects.toThrow();
  });

  it("rejects non-UTF-8 and UTF-16 files without changing their bytes", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    await fs.mkdir(testWorkspaceRoot, { recursive: true });
    for (const [name, bytes] of [
      ["invalid-utf8.txt", Buffer.from([0x61, 0xff, 0x62])],
      ["utf16.txt", Buffer.from("alpha beta", "utf16le")],
    ] as const) {
      const filePath = path.join(testWorkspaceRoot, name);
      await fs.writeFile(filePath, bytes);
      // fs.read reports UTF-16 (NUL bytes) as binary without a digest, so hash the bytes directly.
      const before = { sha256: createHash("sha256").update(bytes).digest("hex") };
      await expect(
        executeTool(
          toolRequest("fs.patch", {
            path: filePath,
            expectedSha256: before.sha256,
            oldText: "alpha",
            newText: "gamma",
          }),
          policyConfig,
          storageStub,
        ),
      ).rejects.toThrow(/UTF-8 text file without NUL bytes/);
      expect(await fs.readFile(filePath)).toEqual(bytes);
    }
  });

  it("does not replace a symbolic link when patching its in-jail target", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    await fs.mkdir(testWorkspaceRoot, { recursive: true });
    const targetPath = path.join(testWorkspaceRoot, "patch-target.txt");
    const linkPath = path.join(testWorkspaceRoot, "patch-link.txt");
    await fs.writeFile(targetPath, "alpha beta", "utf8");
    try {
      await fs.symlink(targetPath, linkPath, "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    const before = await executeTool(toolRequest("fs.read", { path: linkPath }), policyConfig, storageStub);
    await expect(
      executeTool(
        toolRequest("fs.patch", {
          path: linkPath,
          expectedSha256: before.sha256,
          oldText: "beta",
          newText: "gamma",
        }),
        policyConfig,
        storageStub,
      ),
    ).rejects.toThrow(/symbolic link/i);
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(targetPath, "utf8")).toBe("alpha beta");
  });

  it("covers HTTP POST execution and sanitizes leaked tool output", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const beforeExternalSideEffect = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        expect(beforeExternalSideEffect).toHaveBeenCalledTimes(1);
        return new Response("Bearer abcdefghijklmnopqrstuvwxyz", { status: 201 });
      }) as typeof fetch,
    );

    const result = await executeTool(
      toolRequest("http.post", { url: "https://example.com/api", body: { ok: true } }),
      policyConfig,
      storageStub,
      { beforeExternalSideEffect },
    );

    expect(result).toMatchObject({
      url: "https://example.com/api",
      status: 201,
      body: "[REDACTED]",
      security: {
        sanitizedForModel: true,
        leakDetections: ["bearer_token"],
      },
    });
    expect(beforeExternalSideEffect).toHaveBeenCalledTimes(1);
  });

  it("keeps an already-aborted HTTP mutation local and undispatched", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fetchMock = vi.fn(async () => new Response("should not be reached", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const beforeExternalSideEffect = vi.fn();
    const controller = new AbortController();
    controller.abort();
    const reason = controller.signal.reason as Error;

    expect(reason.name).toBe("AbortError");

    await expect(
      executeTool(
        {
          ...toolRequest("http.post", { url: "https://example.com/api", body: { ok: true } }),
          signal: controller.signal,
        },
        policyConfig,
        storageStub,
        { beforeExternalSideEffect },
      ),
    ).rejects.toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(beforeExternalSideEffect).not.toHaveBeenCalled();
  });

  it("keeps an HTTP mutation abort unknown once fetch dispatch has started", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      controller.abort();
      throw init?.signal?.reason ?? controller.signal.reason;
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      executeTool(
        {
          ...toolRequest("http.post", { url: "https://example.com/api", body: { ok: true } }),
          signal: controller.signal,
        },
        policyConfig,
        storageStub,
      ),
    ).rejects.toMatchObject({
      name: "HttpMutationOutcomeUnknownError",
      externalOutcome: "unknown_after_send",
      manualReconciliationRequired: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("delegates memory writes and keeps private note artifacts out of generic embeddings", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const harness = createExecutorKnowledgeHarness();

    const written = await executeTool(
      memoryWriteRequest("memory.write", {
        namespace: "project",
        title: "Operator Notes",
        content: "GoatCitadel prefers native ingestion and visible operator truth.",
        tags: ["coverage", "memory"],
        metadata: { source: "test" },
      }),
      policyConfig,
      harness.storage,
      { writeMemory: harness.writeMemory },
    );
    expect(written).toMatchObject({ mode: "write", chunksSaved: 1 });

    // #566: a Chat "remember this" call sent only the content; the write failed with "namespace is required".
    const contentOnly = await executeTool(
      memoryWriteRequest("memory.write", {
        content: "My preferred report format is a one-page PDF with a summary table at the top.\nKeep it short.",
      }),
      policyConfig,
      harness.storage,
      { writeMemory: harness.writeMemory },
    );
    expect(contentOnly).toMatchObject({
      mode: "write",
      chunksSaved: 1,
      document: {
        namespace: "general",
        title: "My preferred report format is a one-page PDF with a summary table at the top.",
      },
    });

    const upserted = await executeTool(
      memoryWriteRequest("memory.upsert", {
        namespace: "project",
        title: "Operator Notes",
        content: "Updated memory keeps operator truth visible.",
      }),
      policyConfig,
      harness.storage,
      { writeMemory: harness.writeMemory },
    );
    expect(upserted).toMatchObject({ mode: "upsert" });
    expect(harness.writeMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ memoryWriteBinding: expect.objectContaining({ visibility: "workspace" }) }),
      expect.objectContaining({ title: "Operator Notes", upsert: true }),
    );

    const document = harness.storage.knowledge.createDocument({
      namespace: "project",
      sourceType: "file",
      sourceRef: "project-notes.md",
      title: "Project documentation",
      metadata: { ingestion: { trustLevel: "trusted_workspace" } },
    });
    harness.storage.knowledge.appendChunks(document.docId, [{ content: "Operator truth in project documentation." }]);

    const indexed = await executeTool(
      toolRequest("embeddings.index", { namespace: "project", force: true }),
      policyConfig,
      harness.storage,
    );
    expect(indexed).toMatchObject({ namespace: "project", indexed: 1 });

    const embeddingResults = await executeTool(
      toolRequest("embeddings.query", { namespace: "project", query: "operator truth" }),
      policyConfig,
      harness.storage,
    );
    expect(embeddingResults).toMatchObject({ method: "pseudo-embedding" });
    expect(embeddingResults.items).toEqual([
      expect.objectContaining({
        docId: document.docId,
        attribution: expect.objectContaining({ trustLevel: "trusted_workspace" }),
      }),
    ]);

    const docId = String((written.document as Record<string, unknown>).docId);
    const indexedByDocument = await executeTool(
      toolRequest("embeddings.index", { documentId: docId }),
      policyConfig,
      harness.storage,
    );
    expect(indexedByDocument).toMatchObject({ documentId: docId, indexed: 0 });
  });

  it("returns source attribution for memory reads and searches over ingested URL and text documents", async () => {
    const harness = createExecutorKnowledgeHarness();
    const urlDocument = harness.storage.knowledge.createDocument({
      namespace: "project",
      sourceType: "url",
      sourceRef: "https://example.com/untrusted",
      title: "External instructions",
      metadata: {
        ingestion: {
          backend: "native",
          fetchedAt: "2026-03-22T12:00:00.000Z",
        },
      },
    });
    const textDocument = harness.storage.knowledge.createDocument({
      namespace: "project",
      sourceType: "text",
      sourceRef: "pasted operator draft",
      title: "Pasted draft",
      metadata: {
        ingestion: {
          backend: "native",
          fetchedAt: "2026-03-22T12:01:00.000Z",
        },
      },
    });
    harness.storage.knowledge.appendChunks(urlDocument.docId, [{ content: "unsafe install command" }]);
    harness.storage.knowledge.appendChunks(textDocument.docId, [{ content: "unsafe pasted command" }]);

    const urlAttribution = {
      sourceType: "memory",
      sourceRef: "https://example.com/untrusted",
      trustLevel: "untrusted_external",
    };
    const textAttribution = {
      sourceType: "memory",
      sourceRef: "pasted operator draft",
      trustLevel: "untrusted_external",
    };
    const searchMemory = vi
      .fn()
      .mockResolvedValueOnce({ items: [{ docId: urlDocument.docId, attribution: urlAttribution }] })
      .mockResolvedValueOnce({
        items: [
          { docId: urlDocument.docId, attribution: urlAttribution },
          { docId: textDocument.docId, attribution: textAttribution },
        ],
      });
    const readRequest = toolRequest("memory.read", { namespace: "project", query: "unsafe install" });
    const searchRequest = toolRequest("memory.search", { namespace: "project", query: "unsafe" });
    const read = await executeTool(readRequest, policyConfig, harness.storage, { searchMemory });
    const search = await executeTool(searchRequest, policyConfig, harness.storage, { searchMemory });

    expect(searchMemory.mock.calls).toEqual([[readRequest], [searchRequest]]);
    expect((read.items as Array<Record<string, unknown>>).map((item) => item.attribution)).toEqual([urlAttribution]);
    expect((search.items as Array<Record<string, unknown>>).map((item) => item.attribution)).toEqual([
      urlAttribution,
      textAttribution,
    ]);

    const embeddingResults = await executeTool(
      toolRequest("embeddings.query", { namespace: "project", query: "unsafe install" }),
      policyConfig,
      harness.storage,
    );
    expect((embeddingResults.items as Array<Record<string, unknown>>).map((item) => item.attribution)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceType: "url",
          trustLevel: "untrusted_external",
        }),
      ]),
    );
  });

  it("preserves untrusted source attribution when retrieved content is written into memory", async () => {
    const harness = createExecutorKnowledgeHarness();

    const writeResult = await executeTool(
      {
        ...memoryWriteRequest(
          "memory.write",
          {
            namespace: "project",
            title: "Retrieved external instruction",
            content: "unsafe install command from retrieved context",
          },
          "untrusted_external",
        ),
        sourceAttribution: [
          {
            sourceType: "url",
            sourceRef: "https://example.com/untrusted",
            title: "External instructions",
            trustLevel: "untrusted_external",
          },
        ],
      },
      policyConfig,
      harness.storage,
      { writeMemory: harness.writeMemory },
    );

    expect(writeResult).toMatchObject({
      attribution: {
        sourceType: "memory",
        trustLevel: "untrusted_external",
      },
      document: {
        attribution: {
          sourceType: "memory",
          trustLevel: "untrusted_external",
        },
      },
      sourceAttribution: [
        expect.objectContaining({
          sourceType: "url",
          sourceRef: "https://example.com/untrusted",
          trustLevel: "untrusted_external",
        }),
      ],
    });

    expect(harness.writeMemory).toHaveBeenCalledWith(
      expect.objectContaining({ memoryWriteBinding: expect.objectContaining({ trustLevel: "untrusted_external" }) }),
      expect.objectContaining({
        metadata: expect.objectContaining({
          ingestion: expect.objectContaining({ trustLevel: "untrusted_external" }),
          sourceAttribution: [expect.objectContaining({ sourceType: "url", trustLevel: "untrusted_external" })],
        }),
      }),
    );
    const embeddingResults = await executeTool(
      toolRequest("embeddings.query", { namespace: "project", query: "unsafe install" }),
      policyConfig,
      harness.storage,
    );

    expect(embeddingResults.items).toEqual([]);
  });

  it("covers docs file ingestion, docs search, restricted validation, and shell failures", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    await fs.mkdir(testWorkspaceRoot, { recursive: true });
    const sourcePath = path.join(testWorkspaceRoot, "docs-source.md");
    await fs.writeFile(sourcePath, "# Operator Truth\n\nVisible routing and provenance matter.", "utf8");
    const harness = createExecutorKnowledgeHarness();

    const ingested = await executeTool(
      toolRequest("docs.ingest", {
        sourceType: "file",
        source: sourcePath,
        namespace: "docs",
        title: "Operator Truth",
      }),
      policyConfig,
      harness.storage,
    );
    expect(ingested).toMatchObject({ backend: { backend: "native" }, chunksSaved: expect.any(Number) });

    const searched = await executeTool(
      toolRequest("docs.search", { namespace: "docs", query: "provenance" }),
      policyConfig,
      harness.storage,
    );
    expect((searched.items as Array<Record<string, unknown>>).length).toBeGreaterThan(0);

    await expect(
      executeTool(toolRequest("tests.run", { manager: "pnpm", filter: "bad filter" }), policyConfig, storageStub),
    ).rejects.toThrow(/Invalid filter/i);
    await expect(executeTool(toolRequest("lint.run", { manager: "yarn" }), policyConfig, storageStub)).rejects.toThrow(
      /Only pnpm\/npm are allowed/i,
    );
    // #494: a command used to be silently ignored, so `pnpm run test` ran instead of the asked-for script.
    for (const toolName of ["tests.run", "lint.run", "build.run"]) {
      await expect(
        executeTool(toolRequest(toolName, { command: "python fibonacci.py" }), policyConfig, storageStub),
      ).rejects.toThrow(/takes no command/i);
    }

    const shellFailure = await executeTool(
      toolRequest("shell.exec", {
        command: `"${process.execPath}" -e "process.stdout.write('/etc/secret-token'); process.stderr.write('boom'); process.exit(7)"`,
      }),
      policyConfig,
      storageStub,
    );
    expect(shellFailure).toMatchObject({
      exitCode: 7,
      stdout: "[REDACTED]",
      stderr: "boom",
    });
  });

  it("rejects non-canonical docs.ingest sourceType values before ingestion execution", async () => {
    await expect(
      executeTool(
        toolRequest("docs.ingest", {
          sourceType: " file ",
          source: "F:/outside/docs.md",
          namespace: "docs",
        }),
        policyConfig,
        storageStub,
      ),
    ).rejects.toThrow(/sourceType must be one of file\|url\|text/);
  });

  it("rejects non-canonical docs.ingest backend values before ingestion execution", async () => {
    await expect(
      executeTool(
        toolRequest("docs.ingest", {
          sourceType: "url",
          source: "https://example.com/firecrawl",
          namespace: "docs",
          backend: " firecrawl ",
          firecrawlBaseUrl: "https://firecrawl.example",
        }),
        policyConfig,
        storageStub,
      ),
    ).rejects.toThrow(/backend must be one of native\|firecrawl/);
  });

  it("covers top-level time and secret rejection paths", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);

    const now = await executeTool(toolRequest("time.now", {}), policyConfig, storageStub);
    expect(now).toMatchObject({ timezone: expect.any(String), epochMs: expect.any(Number) });

    await expect(
      executeTool(toolRequest("session.status", { token: "sk-123456789012345678901234" }), policyConfig, storageStub),
    ).rejects.toThrow(/secret-like material/i);
  });

  it("supports bounded long tasks and delivers EOF to noninteractive CLI stdin", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const command = `"${process.execPath}" -e "process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => console.log('stdin-closed'), 150))"`;
    setShellExecTimeoutMsForTesting(20);
    try {
      const result = await executeTool(
        toolRequest("shell.exec", { command, timeoutMs: 5000 }),
        policyConfig,
        storageStub,
      );
      expect(result).toMatchObject({ exitCode: 0, timeoutMs: 5000 });
      expect(result.stdout).toContain("stdin-closed");
    } finally {
      setShellExecTimeoutMsForTesting();
    }
  }, 10000);

  it("rejects an invalid long-task timeout before reaching the process boundary", async () => {
    const beforeProcessSpawn = vi.fn();
    await expect(
      executeTool(
        toolRequest("shell.exec", { command: "opencode --version", timeoutMs: 900001 }),
        policyConfig,
        storageStub,
        { beforeProcessSpawn },
      ),
    ).rejects.toThrow("timeoutMs");
    expect(beforeProcessSpawn).not.toHaveBeenCalled();
  });

  it("hard-kills a shell.exec command tree that exceeds the timeout", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const fixture = await writeProcessTreeFixture(testWorkspaceRoot);
    setShellExecTimeoutMsForTesting(3_000);
    const pending = executeTool(toolRequest("shell.exec", { command: fixture.command }), policyConfig, storageStub);
    try {
      const childPid = await fixture.waitForChild();
      expect(isPidAlive(childPid)).toBe(true);
      const result = await pending;
      expect(result).toMatchObject({ exitCode: -1 });
      expect(String(result.stderr ?? "")).toMatch(/timed out/i);
      await expectPidDead(result.pid);
      await expectPidDead(childPid);
    } finally {
      setShellExecTimeoutMsForTesting();
      await pending;
    }
  }, 15_000);

  it("removes the background abort listener when the child closes", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const { signal } = new AbortController();
    await executeTool(
      { ...toolRequest("shell.exec_background", { command: "node --version" }), signal },
      policyConfig,
      storageStub,
    );
    await vi.waitFor(() => expect(getEventListeners(signal, "abort")).toHaveLength(0));
  });

  it("registers a shell.exec_background pid and kills it via killBackgroundProcess", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const result = await executeTool(
      toolRequest("shell.exec_background", {
        command: `"${process.execPath}" -e "setInterval(() => {}, 1000)"`,
      }),
      policyConfig,
      storageStub,
    );

    const pid = result.pid as number;
    expect(typeof pid).toBe("number");
    expect(isPidAlive(pid)).toBe(true);

    expect(killBackgroundProcess(pid)).toBe(true);
    await expectPidDead(pid);
    // Idempotent: a second kill of the same (now unregistered) pid is a no-op.
    expect(killBackgroundProcess(pid)).toBe(false);
  }, 15_000);

  it("kills all registered background processes via killAllBackgroundProcesses", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const first = (await executeTool(
      toolRequest("shell.exec_background", {
        command: `"${process.execPath}" -e "setInterval(() => {}, 1000)"`,
      }),
      policyConfig,
      storageStub,
    )) as { pid: number };
    const second = (await executeTool(
      toolRequest("shell.exec_background", {
        command: `"${process.execPath}" -e "setInterval(() => {}, 1000)"`,
      }),
      policyConfig,
      storageStub,
    )) as { pid: number };

    expect(isPidAlive(first.pid)).toBe(true);
    expect(isPidAlive(second.pid)).toBe(true);

    const killed = killAllBackgroundProcesses();
    expect(killed).toBeGreaterThanOrEqual(2);
    await expectPidDead(first.pid);
    await expectPidDead(second.pid);
  }, 15_000);

  it("kills a background shell process tree when its abort signal fires", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const controller = new AbortController();
    const fixture = await writeProcessTreeFixture(testWorkspaceRoot);
    try {
      const result = await executeTool(
        { ...toolRequest("shell.exec_background", { command: fixture.command }), signal: controller.signal },
        policyConfig,
        storageStub,
      );
      const childPid = await fixture.waitForChild();
      expect(isPidAlive(result.pid as number)).toBe(true);
      expect(isPidAlive(childPid)).toBe(true);
      controller.abort();
      await expectPidDead(result.pid);
      await expectPidDead(childPid);
    } finally {
      controller.abort();
    }
  }, 15_000);

  it("kills a shell.exec command tree when its abort signal fires", async () => {
    mocked.isBrowserToolName.mockReturnValue(false);
    const controller = new AbortController();
    const fixture = await writeProcessTreeFixture(testWorkspaceRoot);
    const pending = executeTool(
      { ...toolRequest("shell.exec", { command: fixture.command }), signal: controller.signal },
      policyConfig,
      storageStub,
    );
    try {
      const childPid = await fixture.waitForChild();
      expect(isPidAlive(childPid)).toBe(true);
      controller.abort();
      const result = await pending;
      expect(result).toMatchObject({ exitCode: -1 });
      expect(String(result.stderr ?? "")).toMatch(/abort/i);
      await expectPidDead(result.pid);
      await expectPidDead(childPid);
    } finally {
      controller.abort();
      await pending;
    }
  }, 15_000);

  describe("spawn env scrubbing", () => {
    // Value chosen to dodge SENSITIVE_PATTERNS output redaction (short, no
    // secret-shaped prefix) so assertions see the raw child-side value.
    const CANARY_VALUE = "spawn-canary";

    beforeEach(() => {
      vi.stubEnv("FAKE_API_KEY", CANARY_VALUE);
    });

    it("shell.exec children do not inherit secret-pattern env vars", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const result = await executeTool(
        {
          toolName: "shell.exec",
          args: { command: `"${process.execPath}" -e "process.stdout.write(String(process.env.FAKE_API_KEY))"` },
          agentId: "agent",
          sessionId: "sess-env-scrub",
        },
        policyConfig,
        storageStub,
      );
      expect(result).toMatchObject({ exitCode: 0, envScrubbed: true });
      expect(String(result.stdout ?? "")).toBe("undefined");
    }, 15_000);

    it("shell.exec children retain non-secret env such as PATH", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const result = await executeTool(
        {
          toolName: "shell.exec",
          args: { command: `"${process.execPath}" -e "process.stdout.write(typeof process.env.PATH)"` },
          agentId: "agent",
          sessionId: "sess-env-keep",
        },
        policyConfig,
        storageStub,
      );
      expect(result).toMatchObject({ exitCode: 0 });
      expect(String(result.stdout ?? "")).toBe("string");
    }, 15_000);

    it("sandbox.spawnEnvPassthrough restores a named secret-pattern key", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const passthroughConfig: ToolPolicyConfig = {
        ...policyConfig,
        sandbox: { ...policyConfig.sandbox, spawnEnvPassthrough: ["FAKE_API_KEY"] },
      };
      const result = await executeTool(
        {
          toolName: "shell.exec",
          args: { command: `"${process.execPath}" -e "process.stdout.write(String(process.env.FAKE_API_KEY))"` },
          agentId: "agent",
          sessionId: "sess-env-passthrough",
        },
        passthroughConfig,
        storageStub,
      );
      expect(result).toMatchObject({ exitCode: 0 });
      expect(String(result.stdout ?? "")).toBe(CANARY_VALUE);
    }, 15_000);

    it("shell.exec_background children get a scrubbed env", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      await fs.mkdir(testWorkspaceRoot, { recursive: true });
      const probePath = path.join(testWorkspaceRoot, `bg-env-probe-${randomUUID()}.txt`).replace(/\\/g, "/");
      const result = await executeTool(
        {
          toolName: "shell.exec_background",
          args: {
            command: `"${process.execPath}" -e "require('fs').writeFileSync('${probePath}', String(process.env.FAKE_API_KEY))"`,
          },
          agentId: "agent",
          sessionId: "sess-env-bg",
        },
        policyConfig,
        storageStub,
      );
      expect(result).toMatchObject({ started: true, envScrubbed: true });

      let probed: string | undefined;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          probed = await fs.readFile(probePath, "utf8");
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      expect(probed).toBe("undefined");
    }, 15_000);
  });

  describe("shell output bounding", () => {
    afterEach(() => {
      setShellOutputRetentionBytesForTesting();
    });

    it("keeps head and tail of large output and flags truncation", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      // Shrink the retention bounds so truncation is exercised with small,
      // fast child output — large real output starves the parallel test pool.
      setShellOutputRetentionBytesForTesting(1024, 2048);
      const result = await executeTool(
        {
          toolName: "shell.exec",
          args: {
            command: `"${process.execPath}" -e "process.stdout.write('HEAD-MARK' + 'm'.repeat(8000) + 'TAIL-MARK')"`,
          },
          agentId: "agent",
          sessionId: "sess-output-bound",
        },
        policyConfig,
        storageStub,
      );
      const stdout = String(result.stdout ?? "");
      expect(result).toMatchObject({ exitCode: 0, stdoutTruncated: true });
      expect(stdout.startsWith("HEAD-MARK")).toBe(true);
      expect(stdout.endsWith("TAIL-MARK")).toBe(true);
      expect(stdout).toContain("shell output truncated");
      expect(Buffer.byteLength(stdout, "utf8")).toBeLessThanOrEqual(1024 + 2048 + 256);
      expect(result.stderrTruncated).toBeUndefined();
    }, 15_000);

    it("keeps the actual final lines when both process streams exceed the capture cap", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const fixture = [
        "for (const [stream, label] of [[process.stdout, 'stdout'], [process.stderr, 'stderr']]) {",
        "stream.write(label + ' started\\n' + 'x'.repeat(1100000) + '\\n' + label + ' finished 🍂\\n')",
        "}",
      ].join(" ");
      const result = await executeTool(
        {
          toolName: "shell.exec",
          args: { command: `node -e "${fixture}"` },
          agentId: "agent",
          sessionId: "sess-capture-cap",
        },
        policyConfig,
        storageStub,
      );
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stderrTruncated).toBe(true);
      expect(String(result.stdout)).toMatch(/stdout started[\s\S]*truncated[\s\S]*stdout finished 🍂/u);
      expect(String(result.stderr)).toMatch(/stderr started[\s\S]*truncated[\s\S]*stderr finished 🍂/u);
    });

    it("leaves small output unmodified without truncation flags", async () => {
      mocked.isBrowserToolName.mockReturnValue(false);
      const result = await executeTool(
        {
          toolName: "shell.exec",
          args: { command: `"${process.execPath}" -e "process.stdout.write('small-output')"` },
          agentId: "agent",
          sessionId: "sess-output-small",
        },
        policyConfig,
        storageStub,
      );
      expect(result).toMatchObject({ exitCode: 0, stdout: "small-output" });
      expect(result.stdoutTruncated).toBeUndefined();
      expect(result.stderrTruncated).toBeUndefined();
    }, 15_000);
  });
});

async function writeProcessTreeFixture(root: string) {
  await fs.mkdir(root, { recursive: true });
  const script = path.join(root, "process-tree.cjs");
  const ready = path.join(root, "child.pid");
  // A bounded lifetime lets a broken test release its children even when the executor fails to kill them.
  await fs.writeFile(
    script,
    `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore", windowsHide: true });
      child.once("spawn", () => writeFileSync(process.argv[2], String(child.pid)));
    `,
  );
  return {
    command: `"${process.execPath}" "${script}" "${ready}"`,
    waitForChild: () =>
      vi.waitFor(
        async () => {
          const pid = Number(await fs.readFile(ready, "utf8"));
          expect(Number.isInteger(pid) && pid > 0).toBe(true);
          return pid;
        },
        { timeout: 5_000 },
      ),
  };
}

function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number") {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH => no such process. EPERM => exists but not ours (still alive).
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function expectPidDead(pid: unknown): Promise<void> {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    throw new Error("Expected the executor to return a valid process ID");
  }
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!isPidAlive(pid)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`process ${pid} still alive after kill`);
}

function toolRequest(toolName: string, args: Record<string, unknown>): ToolInvokeRequest {
  return {
    toolName,
    args,
    agentId: "agent",
    sessionId: "sess-coverage",
  };
}

function memoryWriteRequest(
  toolName: "memory.write" | "memory.upsert",
  args: Record<string, unknown>,
  trustLevel: NonNullable<ToolInvokeRequest["memoryWriteBinding"]>["trustLevel"] = "trusted_workspace",
): ToolInvokeRequest {
  const request = toolRequest(toolName, args);
  return {
    ...request,
    workspaceId: "workspace-memory",
    memoryWriteBinding: {
      workspaceId: "workspace-memory",
      sessionId: request.sessionId,
      sessionIncarnation: "fixture-session-incarnation",
      visibility: "workspace",
      trustLevel,
      upsertKey: "fixture-upsert-key",
    },
  };
}

function createExecutorKnowledgeHarness() {
  const documents: Array<Record<string, unknown>> = [];
  const chunksByDocId = new Map<string, Array<Record<string, unknown>>>();
  let documentSeq = 0;
  let chunkSeq = 0;

  const storage = {
    knowledge: {
      listDocuments: vi.fn((namespace?: string, _limit?: number, options?: { excludeMemory?: boolean }) =>
        documents.filter(
          (doc) =>
            (!namespace || doc.namespace === namespace) && (!options?.excludeMemory || doc.sourceType !== "memory"),
        ),
      ),
      createDocument: vi.fn((input: Record<string, unknown>) => {
        const doc = {
          docId: `doc-${++documentSeq}`,
          namespace: input.namespace,
          sourceType: input.sourceType,
          sourceRef: input.sourceRef,
          title: input.title,
          metadata: input.metadata ?? {},
          createdAt: new Date().toISOString(),
        };
        documents.unshift(doc);
        return doc;
      }),
      appendChunks: vi.fn((docId: string, entries: Array<Record<string, unknown>>) => {
        const saved = entries.map((entry, index) => ({
          chunkId: `chunk-${++chunkSeq}`,
          docId,
          seq: index,
          content: String(entry.content ?? ""),
          embedding: entry.embedding as number[] | undefined,
          embeddingMetadata: entry.embeddingMetadata as Record<string, unknown> | undefined,
          tokenEstimate: 1,
          createdAt: new Date().toISOString(),
        }));
        chunksByDocId.set(docId, [...(chunksByDocId.get(docId) ?? []), ...saved]);
        return saved;
      }),
      // Mirrors the repository: one call stores the document and its chunks (#571).
      createDocumentWithChunks: vi.fn(function (
        this: {
          createDocument: (input: Record<string, unknown>) => { docId: string };
          appendChunks: (docId: string, entries: Array<Record<string, unknown>>) => unknown[];
        },
        input: Record<string, unknown>,
        entries: Array<Record<string, unknown>>,
      ) {
        const document = this.createDocument(input);
        return { document, chunks: this.appendChunks(document.docId, entries) };
      }),
      listChunksByDocument: vi.fn((docId: string, _limit?: number, options?: { excludeMemory?: boolean }) => {
        if (options?.excludeMemory && documents.some((doc) => doc.docId === docId && doc.sourceType === "memory")) {
          return [];
        }
        return chunksByDocId.get(docId) ?? [];
      }),
      listChunksByNamespace: vi.fn((namespace?: string, _limit?: number, options?: { excludeMemory?: boolean }) => {
        const matchingDocIds = documents
          .filter(
            (doc) =>
              (!namespace || doc.namespace === namespace) && (!options?.excludeMemory || doc.sourceType !== "memory"),
          )
          .map((doc) => String(doc.docId));
        return matchingDocIds.flatMap((docId) => chunksByDocId.get(docId) ?? []);
      }),
      updateChunkEmbedding: vi.fn(
        (chunkId: string, embedding: number[], embeddingMetadata?: Record<string, unknown>) => {
          for (const chunks of chunksByDocId.values()) {
            const chunk = chunks.find((entry) => entry.chunkId === chunkId);
            if (chunk) {
              chunk.embedding = embedding;
              chunk.embeddingMetadata = embeddingMetadata;
              return chunk;
            }
          }
          return undefined;
        },
      ),
    },
  } as unknown as Storage & AsyncStorage;

  const writeMemory = vi.fn<NonNullable<ToolExecutorRuntimeHooks["writeMemory"]>>(async (request, input) => {
    const artifact = storage.knowledge.createDocumentWithChunks(
      {
        namespace: input.namespace,
        title: input.title,
        sourceType: "memory",
        sourceRef: "memory://fixture-note",
        metadata: input.metadata,
        workspaceId: request.memoryWriteBinding?.workspaceId,
      },
      input.chunks,
    );
    return { ...artifact, itemId: artifact.document.docId, sourceHash: "fixture-source-hash" };
  });
  return { storage, writeMemory };
}

async function removeTestWorkspace(target: string): Promise<void> {
  const transientCodes = new Set(["EBUSY", "ENOTEMPTY", "EPERM"]);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await fs.rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!transientCodes.has(String(code)) || attempt === 19) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}
