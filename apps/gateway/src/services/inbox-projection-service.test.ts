import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createSqliteAsyncStorage } from "@goatcitadel/storage";
import { InboxProjectionService, type InboxProjectionDependencies } from "./inbox-projection-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

function dependencies(): InboxProjectionDependencies {
  return {
    storage: {
      approvals: { listPage: vi.fn(async () => ({ items: [] })) },
      changePlans: { list: vi.fn(async () => []) },
      documentPatchProposals: { list: vi.fn(async () => []) },
      capabilityProposals: { list: vi.fn(async () => []) },
      chatTurnTraces: { listActive: vi.fn(async () => []) },
      chatSessionMeta: { listBySessionIds: vi.fn(async () => new Map()) },
      taskDeliverables: { listRecentByWorkspace: vi.fn(async () => []) },
      durableChildWatchers: { listRecentCompletedDelegations: vi.fn(async () => []) },
      durableRuns: { getRunsByIds: vi.fn(async () => new Map()) },
      chatDelegationRuns: { listByIds: vi.fn(async () => new Map()) },
      chatDelegationSteps: { listByIds: vi.fn(async () => new Map()) },
    },
    memory: { listTraceMemoryCandidates: vi.fn(async () => []) },
    memoryProposalsEnabled: vi.fn(async () => true),
    improvement: { listCuratorReviewItems: vi.fn(async () => ({ generatedAt: "now", items: [] })) },
    durable: {
      listRunHistory: vi.fn(async () => ({ items: [] })),
      listDeadLetters: vi.fn(async () => []),
      getRunsByIds: vi.fn(async () => new Map()),
    },
    runtimeHealth: {
      getDatabaseHealthSnapshot: vi.fn(async () => ({ configured: true, reachable: true, issues: [] })),
      getDaemonStatus: vi.fn(async () => ({ running: true, diagnostics: [] })),
      inspectLatestBackupTrust: vi.fn(async () => ({
        observedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        verified: true,
        contractVerified: true,
      })),
    },
  } as unknown as InboxProjectionDependencies;
}

describe("Gateway inbox projection", () => {
  it("asks the backup owner for trust on every read and never lists backups", async () => {
    const deps = dependencies(),
      service = new InboxProjectionService(deps);
    const createdAt = new Date().toISOString();
    vi.mocked(deps.runtimeHealth.inspectLatestBackupTrust).mockResolvedValue(undefined);
    expect(
      (await service.getProjection("workspace-a")).coverage.find((e) => e.source === "backup_trust")?.backupTrust
        ?.state,
    ).toBe("none");
    vi.mocked(deps.runtimeHealth.inspectLatestBackupTrust).mockResolvedValue({
      backupId: "A",
      createdAt,
      observedAt: createdAt,
      verified: true,
      contractVerified: true,
      issueCodes: [],
    });
    const a = await service.getProjection("workspace-a");
    expect(a.coverage.find((e) => e.source === "backup_trust")?.backupTrust).toMatchObject({
      state: "verified",
      backupId: "A",
      createdAt,
    });
    await service.getProjection("workspace-a");
    expect(deps.runtimeHealth.inspectLatestBackupTrust).toHaveBeenCalledTimes(3);
    vi.mocked(deps.runtimeHealth.inspectLatestBackupTrust).mockResolvedValue({
      backupId: "B",
      createdAt,
      observedAt: createdAt,
      verified: true,
      contractVerified: false,
      issueCodes: [],
    });
    expect(
      (await service.getProjection("workspace-a")).coverage.find((e) => e.source === "backup_trust")?.backupTrust,
    ).toMatchObject({ state: "failed", backupId: "B" });
    expect(deps.runtimeHealth.inspectLatestBackupTrust).toHaveBeenCalledTimes(4);
    // A rejected inspection surfaces as an unavailable source.
    vi.mocked(deps.runtimeHealth.inspectLatestBackupTrust).mockRejectedValue(new Error("private path"));
    expect((await service.getProjection("workspace-a")).coverage.find((e) => e.source === "backup_trust")?.state).toBe(
      "unavailable",
    );
  });
  it("treats a brand-new installation with no published backup as not set up, not as attention", async () => {
    const deps = dependencies();
    vi.mocked(deps.runtimeHealth.inspectLatestBackupTrust).mockResolvedValue(undefined);
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.coverage.find((entry) => entry.source === "backup_trust")).toMatchObject({
      state: "not_enabled",
      detail: "No backup has been published yet, so there is no backup proof to verify.",
    });
    expect(projection.items.filter((item) => item.kind === "backup_trust")).toEqual([]);
  });

  it("separates a stale verified backup from a failed verification", async () => {
    const deps = dependencies();
    vi.mocked(deps.runtimeHealth.inspectLatestBackupTrust).mockResolvedValue({
      observedAt: new Date().toISOString(),
      createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      verified: true,
      contractVerified: true,
    } as never);
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.find((item) => item.kind === "backup_trust")).toMatchObject({
      id: "backup_trust:stale",
      title: "Backup proof is stale",
    });
  });

  it("treats disabled memory proposals as an explicit source setting", async () => {
    const deps = dependencies();
    vi.mocked(deps.memoryProposalsEnabled).mockResolvedValue(false);
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.coverage.find((entry) => entry.source === "memory_proposals")).toMatchObject({
      state: "not_enabled",
      detail: "Memory proposals are turned off in Settings.",
    });
    expect(deps.memory.listTraceMemoryCandidates).not.toHaveBeenCalled();
    expect(projection.counts.proposals).toEqual({ known: 0, complete: true });
    expect(projection.items).toEqual([]);
  });

  it("derives installation attention from owner health while omitting private diagnostics", async () => {
    const deps = dependencies();
    vi.mocked(deps.runtimeHealth.getDatabaseHealthSnapshot).mockResolvedValue({
      reachable: false,
      issues: ["private database path"],
    } as never);
    vi.mocked(deps.runtimeHealth.getDaemonStatus).mockResolvedValue({
      running: true,
      diagnostics: [{ severity: "critical", detail: "private command" }],
    } as never);
    vi.mocked(deps.runtimeHealth.inspectLatestBackupTrust).mockResolvedValue({
      observedAt: new Date().toISOString(),
      verified: false,
      contractVerified: false,
      issueCodes: ["private-backup-path"],
    } as never);

    const service = new InboxProjectionService(deps);
    const first = await service.getProjection("workspace-a");
    expect(
      first.items
        .filter((item) => item.group === "needs_attention")
        .map((item) => item.id)
        .sort(),
    ).toEqual(["backup_trust:failed", "runtime_health:daemon", "runtime_health:database"].sort());
    expect(first.coverage.find((entry) => entry.source === "backup_trust")?.state).toBe("current");
    expect(first.items.every((item) => item.source.workspaceId === "workspace-a")).toBe(true);
    expect(JSON.stringify(first)).not.toMatch(/private database path|private command|private-backup-path/);

    vi.mocked(deps.runtimeHealth.inspectLatestBackupTrust).mockResolvedValue({
      observedAt: new Date().toISOString(),
      verified: false,
      contractVerified: false,
      issueCodes: ["private-backup-path"],
      cached: true,
    } as never);
    const second = await service.getProjection("workspace-b");
    expect(deps.runtimeHealth.inspectLatestBackupTrust).toHaveBeenCalledTimes(2);
    expect(second.coverage.find((entry) => entry.source === "backup_trust")?.state).toBe("limited");
    expect(second.items.every((item) => item.source.workspaceId === "workspace-b")).toBe(true);
  });

  it("keeps independent health sources visible when backup verification fails", async () => {
    const deps = dependencies();
    vi.mocked(deps.runtimeHealth.inspectLatestBackupTrust).mockRejectedValue(new Error("private backup path"));
    const onSourceError = vi.fn();
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a", onSourceError);
    expect(projection.items.map((item) => item.id)).not.toContain("spend_coverage:seven_days");
    expect(projection.coverage.find((entry) => entry.source === "backup_trust")?.state).toBe("unavailable");
    expect(projection.counts.needs_attention.complete).toBe(false);
    expect(JSON.stringify(projection)).not.toContain("private backup path");
    expect(onSourceError).toHaveBeenCalledWith("backup_trust", expect.any(Error));
  });

  it("titles approvals with a humanised kind or tool name instead of the raw identifier", async () => {
    const deps = dependencies();
    const base = {
      status: "pending",
      riskLevel: "caution",
      payload: {},
      preview: {},
      linkage: { workspaceId: "workspace-a" },
      createdAt: "2026-09-28T12:00:00.000Z",
    };
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        { ...base, approvalId: "memory", kind: "memory.write" },
        { ...base, approvalId: "demo", kind: "demo.first_run" },
        { ...base, approvalId: "tool", kind: "tool.invoke", linkage: { ...base.linkage, toolName: "web_fetch-page" } },
        { ...base, approvalId: "code", kind: "code_mode.run" },
      ],
    } as never);
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(Object.fromEntries(projection.items.map((item) => [item.id, item.title]))).toEqual({
      "approval:memory": "Review memory write",
      "approval:demo": "Review demo first run",
      "approval:tool": "Review web fetch page",
      "approval:code": "Review code mode run",
    });
  });

  it("names a tool approval's tool and target so the Inbox can say what will happen (#562)", async () => {
    // Usability re-run: a documents.create approval read "Review documents create" with a generic summary.
    const deps = dependencies();
    const base = {
      status: "pending",
      riskLevel: "caution",
      payload: {},
      linkage: { workspaceId: "workspace-a" },
      createdAt: "2026-09-28T12:00:00.000Z",
    };
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        {
          ...base,
          approvalId: "doc",
          kind: "documents.create",
          linkage: { ...base.linkage, toolName: "documents.create" },
          preview: { toolName: "documents.create", path: "notes/launch-plan.md" },
        },
        {
          ...base,
          approvalId: "fetch",
          kind: "custom.fetch",
          linkage: { ...base.linkage, toolName: "custom.fetch" },
          preview: {
            toolName: "custom.fetch",
            target: "https://agent:pw-do-not-project@example.invalid/bot123:do-not-project/send?token=do-not-project",
            command: "do-not-project",
          },
        },
        { ...base, approvalId: "memory", kind: "memory.write", preview: {} },
      ],
    } as never);
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    const item = (id: string) => projection.items.find((entry) => entry.id === `approval:${id}`);
    expect(item("doc")?.source.toolName).toBe("documents.create");
    expect(item("doc")?.summary).toBe("Path: notes/launch-plan.md");
    expect(item("fetch")?.source.toolName).toBe("custom.fetch");
    // Review on #565: URL userinfo, path and query can carry credentials, so the Inbox names only the host.
    expect(item("fetch")?.summary).toBe("Target: https://example.invalid");
    expect(item("memory")?.source).not.toHaveProperty("toolName");
    expect(JSON.stringify(projection)).not.toContain("do-not-project");
  });

  it("names a shell command and Code Mode code in the summary, redacted and on one line (U-IN-001, U-IN-016)", async () => {
    const deps = dependencies();
    const token = ["sk", "test".repeat(6)].join("-");
    const base = {
      status: "pending",
      riskLevel: "danger",
      payload: {},
      linkage: { workspaceId: "workspace-a" },
      createdAt: "2026-09-28T12:00:00.000Z",
    };
    const shell = (approvalId: string, command: string, tool = "shell.exec") => ({
      ...base,
      approvalId,
      kind: tool,
      preview: { toolName: tool, command },
    });
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        shell("plain", "pnpm test --filter api"),
        { ...base, approvalId: "notool", kind: "shell.exec", preview: { command: "pnpm test" } },
        shell("secret", `curl -H "Authorization: Bearer ${token}" https://example.invalid`),
        shell("lines", "echo one\necho two\necho three", "shell.exec_background"),
        shell("oneextra", "echo one\r\n\r\necho two"),
        shell("long", `echo ${"x".repeat(400)}`),
        shell("bidi", "echo \u202Egnp.exe\u202C\u0007 ok\u2028 done"),
        shell("home", "cat C:\\Users\\someone\\notes.txt"),
        {
          ...base,
          approvalId: "code",
          kind: "code_mode.run",
          riskLevel: "caution",
          preview: { codePreview: 'const text = await docs.extract_text({ path: "saturday-plan.pdf" });' },
        },
        {
          ...base,
          approvalId: "codesecret",
          kind: "code_mode.run",
          preview: {
            codePreview: `fetch("https://example.invalid", { headers: { Authorization: "Bearer ${token}" } })`,
          },
        },
        {
          ...base,
          approvalId: "other",
          kind: "custom.exec",
          preview: { toolName: "custom.exec", command: "do-not-project-command" },
        },
      ],
    } as never);
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    const summary = (id: string) => projection.items.find((entry) => entry.id === `approval:${id}`)?.summary;
    expect(summary("plain")).toBe("Command: pnpm (open it to see the full command)");
    expect(summary("notool")).toBe("Command: pnpm (open it to see the full command)");
    expect(summary("secret")).toBe("Command: curl (open it to see the full command)");
    expect(summary("codesecret")).toBe("Code to run (open it to see the code)");
    expect(JSON.stringify(projection)).not.toContain(token);
    expect(summary("lines")).toBe("Command: echo, 3 lines (open it to see the full command)");
    expect(summary("oneextra")).toBe("Command: echo, 2 lines (open it to see the full command)");
    expect(summary("long")).toBe("Command: echo (open it to see the full command)");
    expect(summary("bidi")).toBe("Command: echo, 2 lines (open it to see the full command)");
    expect(summary("home")).toBe("Command: cat (open it to see the full command)");
    expect(summary("code")).toBe("Code to run (open it to see the code)");
    expect(summary("other")).not.toContain("do-not-project-command");
    // The Cockpit keeps a summary that names a command or code out of a toast, by this flag.
    const named = (id: string) => projection.items.find((entry) => entry.id === `approval:${id}`)?.summaryNamesCommand;
    expect(named("notool")).toBe(true);
    expect(named("code")).toBe(true);
    expect(named("other")).toBeUndefined();
  });

  it("counts only decisions still open and keeps expired ones listed (U-IN-011)", async () => {
    const deps = dependencies();
    const base = {
      status: "pending",
      riskLevel: "caution",
      payload: {},
      preview: {},
      kind: "memory.write",
      linkage: { workspaceId: "workspace-a" },
      createdAt: "2026-09-28T12:00:00.000Z",
    };
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        { ...base, approvalId: "expired", expiresAt: "2000-01-01T00:00:00.000Z" },
        { ...base, approvalId: "open", expiresAt: "2999-01-01T00:00:00.000Z" },
      ],
    } as never);
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.map((item) => item.id)).toEqual(
      expect.arrayContaining(["approval:expired", "approval:open"]),
    );
    expect(projection.counts.needs_decision.known).toBe(1);
  });

  it("keeps canonical ownership, risk, and workspace scope while omitting approval payloads", async () => {
    const deps = dependencies();
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        {
          approvalId: "approval-a",
          kind: "tool.invoke",
          status: "pending",
          riskLevel: "nuclear",
          payload: { secret: "do-not-project" },
          preview: { command: "do-not-project" },
          linkage: { workspaceId: "workspace-a", sessionId: "session-a", toolName: "shell" },
          createdAt: "2026-09-28T12:00:00.000Z",
        },
      ],
    } as never);
    vi.mocked(deps.storage.chatTurnTraces.listActive).mockResolvedValue([
      {
        turnId: "turn-a",
        sessionId: "session-a",
        startedAt: "2026-09-28T12:01:00.000Z",
        pendingUserInput: { promptId: "prompt-a", title: "Choose a file", question: "Which file?" },
      },
      {
        turnId: "turn-b",
        sessionId: "session-b",
        startedAt: "2026-09-28T12:02:00.000Z",
        pendingUserInput: { promptId: "prompt-b", title: "Private", question: "Foreign workspace" },
      },
    ] as never);
    vi.mocked(deps.storage.chatSessionMeta.listBySessionIds).mockResolvedValue(
      new Map([
        ["session-a", { workspaceId: "workspace-a" }],
        ["session-b", { workspaceId: "workspace-b" }],
      ]) as never,
    );
    vi.mocked(deps.durable.listRunHistory).mockResolvedValue({
      items: [
        {
          runId: "run-a",
          lastError: "ENOENT: scandir '/home/alice/workspace'",
          status: "failed",
          payload: { workspaceId: "workspace-a" },
          metadata: {},
          createdAt: "2026-09-28T12:00:00.000Z",
          updatedAt: "2026-09-28T12:00:00.000Z",
        },
        {
          runId: "run-b",
          status: "failed",
          payload: { workspaceId: "workspace-b" },
          metadata: {},
          createdAt: "2026-09-28T12:00:00.000Z",
          updatedAt: "2026-09-28T12:00:00.000Z",
        },
        {
          runId: "run-mismatch",
          status: "failed",
          payload: { workspaceId: "workspace-a" },
          metadata: { workspaceId: "workspace-b" },
          createdAt: "2026-09-28T12:00:00.000Z",
          updatedAt: "2026-09-28T12:00:00.000Z",
        },
      ],
    } as never);

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.authority).toBe("derived_projection");
    expect(projection.items.map((item) => item.id)).toEqual([
      "user_input:prompt-a",
      "approval:approval-a",
      "failed_run:run-a",
    ]);
    expect(projection.items[0]?.source).toMatchObject({
      workspaceId: "workspace-a",
      sessionId: "session-a",
      turnId: "turn-a",
      promptId: "prompt-a",
    });
    expect(projection.items[1]).toMatchObject({
      riskLevel: "nuclear",
      source: { approvalId: "approval-a", sessionId: "session-a" },
    });
    expect(projection.items[2]?.summary).toBe("ENOENT: scandir '~/workspace'");
    expect(JSON.stringify(projection)).not.toContain("do-not-project");
    expect(JSON.stringify(projection)).not.toContain("Foreign workspace");
    expect(deps.storage.chatSessionMeta.listBySessionIds).toHaveBeenCalledWith(["session-a", "session-b"]);
    expect(projection.counts.needs_decision).toEqual({ known: 2, complete: true });
    expect(projection.counts.needs_attention).toEqual({ known: 1, complete: false });
    expect(projection.coverage.find((entry) => entry.source === "durable_runs")?.state).toBe("partial");
    expect(deps.storage.approvals.listPage).toHaveBeenCalledWith({
      status: "pending",
      limit: 200,
      workspaceId: "workspace-a",
      includeInstallWide: true,
    });
  });

  it("asks the approvals owner for this workspace's approvals and install-wide ones", async () => {
    const deps = dependencies();
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        {
          approvalId: "approval-linked",
          kind: "tool.invoke",
          status: "pending",
          riskLevel: "caution",
          payload: {},
          preview: {},
          linkage: { workspaceId: "workspace-a", toolName: "fs.write" },
          createdAt: "2026-10-29T12:00:00.000Z",
        },
        {
          approvalId: "approval-skill",
          kind: "skill.lifecycle",
          status: "pending",
          riskLevel: "danger",
          payload: {},
          preview: {
            title: "Approve skill state change",
            action: "skill_state_set",
            skillId: "planner",
            state: "enabled",
            currentState: "disabled",
          },
          createdAt: "2026-10-29T12:01:00.000Z",
        },
      ],
    } as never);

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");

    expect(deps.storage.approvals.listPage).toHaveBeenCalledWith({
      status: "pending",
      limit: 200,
      workspaceId: "workspace-a",
      includeInstallWide: true,
    });
    const item = (approvalId: string) => projection.items.find((entry) => entry.id === `approval:${approvalId}`);
    expect(item("approval-skill")).toMatchObject({
      title: "Turn on skill planner",
      summary: "Applies to every workspace.",
      source: { workspaceId: "workspace-a", approvalId: "approval-skill", installWide: true },
    });
    expect(item("approval-skill")?.source).toEqual({
      workspaceId: "workspace-a",
      approvalId: "approval-skill",
      installWide: true,
    });
    expect(item("approval-linked")?.source).not.toHaveProperty("installWide");
    expect(item("approval-linked")?.title).toBe("Review fs write");
  });

  it("words a changed skill's approval with its name, and falls back to its id or its own title", async () => {
    const deps = dependencies();
    const reactivation = (approvalId: string, preview: Record<string, unknown>) => ({
      approvalId,
      kind: "skill.lifecycle",
      status: "pending",
      riskLevel: "danger",
      payload: {},
      // The preview the skill state owner writes for a changed skill's files (`skill-state-service.ts`).
      preview: { title: "Approve this skill's changed files", action: "skill_integrity_reactivate", ...preview },
      createdAt: "2026-12-03T12:00:00.000Z",
    });
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        reactivation("named", { skillId: "workspace:notes", skillName: "Meeting notes" }),
        reactivation("unnamed", { skillId: "workspace:notes" }),
        reactivation("bare", {}),
      ],
    } as never);

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");

    const read = (approvalId: string) => {
      const item = projection.items.find((entry) => entry.id === `approval:${approvalId}`);
      return { title: item?.title, summary: item?.summary };
    };
    expect(read("named")).toEqual({
      title: "Approve this skill's changed files",
      summary: "Approve the changed files of Meeting notes so the AI can use it again.",
    });
    expect(read("unnamed")).toEqual({
      title: "Approve this skill's changed files",
      summary: "Approve the changed files of workspace:notes so the AI can use it again.",
    });
    expect(read("bare")).toEqual({
      title: "Approve this skill's changed files",
      summary: "Applies to every workspace.",
    });
  });

  it("words a skill approval from its preview and keeps other kinds' titles and summaries", async () => {
    const deps = dependencies();
    const skill = (approvalId: string, preview: Record<string, unknown>, kind = "skill.lifecycle") => ({
      approvalId,
      kind,
      status: "pending",
      riskLevel: "danger",
      payload: {},
      preview,
      createdAt: "2026-10-29T12:00:00.000Z",
    });
    const change = { title: "Approve skill state change", action: "skill_state_set", skillId: "planner" };
    // The preview the skill state owner writes for a bulk change (`skill-state-service.ts`).
    const bulk = { title: "Approve bulk skill state change", action: "skill_state_bulk_set" };
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        skill("on", { ...change, state: "enabled" }),
        skill("pause", { ...change, state: "sleep" }),
        skill("off", { ...change, state: "disabled" }),
        skill("unknown-state", { ...change, state: "archived" }),
        skill("no-skill-id", { ...change, skillId: "", state: "enabled" }),
        skill("bulk-on", { ...bulk, state: "enabled", skillCount: 3 }),
        skill("bulk-pause-one", { ...bulk, state: "sleep", skillCount: 1 }),
        skill("bulk-off", { ...bulk, state: "disabled", skillCount: 2 }),
        skill("bulk", { ...bulk, state: "disabled" }),
        skill("bulk-zero", { ...bulk, state: "enabled", skillCount: 0 }),
        skill("bulk-fraction", { ...bulk, state: "enabled", skillCount: 1.5 }),
        skill("bulk-unknown-state", { ...bulk, state: "archived", skillCount: 2 }),
        skill("untitled", { action: "skill_state_bulk_set" }),
        skill("other-kind", { ...change, state: "enabled" }, "demo.first_run"),
      ],
    } as never);

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");

    const read = (approvalId: string) => {
      const item = projection.items.find((entry) => entry.id === `approval:${approvalId}`);
      return { title: item?.title, summary: item?.summary };
    };
    const everyWorkspace = "Applies to every workspace.";
    expect(read("on")).toEqual({ title: "Turn on skill planner", summary: everyWorkspace });
    expect(read("pause")).toEqual({ title: "Pause skill planner", summary: everyWorkspace });
    expect(read("off")).toEqual({ title: "Turn off skill planner", summary: everyWorkspace });
    expect(read("unknown-state")).toEqual({ title: "Approve skill state change", summary: everyWorkspace });
    expect(read("no-skill-id")).toEqual({ title: "Approve skill state change", summary: everyWorkspace });
    expect(read("bulk-on")).toEqual({ title: "Turn on 3 skills", summary: everyWorkspace });
    expect(read("bulk-pause-one")).toEqual({ title: "Pause 1 skill", summary: everyWorkspace });
    expect(read("bulk-off")).toEqual({ title: "Turn off 2 skills", summary: everyWorkspace });
    // Without a positive whole count or a known state, a bulk change keeps the preview's own title.
    for (const approvalId of ["bulk", "bulk-zero", "bulk-fraction", "bulk-unknown-state"]) {
      expect(read(approvalId)).toEqual({ title: "Approve bulk skill state change", summary: everyWorkspace });
    }
    expect(read("untitled")).toEqual({ title: "Review skill lifecycle", summary: everyWorkspace });
    expect(read("other-kind")).toEqual({
      title: "Review demo first run",
      summary:
        "Review the requested action and its policy reason. Target details are available in the approval record.",
    });
  });

  it("puts failed runs that can't be retried under Updates, where they can be marked read", async () => {
    const storage = storages.open({ transcriptsDir: ".", auditDir: "." });
    try {
      const deps = dependencies();
      vi.mocked(deps.durable.listRunHistory).mockImplementation(async (query) =>
        storage.durableRuns.listRunHistory(query),
      );
      storage.durableRuns.createRun({
        runId: "retryable",
        workflowKey: "chat.turn.execute",
        status: "failed",
        payload: { workspaceId: "workspace-a" },
        now: "2026-09-28T12:00:00.000Z",
      });
      storage.durableRuns.createRun({
        runId: "admitted-chat",
        workflowKey: "chat.turn.execute",
        status: "failed",
        payload: { workspaceId: "workspace-a", version: "chat.turn.execute.v2" },
        now: new Date(Date.now() - 60_000).toISOString(),
      });
      // Past the 14 days a read receipt is kept, an unretryable failure leaves Updates instead of coming back unread.
      storage.durableRuns.createRun({
        runId: "old-admitted-chat",
        workflowKey: "chat.turn.execute",
        status: "failed",
        payload: { workspaceId: "workspace-a", version: "chat.turn.execute.v2" },
        now: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString(),
      });

      const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
      const byId = new Map(projection.items.map((item) => [item.id, item]));
      expect(byId.get("failed_run:retryable")).toMatchObject({ group: "needs_attention", title: "Recover failed run" });
      expect(byId.get("failed_run:admitted-chat")).toMatchObject({ group: "updates", title: "Run failed" });
      expect(byId.has("failed_run:old-admitted-chat")).toBe(false);
    } finally {
      storage.close();
    }
  });

  it("finds workspace failures even when more than a full global sample belongs to another workspace", async () => {
    const storage = storages.open({ transcriptsDir: ".", auditDir: "." });
    try {
      const deps = dependencies();
      vi.mocked(deps.durable.listRunHistory).mockImplementation(async (query) =>
        storage.durableRuns.listRunHistory(query),
      );
      storage.durableRuns.createRun({
        runId: "older-failure",
        workflowKey: "chat.turn.execute",
        status: "failed",
        payload: { workspaceId: "workspace-a" },
        now: "2026-09-28T12:00:00.000Z",
      });
      storage.durableRuns.createRun({
        runId: "completed-local",
        workflowKey: "chat.turn.execute",
        status: "completed",
        payload: { workspaceId: "workspace-a" },
        now: "2026-09-28T12:01:00.000Z",
      });
      for (let index = 0; index < 205; index += 1) {
        storage.durableRuns.createRun({
          runId: `foreign-${index}`,
          workflowKey: "chat.turn.execute",
          status: "failed",
          payload: { workspaceId: "workspace-b" },
          now: "2026-09-30T12:00:00.000Z",
        });
      }

      const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
      expect(deps.durable.listRunHistory).toHaveBeenCalledWith({ workspaceId: "workspace-a", limit: 200 });
      expect(projection.items.map((item) => item.id)).toEqual(["failed_run:older-failure"]);
      expect(projection.coverage.find((entry) => entry.source === "durable_runs")?.state).toBe("current");
      expect(JSON.stringify(projection)).not.toContain("foreign-");
      expect(JSON.stringify(projection)).not.toContain("completed-local");
    } finally {
      storage.close();
    }
  });

  it("marks run coverage partial when the scoped page has a cursor even if it has no failures", async () => {
    const deps = dependencies();
    vi.mocked(deps.durable.listRunHistory).mockResolvedValue({
      items: [
        {
          runId: "completed-run",
          status: "completed",
          payload: { workspaceId: "workspace-a" },
          createdAt: "2026-09-30T12:00:00.000Z",
          updatedAt: "2026-09-30T12:00:00.000Z",
        },
      ],
      nextCursor: "more-workspace-runs",
    } as never);
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.coverage.find((entry) => entry.source === "durable_runs")).toMatchObject({
      state: "partial",
      detail: "Only the most recent workspace runs were checked. Older failures may be omitted.",
    });
    expect(projection.counts.needs_attention).toEqual({ known: 0, complete: false });
    expect(projection.items).toEqual([]);
  });

  it("marks approval coverage partial when the scoped owner has another page", async () => {
    const deps = dependencies();
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        {
          approvalId: "approval-a",
          kind: "tool.invoke",
          status: "pending",
          riskLevel: "danger",
          linkage: { workspaceId: "workspace-a" },
          createdAt: "2026-09-28T12:00:00.000Z",
        },
      ],
      nextCursor: "more-scoped-approvals",
    } as never);
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.map((item) => item.id)).toContain("approval:approval-a");
    expect(projection.coverage.find((entry) => entry.source === "approvals")?.state).toBe("partial");
    expect(projection.counts.needs_decision.complete).toBe(false);
  });

  it("marks a failed owner unavailable while retaining independently verified items", async () => {
    const deps = dependencies();
    vi.mocked(deps.memory.listTraceMemoryCandidates).mockRejectedValue(new Error("database/private-path"));
    vi.mocked(deps.storage.documentPatchProposals.list).mockResolvedValue([
      {
        proposalId: "document-a",
        workspaceId: "workspace-a",
        targetKind: "personal_note",
        sessionId: "session-a",
        state: "pending",
        createdAt: "2026-09-28T12:00:00.000Z",
        updatedAt: "2026-09-28T12:01:00.000Z",
      },
    ] as never);
    const onSourceError = vi.fn();
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a", onSourceError);
    expect(projection.items.map((item) => item.id)).toContain("document_proposal:document-a");
    expect(projection.coverage.find((entry) => entry.source === "memory_proposals")?.state).toBe("unavailable");
    expect(projection.counts.proposals).toEqual({ known: 1, complete: false });
    expect(JSON.stringify(projection)).not.toContain("database/private-path");
    expect(onSourceError).toHaveBeenCalledWith("memory_proposals", expect.any(Error));
  });

  it("projects only scoped waiting change plans with canonical origin and risk", async () => {
    const deps = dependencies();
    const waiting = {
      planId: "plan-a",
      status: "awaiting_confirmation",
      revision: 2,
      title: "Change model",
      summary: "Use a reviewed model",
      origin: { workspaceId: "workspace-a", sessionId: "session-a", turnId: "turn-a" },
      sessionId: "wrong-compatibility-session",
      risk: "caution",
      createdAt: "2026-09-28T12:00:00.000Z",
      updatedAt: "2026-09-28T12:01:00.000Z",
    };
    vi.mocked(deps.storage.changePlans.list).mockImplementation(async ({ status }) =>
      status === "awaiting_confirmation"
        ? ([
            waiting,
            { ...waiting, planId: "plan-foreign", origin: { workspaceId: "workspace-b" }, title: "Foreign plan" },
            { ...waiting, planId: "plan-resolved", status: "completed", title: "Resolved plan" },
          ] as never)
        : [],
    );

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.map((item) => item.id)).toEqual(["change_plan:plan-a"]);
    expect(projection.items[0]).toMatchObject({
      group: "needs_decision",
      riskLevel: "caution",
      source: {
        workspaceId: "workspace-a",
        planId: "plan-a",
        planRevision: 2,
        planStatus: "awaiting_confirmation",
        sessionId: "session-a",
        turnId: "turn-a",
      },
      href: "/chat?sessionId=session-a",
    });
    expect(projection.coverage.find((entry) => entry.source === "change_plans")?.state).toBe("partial");
    expect(JSON.stringify(projection)).not.toContain("Foreign plan");
    expect(JSON.stringify(projection)).not.toContain("Resolved plan");
    expect(JSON.stringify(projection)).not.toContain("wrong-compatibility-session");
  });

  it("drops manual-step and failed plans past their expiry but keeps live ones and failed rollbacks", async () => {
    const deps = dependencies();
    const base = {
      revision: 1,
      title: "Turn on Chat timers",
      summary: "Makes timers available in conversations.",
      origin: { workspaceId: "workspace-a" },
      risk: "caution",
      createdAt: "2026-11-17T05:59:26.200Z",
      updatedAt: "2026-11-17T06:00:00.000Z",
    };
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    vi.mocked(deps.storage.changePlans.list).mockImplementation(async ({ status }) => {
      if (status === "failed")
        return [
          { ...base, planId: "failed-expired", status, expiresAt: past },
          { ...base, planId: "failed-live", status, expiresAt: future },
        ] as never;
      if (status === "manual_required")
        return [
          { ...base, planId: "manual-expired", status, expiresAt: past },
          { ...base, planId: "manual-no-expiry", status },
        ] as never;
      if (status === "rollback_failed")
        return [{ ...base, planId: "rollback-expired", status, expiresAt: past }] as never;
      return [];
    });

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.map((item) => item.id).sort()).toEqual([
      "change_plan:failed-live",
      "change_plan:manual-no-expiry",
      "change_plan:rollback-expired",
    ]);
    expect(projection.coverage.find((entry) => entry.source === "change_plans")?.state).not.toBe("partial");
  });

  it("shows a change plan waiting on its approval as the one approval decision, named by the plan (#496)", async () => {
    const deps = dependencies();
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        {
          approvalId: "approval-plan",
          kind: "change_plan_effect",
          riskLevel: "caution",
          status: "pending",
          payload: { planId: "plan-a" },
          preview: { title: "Turn on Faster tool steps", summary: "Keeps one process.", risk: "caution" },
          linkage: { workspaceId: "workspace-a", actionType: "change_plan_effect" },
          createdAt: "2026-09-28T12:00:00.000Z",
        },
      ],
    } as never);
    vi.mocked(deps.storage.changePlans.list).mockImplementation(async ({ status }) =>
      status === "awaiting_approval"
        ? ([
            {
              planId: "plan-a",
              status: "awaiting_approval",
              revision: 3,
              title: "Turn on Faster tool steps",
              summary: "Keeps one process.",
              origin: { workspaceId: "workspace-a" },
              requiredAction: { kind: "approval", approvalId: "approval-plan" },
              risk: "caution",
              createdAt: "2026-09-28T12:00:00.000Z",
              updatedAt: "2026-09-28T12:00:01.000Z",
            },
          ] as never)
        : [],
    );

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.map((item) => item.id)).toEqual(["approval:approval-plan"]);
    expect(projection.items[0]).toMatchObject({
      title: "Turn on Faster tool steps",
      summary: "Keeps one process.",
      source: { approvalId: "approval-plan", planId: "plan-a" },
    });
  });

  it("names another try at shortening a conversation in the words of its approval", async () => {
    const deps = dependencies();
    vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
      items: [
        {
          approvalId: "approval-shortening",
          kind: "chat_compaction_breaker_recovery",
          riskLevel: "danger",
          status: "pending",
          payload: { actionKind: "force" },
          preview: {
            title: "Try shortening this conversation again?",
            summary: "Your next message shortens the older ones.",
          },
          linkage: { workspaceId: "workspace-a", sessionId: "chat-a", actionType: "chat_compaction_breaker_force" },
          createdAt: "2026-12-25T12:00:00.000Z",
        },
      ],
    } as never);

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items[0]).toMatchObject({
      title: "Try shortening this conversation again?",
      summary: "Your next message shortens the older ones.",
      source: { approvalId: "approval-shortening", sessionId: "chat-a" },
    });
  });

  it("projects only pending document proposals in the selected workspace without their diff", async () => {
    const deps = dependencies();
    const pending = {
      proposalId: "document-a",
      workspaceId: "workspace-a",
      targetKind: "personal_note",
      state: "pending",
      proposedContent: "private proposed text",
      derivedDiff: "private replacement diff",
      createdAt: "2026-09-28T12:00:00.000Z",
      updatedAt: "2026-09-28T12:01:00.000Z",
    };
    vi.mocked(deps.storage.documentPatchProposals.list).mockResolvedValue([
      pending,
      { ...pending, proposalId: "document-foreign", workspaceId: "workspace-b" },
      { ...pending, proposalId: "document-resolved", state: "applied" },
    ] as never);

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.map((item) => item.id)).toEqual(["document_proposal:document-a"]);
    expect(projection.items[0]).toMatchObject({
      source: { workspaceId: "workspace-a", proposalId: "document-a" },
      href: "/library/notes",
    });
    expect(projection.coverage.find((entry) => entry.source === "document_proposals")?.state).toBe("partial");
    expect(JSON.stringify(projection)).not.toContain("private proposed text");
    expect(JSON.stringify(projection)).not.toContain("private replacement diff");
    expect(JSON.stringify(projection)).not.toContain("document-foreign");
    expect(JSON.stringify(projection)).not.toContain("document-resolved");
  });

  it("sends a capability proposal to the Library, which lists proposals, not to the Skills tab", async () => {
    const deps = dependencies();
    const proposal = {
      proposalId: "capability-a",
      proposalKind: "skill",
      status: "proposed",
      title: "Review skill proposal",
      summary: "A proposed skill",
      payload: { workspaceId: "workspace-a" },
      createdAt: "2026-09-28T12:00:00.000Z",
      updatedAt: "2026-09-28T12:01:00.000Z",
    };
    vi.mocked(deps.storage.capabilityProposals.list).mockResolvedValue([
      proposal,
      { ...proposal, proposalId: "capability-foreign", payload: { workspaceId: "workspace-b" } },
    ] as never);

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.map((item) => item.id)).toEqual(["capability_proposal:capability-a"]);
    expect(projection.items[0]).toMatchObject({
      source: { workspaceId: "workspace-a", proposalId: "capability-a" },
      href: "/library?type=proposal",
    });
  });

  it("carries the exact memory candidate ID and excludes mis-scoped owner records", async () => {
    const deps = dependencies();
    vi.mocked(deps.memory.listTraceMemoryCandidates).mockResolvedValue([
      {
        candidateId: "candidate-a",
        workspaceId: "workspace-a",
        status: "proposed",
        proposedInsight: "Keep this fact",
        sourceText: "do-not-project",
        sourceSessionId: "unverified-session",
        createdAt: "2026-09-28T12:00:00.000Z",
        updatedAt: "2026-09-28T12:01:00.000Z",
      },
      {
        candidateId: "candidate-b",
        workspaceId: "workspace-b",
        status: "proposed",
        proposedInsight: "Foreign fact",
        createdAt: "2026-09-28T12:00:00.000Z",
      },
      {
        candidateId: "candidate-c",
        workspaceId: "workspace-a",
        status: "promoted",
        proposedInsight: "Resolved fact",
        createdAt: "2026-09-28T12:00:00.000Z",
      },
    ] as never);

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.map((entry) => entry.id)).toEqual(["memory_proposal:candidate-a"]);
    expect(projection.items[0]?.source).toEqual({ workspaceId: "workspace-a", proposalId: "candidate-a" });
    expect(projection.coverage.find((entry) => entry.source === "memory_proposals")?.state).toBe("partial");
    expect(JSON.stringify(projection)).not.toContain("Foreign fact");
    expect(JSON.stringify(projection)).not.toContain("Resolved fact");
    expect(JSON.stringify(projection)).not.toContain("do-not-project");
  });

  it("reads only unresolved dead letters, so recovered ones never crowd an older stopped run out", async () => {
    const deps = dependencies();
    await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(deps.durable.listDeadLetters).toHaveBeenCalledWith(expect.any(Number), { unresolvedOnly: true });
  });

  it("reports dead letters as partial instead of failing the source when their runs cannot be read", async () => {
    const deps = dependencies();
    vi.mocked(deps.durable.listDeadLetters).mockResolvedValue([
      {
        deadLetterId: "dead-a",
        runId: "run-a",
        reason: "Needs recovery",
        payload: {},
        createdAt: "2026-09-28T12:00:00.000Z",
      },
    ] as never);
    vi.mocked(deps.durable.getRunsByIds).mockRejectedValue(new Error("Feature durableKernelV1Enabled is disabled"));

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.filter((item) => item.kind === "dead_letter")).toEqual([]);
    expect(projection.coverage.find((entry) => entry.source === "dead_letters")).toMatchObject({
      state: "partial",
      detail: expect.stringMatching(/could not be matched to a workspace/),
    });
  });

  it("projects only unresolved dead letters with a readable workspace run and an exact owner ID", async () => {
    const deps = dependencies();
    vi.mocked(deps.durable.listDeadLetters).mockResolvedValue([
      {
        deadLetterId: "dead-a",
        runId: "run-a",
        reason: "Needs recovery",
        payload: { secret: "do-not-project" },
        createdAt: "2026-09-28T12:00:00.000Z",
      },
      {
        deadLetterId: "dead-b",
        runId: "run-b",
        reason: "Foreign workspace",
        payload: {},
        createdAt: "2026-09-28T12:01:00.000Z",
      },
      {
        deadLetterId: "dead-c",
        runId: "run-resolved",
        reason: "Resolved",
        payload: {},
        createdAt: "2026-09-28T12:02:00.000Z",
        resolvedAt: "2026-09-28T12:03:00.000Z",
      },
      {
        deadLetterId: "dead-d",
        runId: "run-a",
        reason: "Another record for the same run",
        payload: {},
        createdAt: "2026-09-28T11:59:00.000Z",
      },
    ] as never);
    vi.mocked(deps.durable.getRunsByIds).mockResolvedValue(
      new Map([
        ["run-a", { runId: "run-a", payload: { workspaceId: "workspace-a" }, metadata: {} }],
        ["run-b", { runId: "run-b", payload: { workspaceId: "workspace-b" }, metadata: {} }],
      ]) as never,
    );

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(deps.durable.getRunsByIds).toHaveBeenCalledExactlyOnceWith(["run-a", "run-b"]);
    expect(projection.items.map((item) => item.id)).toEqual(["dead_letter:dead-a", "dead_letter:dead-d"]);
    expect(projection.items[0]).toMatchObject({
      kind: "dead_letter",
      source: { workspaceId: "workspace-a", runId: "run-a", deadLetterId: "dead-a" },
    });
    expect(JSON.stringify(projection)).not.toContain("do-not-project");
    expect(JSON.stringify(projection)).not.toContain("Foreign workspace");
  });

  it("says a stopped run with no workspace recorded can't be listed, and still omits it", async () => {
    const deps = dependencies();
    vi.mocked(deps.durable.listDeadLetters).mockResolvedValue([
      {
        deadLetterId: "dead-x",
        runId: "run-x",
        reason: "Needs recovery",
        payload: {},
        createdAt: "2026-09-28T12:00:00.000Z",
      },
    ] as never);
    vi.mocked(deps.durable.getRunsByIds).mockResolvedValue(
      new Map([["run-x", { runId: "run-x", payload: {}, metadata: {} }]]) as never,
    );

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");

    expect(projection.items).toEqual([]);
    expect(projection.coverage.find((entry) => entry.source === "dead_letters")).toMatchObject({
      state: "partial",
      detail: "A stopped run has no workspace recorded, so no Inbox can list it. Its record is kept.",
    });
  });

  it("shows recent scoped task deliverables without exposing paths or treating updates as complete", async () => {
    const deps = dependencies();
    const recent = new Date(Date.now() - 60_000).toISOString();
    const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    vi.mocked(deps.storage.taskDeliverables.listRecentByWorkspace).mockResolvedValue([
      {
        deliverableId: "delivery-a",
        taskId: "task-a",
        workspaceId: "workspace-a",
        taskTitle: "Write report",
        deliverableType: "file",
        title: "Report",
        path: "do-not-project",
        description: "do-not-project",
        createdAt: recent,
      },
      {
        deliverableId: "delivery-old",
        taskId: "task-a",
        workspaceId: "workspace-a",
        taskTitle: "Write report",
        deliverableType: "file",
        title: "Old report",
        createdAt: old,
      },
      {
        deliverableId: "delivery-wrong",
        taskId: "task-b",
        workspaceId: "workspace-b",
        taskTitle: "Foreign task",
        deliverableType: "file",
        title: "Wrong task",
        createdAt: recent,
      },
    ] as never);

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(deps.storage.taskDeliverables.listRecentByWorkspace).toHaveBeenCalledWith(
      "workspace-a",
      expect.any(String),
      51,
    );
    expect(projection.items.map((item) => item.id)).toEqual(["task_deliverable:delivery-a"]);
    expect(projection.items[0]).toMatchObject({
      kind: "task_deliverable",
      summary: "A file was added to ‘Write report’. Open the task in Work to see it.",
      group: "updates",
      source: { workspaceId: "workspace-a", taskId: "task-a", deliverableId: "delivery-a" },
      // Cockpit owns the task board natively; the projection no longer hands updates to Classic Kanban.
      href: "/work/kanban?taskId=task-a",
    });
    expect(projection.coverage.find((entry) => entry.source === "background_updates")?.state).toBe("partial");
    expect(projection.counts.updates).toEqual({ known: 1, complete: false });
    expect(JSON.stringify(projection)).not.toContain("do-not-project");
    expect(JSON.stringify(projection)).not.toContain("Foreign task");
    expect(JSON.stringify(projection)).not.toContain("Old report");
  });

  it("shows only completed Chat delegations with matching run, watcher, and session scope", async () => {
    const deps = dependencies();
    const recent = new Date(Date.now() - 60_000).toISOString();
    const watcher = (id: string, parentRunId: string, childRunId: string, childSessionId: string) => ({
      watcherId: id,
      parentRunId,
      childRunId,
      source: "chat_delegation",
      metadata: {
        delegationRunId: `delegation-${id}`,
        stepId: `step-${id}`,
        childSessionId,
        childTurnId: `turn-${id}`,
      },
    });
    vi.mocked(deps.storage.durableChildWatchers.listRecentCompletedDelegations).mockResolvedValue([
      { watcher: watcher("good", "parent-good", "child-good", "session-good"), finishedAt: recent },
      { watcher: watcher("foreign", "parent-foreign", "child-foreign", "session-foreign"), finishedAt: recent },
      { watcher: watcher("conflict", "parent-good", "child-conflict", "wrong-session"), finishedAt: recent },
      { watcher: watcher("wrong-scope", "parent-good", "child-wrong-scope", "session-foreign"), finishedAt: recent },
      {
        watcher: watcher("run-mismatch", "parent-good", "child-run-mismatch", "session-run-mismatch"),
        finishedAt: recent,
      },
      { watcher: watcher("orphan", "parent-good", "child-orphan", "session-orphan"), finishedAt: recent },
      { watcher: watcher("wrong-step", "parent-good", "child-wrong-step", "session-wrong-step"), finishedAt: recent },
    ] as never);
    const runs: Record<string, unknown> = {
      "parent-good": {
        runId: "parent-good",
        workflowKey: "chat.turn.execute",
        payload: { workspaceId: "workspace-a", sessionId: "parent-session" },
        metadata: {},
      },
      "child-good": {
        runId: "child-good",
        workflowKey: "chat.turn.execute",
        status: "completed",
        payload: {
          workspaceId: "workspace-a",
          sessionId: "session-good",
          turnId: "turn-good",
          secret: "do-not-project",
        },
        metadata: {},
        finishedAt: recent,
      },
      "parent-foreign": {
        runId: "parent-foreign",
        workflowKey: "chat.turn.execute",
        payload: { workspaceId: "workspace-b", sessionId: "foreign-parent-session" },
        metadata: {},
      },
      "child-foreign": {
        runId: "child-foreign",
        workflowKey: "chat.turn.execute",
        status: "completed",
        payload: { workspaceId: "workspace-b", sessionId: "session-foreign", turnId: "turn-foreign" },
        metadata: {},
        finishedAt: recent,
      },
      "child-conflict": {
        runId: "child-conflict",
        workflowKey: "chat.turn.execute",
        status: "completed",
        payload: { workspaceId: "workspace-a", sessionId: "session-conflict", turnId: "turn-conflict" },
        metadata: {},
        finishedAt: recent,
      },
      "child-wrong-scope": {
        runId: "child-wrong-scope",
        workflowKey: "chat.turn.execute",
        status: "completed",
        payload: { workspaceId: "workspace-a", sessionId: "session-foreign", turnId: "turn-wrong-scope" },
        metadata: {},
        finishedAt: recent,
      },
      "child-run-mismatch": {
        runId: "child-run-mismatch",
        workflowKey: "chat.turn.execute",
        status: "completed",
        payload: { workspaceId: "workspace-a", sessionId: "session-run-mismatch", turnId: "turn-run-mismatch" },
        metadata: { workspaceId: "workspace-b" },
        finishedAt: recent,
      },
      "child-orphan": {
        runId: "child-orphan",
        workflowKey: "chat.turn.execute",
        status: "completed",
        payload: { workspaceId: "workspace-a", sessionId: "session-orphan", turnId: "turn-orphan" },
        metadata: {},
        finishedAt: recent,
      },
      "child-wrong-step": {
        runId: "child-wrong-step",
        workflowKey: "chat.turn.execute",
        status: "completed",
        payload: { workspaceId: "workspace-a", sessionId: "session-wrong-step", turnId: "turn-wrong-step" },
        metadata: {},
        finishedAt: recent,
      },
    };
    vi.mocked(deps.storage.durableRuns.getRunsByIds).mockResolvedValue(new Map(Object.entries(runs)) as never);
    vi.mocked(deps.storage.chatSessionMeta.listBySessionIds).mockImplementation(
      async (sessionIds, workspaceId) =>
        new Map(
          sessionIds
            .filter((sessionId) => {
              const owner =
                sessionId.startsWith("foreign") || sessionId === "session-foreign" ? "workspace-b" : "workspace-a";
              return owner === workspaceId;
            })
            .map((sessionId) => [sessionId, { workspaceId }]),
        ) as never,
    );
    vi.mocked(deps.storage.chatDelegationRuns.listByIds).mockResolvedValue(
      new Map(
        ["delegation-good", "delegation-wrong-step"].map((runId) => [
          runId,
          { runId, parentRunId: "parent-good", sessionId: "parent-session" },
        ]),
      ) as never,
    );
    vi.mocked(deps.storage.chatDelegationSteps.listByIds).mockResolvedValue(
      new Map([
        [
          "step-good",
          {
            stepId: "step-good",
            runId: "delegation-good",
            durableRunId: "child-good",
            childSessionId: "session-good",
            childTurnId: "turn-good",
          },
        ],
        [
          "step-wrong-step",
          {
            stepId: "step-wrong-step",
            runId: "delegation-wrong-step",
            durableRunId: "different-child",
            childSessionId: "session-wrong-step",
            childTurnId: "turn-wrong-step",
          },
        ],
      ]) as never,
    );

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(deps.storage.durableChildWatchers.listRecentCompletedDelegations).toHaveBeenCalledWith(
      "workspace-a",
      expect.any(String),
      51,
    );
    expect(deps.storage.durableRuns.getRunsByIds).toHaveBeenCalledOnce();
    expect(deps.storage.chatSessionMeta.listBySessionIds).toHaveBeenCalledWith(expect.any(Array), "workspace-a");
    expect(deps.storage.chatDelegationRuns.listByIds).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining(["delegation-good", "delegation-orphan", "delegation-wrong-step"]),
    );
    expect(deps.storage.chatDelegationSteps.listByIds).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining(["step-good", "step-orphan", "step-wrong-step"]),
    );
    expect(projection.items.map((item) => item.id)).toEqual(["completed_background_run:good"]);
    expect(projection.items[0]).toMatchObject({
      kind: "completed_background_run",
      group: "updates",
      createdAt: recent,
      source: { workspaceId: "workspace-a", runId: "child-good" },
      href: "/ops/runtime?runId=child-good",
    });
    expect(projection.coverage.find((entry) => entry.source === "completed_background_runs")?.state).toBe("partial");
    expect(projection.counts.updates).toEqual({ known: 1, complete: false });
    expect(JSON.stringify(projection)).not.toContain("do-not-project");
    expect(JSON.stringify(projection)).not.toContain("session-foreign");
    expect(JSON.stringify(projection)).not.toContain("child-conflict");
    expect(JSON.stringify(projection)).not.toContain("child-orphan");
    expect(JSON.stringify(projection)).not.toContain("child-wrong-step");
  });

  it("requires persisted delegation lineage even when a watcher claims the Chat delegation source", async () => {
    const storage = storages.open({ transcriptsDir: ".", auditDir: "." });
    try {
      const recent = new Date(Date.now() - 60_000).toISOString();
      for (const sessionId of ["parent-session", "child-session", "orphan-session"]) {
        storage.chatSessionMeta.ensure(sessionId, recent, "workspace-a");
      }
      storage.durableRuns.createRun({
        runId: "parent-run",
        workflowKey: "chat.turn.execute",
        payload: { workspaceId: "workspace-a", sessionId: "parent-session", turnId: "parent-turn" },
        now: recent,
      });
      for (const [runId, sessionId, turnId] of [
        ["child-run", "child-session", "child-turn"],
        ["orphan-run", "orphan-session", "orphan-turn"],
      ]) {
        storage.durableRuns.createRun({
          runId,
          workflowKey: "chat.turn.execute",
          status: "completed",
          payload: { workspaceId: "workspace-a", sessionId, turnId },
          finishedAt: recent,
          now: recent,
        });
      }
      storage.chatDelegationRuns.create({
        runId: "delegation-run",
        parentRunId: "parent-run",
        sessionId: "parent-session",
        taskId: "task-a",
        objective: "Complete a task",
        roles: ["Coder"],
        mode: "sequential",
        status: "completed",
        startedAt: recent,
        finishedAt: recent,
      });
      storage.chatDelegationSteps.create({
        stepId: "step-a",
        runId: "delegation-run",
        role: "Coder",
        index: 0,
        status: "completed",
        durableRunId: "child-run",
        childSessionId: "child-session",
        childTurnId: "child-turn",
        startedAt: recent,
        finishedAt: recent,
      });
      storage.durableChildWatchers.create({
        watcherId: "watcher-a",
        parentRunId: "parent-run",
        childRunId: "child-run",
        source: "chat_delegation",
        metadata: {
          delegationRunId: "delegation-run",
          stepId: "step-a",
          childSessionId: "child-session",
          childTurnId: "child-turn",
        },
      });
      storage.durableChildWatchers.create({
        watcherId: "watcher-orphan",
        parentRunId: "parent-run",
        childRunId: "orphan-run",
        source: "chat_delegation",
        metadata: {
          delegationRunId: "missing-run",
          stepId: "missing-step",
          childSessionId: "orphan-session",
          childTurnId: "orphan-turn",
        },
      });
      const deps = { ...dependencies(), storage: createSqliteAsyncStorage(storage) };

      const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
      expect(projection.items.map((item) => item.id)).toEqual(["completed_background_run:watcher-a"]);
      expect(projection.coverage.find((entry) => entry.source === "completed_background_runs")?.state).toBe("partial");
    } finally {
      storage.close();
    }
  });

  it("lists one install-wide skill approval in every workspace's Inbox and keeps linked ones scoped", async () => {
    const storage = storages.open({ transcriptsDir: ".", auditDir: "." });
    try {
      const linked = (workspaceId: string) =>
        storage.approvals.create({
          kind: "tool.invoke",
          riskLevel: "caution",
          payload: { workspaceId },
          preview: { toolName: "documents.create", path: `notes/${workspaceId}.md` },
          linkage: { workspaceId, toolName: "documents.create" },
        });
      const linkedA = linked("workspace-a");
      const linkedB = linked("workspace-b");
      const skill = storage.approvals.createDeterministicDetachedWithTtlDuration(
        {
          approvalId: "skill-lifecycle-planner",
          kind: "skill.lifecycle",
          riskLevel: "danger",
          payload: { action: "skill_state_set", skillId: "planner" },
          preview: {
            title: "Approve skill state change",
            action: "skill_state_set",
            skillId: "planner",
            state: "enabled",
            currentState: "disabled",
          },
        },
        60 * 60_000,
      ).approval;
      // A tool approval whose linkage names no workspace is not install-wide, so no Inbox lists it.
      const toolOnly = storage.approvals.create({
        kind: "tool.invoke",
        riskLevel: "caution",
        payload: {},
        preview: { toolName: "fs.write", path: "notes/loose.md" },
        linkage: { toolName: "fs.write" },
      });
      const deps = { ...dependencies(), storage: createSqliteAsyncStorage(storage) };
      const service = new InboxProjectionService(deps);

      const approvalItems = async (workspaceId: string) =>
        (await service.getProjection(workspaceId)).items.filter((item) => item.kind === "approval");
      const inboxA = await approvalItems("workspace-a");
      const inboxB = await approvalItems("workspace-b");

      expect(inboxA.map((item) => item.source.approvalId).sort()).toEqual(
        [linkedA.approvalId, skill.approvalId].sort(),
      );
      expect(inboxB.map((item) => item.source.approvalId).sort()).toEqual(
        [linkedB.approvalId, skill.approvalId].sort(),
      );
      for (const [workspaceId, inbox] of [
        ["workspace-a", inboxA],
        ["workspace-b", inboxB],
      ] as const) {
        const skillItem = inbox.find((item) => item.source.approvalId === skill.approvalId);
        expect(skillItem).toMatchObject({
          title: "Turn on skill planner",
          summary: "Applies to every workspace.",
          source: { workspaceId, installWide: true },
        });
        const linkedItem = inbox.find((item) => item.source.approvalId !== skill.approvalId);
        expect(linkedItem?.source).not.toHaveProperty("installWide");
        expect(inbox.map((item) => item.source.approvalId)).not.toContain(toolOnly.approvalId);
      }
    } finally {
      storage.close();
    }
  });

  it("keeps task deliverables visible when the completed-run owner is unavailable", async () => {
    const deps = dependencies();
    const recent = new Date(Date.now() - 60_000).toISOString();
    vi.mocked(deps.storage.taskDeliverables.listRecentByWorkspace).mockResolvedValue([
      {
        deliverableId: "delivery-a",
        taskId: "task-a",
        workspaceId: "workspace-a",
        taskTitle: "Write report",
        deliverableType: "file",
        title: "Report",
        createdAt: recent,
      },
    ] as never);
    vi.mocked(deps.storage.durableChildWatchers.listRecentCompletedDelegations).mockRejectedValue(
      new Error("database/private-path"),
    );

    const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
    expect(projection.items.map((item) => item.id)).toEqual(["task_deliverable:delivery-a"]);
    expect(projection.coverage.find((entry) => entry.source === "completed_background_runs")?.state).toBe(
      "unavailable",
    );
    expect(projection.counts.updates).toEqual({ known: 1, complete: false });
    expect(JSON.stringify(projection)).not.toContain("database/private-path");
  });

  it("marks Updates unavailable when its owner read fails without exposing the error", async () => {
    const deps = dependencies();
    vi.mocked(deps.storage.taskDeliverables.listRecentByWorkspace).mockRejectedValue(
      new Error("database/private-path"),
    );
    vi.mocked(deps.storage.documentPatchProposals.list).mockResolvedValue([
      {
        proposalId: "document-a",
        workspaceId: "workspace-a",
        targetKind: "personal_note",
        state: "pending",
        createdAt: "2026-09-28T12:00:00.000Z",
        updatedAt: "2026-09-28T12:01:00.000Z",
      },
    ] as never);
    const onSourceError = vi.fn();
    const projection = await new InboxProjectionService(deps).getProjection("workspace-a", onSourceError);
    expect(projection.items.map((item) => item.id)).toEqual(["document_proposal:document-a"]);
    expect(projection.coverage.find((entry) => entry.source === "background_updates")).toMatchObject({
      state: "unavailable",
    });
    expect(projection.counts.updates).toEqual({ known: 0, complete: false });
    expect(onSourceError).toHaveBeenCalledWith("background_updates", expect.any(Error));
    expect(JSON.stringify(projection)).not.toContain("database/private-path");
  });
});

it.each([
  ["HTTPS URL", "https://demo:fixture@example.test/a?mode=1", "https://example.test"],
  ["one-letter scheme", "x://demo:fixture@example.test/a?mode=1", "x://example.test"],
  ["scheme-relative URL", "//demo:fixture@example.test/a?mode=1", "//example.test"],
  ["network path", "//server/share", "//server/share"],
])("renders a safe Inbox summary for a %s", async (_label, target, summary) => {
  const deps = dependencies();
  vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
    items: [
      {
        approvalId: "a",
        kind: "file.write",
        status: "pending",
        riskLevel: "danger",
        createdAt: "2026-10-06T00:00:00Z",
        preview: {
          targets: ["workspace/report.md", { private: "not a target" }, target],
        },
      },
    ],
  } as never);
  const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
  expect(projection.items.find((item) => item.id === "approval:a")?.summary).toBe(
    `Targets: workspace/report.md, ${summary}`,
  );
});

it("names a knowledge write's action and title, and nothing new for other titled previews (IN-L02)", async () => {
  const deps = dependencies();
  const approval = (approvalId: string, preview: Record<string, unknown>) => ({
    approvalId,
    kind: "tool_invoke",
    status: "pending",
    riskLevel: "caution",
    createdAt: "2026-10-06T00:00:00Z",
    preview,
  });
  vi.mocked(deps.storage.approvals.listPage).mockResolvedValue({
    items: [
      // The shapes knowledgeApprovalPreview (policy-engine) produces.
      approval("titled", {
        toolName: "memory.write",
        target: "Memory namespace: demo.goatcitadel",
        title: "Operator preference: visible proof",
      }),
      approval("untitled", {
        toolName: "memory.write",
        target: "Memory namespace: demo.goatcitadel",
        title: "memory.write",
      }),
      approval("ingest", {
        reviewKind: "knowledge.operation",
        toolName: "docs.ingest",
        target: "Knowledge namespace: handbook",
        title: "docs.ingest",
      }),
      // Other previews carry a title that describes the request, not a target.
      approval("mail", { title: "Send mail draft" }),
      approval("peer", { title: "Delegate to peer", target: "peer-7f3a" }),
    ],
  } as never);
  const projection = await new InboxProjectionService(deps).getProjection("workspace-a");
  const summary = (id: string) => projection.items.find((item) => item.id === `approval:${id}`)?.summary;
  expect(summary("titled")).toBe("Writes memory · Operator preference: visible proof");
  expect(summary("untitled")).toBe("Writes memory · Memory namespace: demo.goatcitadel");
  expect(summary("ingest")).toBe("Ingests a document · Knowledge namespace: handbook");
  const generic =
    "Review the requested action and its policy reason. Target details are available in the approval record.";
  expect(summary("mail")).toBe(generic);
  expect(summary("peer")).toBe(generic);
});

it("leaves out a suggestion someone put off until its date, and opens suggestions on System › Improvement", async () => {
  const deps = dependencies();
  const inDays = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  const suggestion = (candidateId: string, suppressionUntil?: string) => ({
    candidate: {
      candidateId,
      workspaceId: "workspace-a",
      status: "ready_for_approval",
      summary: `Suggestion ${candidateId}`,
      suppressionUntil,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
    },
  });
  vi.mocked(deps.improvement.listCuratorReviewItems).mockResolvedValue({
    generatedAt: "now",
    items: [suggestion("open"), suggestion("put-off", inDays(7)), suggestion("back-again", inDays(-1))],
  } as never);

  const projection = await new InboxProjectionService(deps).getProjection("workspace-a");

  const suggestions = projection.items.filter((item) => item.kind === "improvement_proposal");
  expect(suggestions.map((item) => item.source.proposalId).sort()).toEqual(["back-again", "open"]);
  expect(suggestions.map((item) => item.href)).toEqual(["/system/improvement", "/system/improvement"]);
});
