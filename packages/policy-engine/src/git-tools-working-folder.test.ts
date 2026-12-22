import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildScrubbedSpawnEnv,
  type ApprovalCreateInput,
  type ToolGrantRecord,
  type ToolInvokeRequest,
  type ToolPolicyConfig,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { ToolPolicyEngine } from "./engine.js";
import { executeTool } from "./tool-executor.js";
import { createDefaultToolRegistry } from "./tool-registry.js";

const GIT_TOOLS = [
  "git.status",
  "git.diff",
  "git.add",
  "git.commit",
  "git.branch.create",
  "git.branch.switch",
  "git.worktree.create",
  "git.worktree.remove",
] as const;

// Each case starts several git processes, which are slow on a busy Windows machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const originalCwd = process.cwd();
let templates = "";
let root = "";
let jail = "";
/** Stands in for the folder the Gateway process runs in. */
let gatewayRepo = "";
let projectRepo = "";
let outsideRepo = "";
let config: ToolPolicyConfig;

function git(folder: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: folder,
    env: buildScrubbedSpawnEnv(process.env, { dropKeys: ["GIT_DIR", "GIT_WORK_TREE"] }),
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** One commit, a spare branch, one staged file and one unstaged edit, all named after the repository. */
function createRepo(folder: string, name: string): string {
  fs.mkdirSync(folder, { recursive: true });
  git(folder, "init", "--quiet", "--template=", "-b", "main");
  fs.writeFileSync(path.join(folder, "tracked.txt"), `${name} first\n`);
  git(folder, "add", "--", "tracked.txt");
  git(folder, "commit", "--quiet", "-m", `${name} start`);
  git(folder, "branch", "spare");
  fs.writeFileSync(path.join(folder, `${name}-staged.txt`), "staged\n");
  git(folder, "add", "--", `${name}-staged.txt`);
  fs.writeFileSync(path.join(folder, "tracked.txt"), `${name} edited\n`);
  fs.writeFileSync(path.join(folder, "loose.txt"), `${name} loose\n`);
  return folder;
}

/** Everything a git tool could change in a repository. */
function stateOf(folder: string): string {
  return [
    git(folder, "log", "--all", "--format=%H %s"),
    git(folder, "for-each-ref"),
    git(folder, "symbolic-ref", "HEAD"),
    git(folder, "status", "--porcelain=v1"),
    git(folder, "worktree", "list", "--porcelain"),
  ].join("\n--\n");
}

function request(toolName: string, args: Record<string, unknown>): ToolInvokeRequest {
  return { toolName, args, agentId: "agent", sessionId: "session-1" };
}

function storageStub(grants: ToolGrantRecord[] = []) {
  const create = vi.fn(async (input: ApprovalCreateInput) => ({
    approvalId: "approval-1",
    kind: input.kind,
    riskLevel: input.riskLevel,
    status: "pending" as const,
    payload: input.payload,
    preview: input.preview,
    linkage: input.linkage,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    explanationStatus: "not_requested" as const,
  }));
  const storage = {
    runImmediateTransaction: async <T>(work: () => T | Promise<T>): Promise<T> => await work(),
    approvals: { create, createWithTtlDuration: create, get: vi.fn() },
    approvalEvents: { append: vi.fn(), listByApprovalId: vi.fn(async () => []) },
    audit: { append: vi.fn(async () => undefined) },
    toolAccessDecisions: {
      record: vi.fn(),
      countToolCallsInLastHourInScope: vi.fn(async () => 1),
      countWritesInLastHourInScope: vi.fn(async () => 0),
    },
    toolGrants: {
      list: vi.fn(async (scope: string) => grants.filter((grant) => grant.scope === scope)),
      listActive: vi.fn(async (scope: string) => grants.filter((grant) => grant.scope === scope)),
      consumeOne: vi.fn(async () => true),
    },
    pendingApprovalActions: { upsertPending: vi.fn(), find: vi.fn(async () => undefined), markResolved: vi.fn() },
    db: { prepare: vi.fn(() => ({ run: vi.fn() })) },
  } as unknown as AsyncStorage;
  return { storage, create };
}

const run = (toolName: string, args: Record<string, unknown>) =>
  executeTool(request(toolName, args), config, storageStub().storage);

/** Valid arguments for each tool, apart from the folder. */
function argsFor(toolName: (typeof GIT_TOOLS)[number]): Record<string, unknown> {
  switch (toolName) {
    case "git.add":
      return { paths: ["loose.txt"] };
    case "git.commit":
      return { message: "Requested commit" };
    case "git.branch.create":
      return { branch: "requested" };
    case "git.branch.switch":
      return { branch: "spare" };
    case "git.worktree.create":
      return { path: path.join(jail, "tree"), branch: "spare" };
    case "git.worktree.remove":
      return { path: path.join(jail, "tree") };
    default:
      return {};
  }
}

function useFixtureGitEnvironment(folder: string): void {
  for (const key of Object.keys(process.env)) {
    if (/^GIT_/iu.test(key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(folder, "gitconfig"));
}

// Built once and copied for each test: creating a repository takes many git processes.
beforeAll(() => {
  templates = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "goat-git-templates-")));
  fs.writeFileSync(
    path.join(templates, "gitconfig"),
    "[user]\n\tname = Fixture\n\temail = fixture@example.test\n[core]\n\tautocrlf = false\n",
  );
  useFixtureGitEnvironment(templates);
  createRepo(path.join(templates, "jail", "gateway"), "gateway");
  createRepo(path.join(templates, "jail", "project"), "project");
  createRepo(path.join(templates, "outside"), "outside");
  createRepo(path.join(templates, "parent"), "parent");
  vi.unstubAllEnvs();
});

afterAll(() => {
  fs.rmSync(templates, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "goat-git-folder-")));
  fs.cpSync(templates, root, { recursive: true });
  useFixtureGitEnvironment(root);
  jail = path.join(root, "jail");
  gatewayRepo = path.join(jail, "gateway");
  projectRepo = path.join(jail, "project");
  outsideRepo = path.join(root, "outside");
  config = {
    tools: { approvalMode: "approve_all", allow: ["*"], deny: [] },
    agents: {},
    sandbox: {
      writeJailRoots: [jail],
      readOnlyRoots: [],
      networkAllowlist: [],
      riskyShellPatterns: [],
      requireApprovalForRiskyShell: true,
    },
  };
  process.chdir(gatewayRepo);
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("git tools act in the requested folder", () => {
  it("reads status and diff there", async () => {
    const status = await run("git.status", { cwd: projectRepo });
    expect(status.summary).toContain("project-staged.txt");
    expect(status.summary).not.toContain("gateway-staged.txt");
    expect(status.cwd).toBe(projectRepo);

    const diff = await run("git.diff", { cwd: projectRepo });
    expect(diff.diffSnippet).toContain("+project edited");
    expect(diff.diffSnippet).not.toContain("gateway");
    const staged = await run("git.diff", { cwd: projectRepo, staged: true });
    expect(staged.diffSnippet).toContain("project-staged.txt");
  });

  it("stages relative paths there, not the same name in the Gateway's folder", async () => {
    const before = stateOf(gatewayRepo);
    await run("git.add", { cwd: projectRepo, paths: ["loose.txt"] });
    expect(git(projectRepo, "diff", "--cached", "--name-only")).toContain("loose.txt");
    expect(stateOf(gatewayRepo)).toBe(before);
  });

  it("commits there and leaves the Gateway's repository alone", async () => {
    const before = stateOf(gatewayRepo);
    await expect(run("git.commit", { cwd: projectRepo, message: "Project commit" })).resolves.toMatchObject({
      committed: true,
      cwd: projectRepo,
    });
    expect(git(projectRepo, "log", "-1", "--format=%s")).toBe("Project commit");
    expect(stateOf(gatewayRepo)).toBe(before);
  });

  it("creates and switches branches there", async () => {
    const before = stateOf(gatewayRepo);
    await run("git.branch.create", { cwd: projectRepo, branch: "requested" });
    expect(git(projectRepo, "branch", "--list", "requested")).toContain("requested");
    await run("git.branch.switch", { cwd: projectRepo, branch: "requested" });
    expect(git(projectRepo, "symbolic-ref", "--short", "HEAD")).toBe("requested");
    expect(stateOf(gatewayRepo)).toBe(before);
  });

  it("adds and removes worktrees of that repository, with relative paths starting from its folder", async () => {
    const before = stateOf(gatewayRepo);
    const tree = path.join(jail, "tree");
    await expect(
      run("git.worktree.create", { cwd: projectRepo, path: "../tree", branch: "spare" }),
    ).resolves.toMatchObject({ path: tree });
    expect(fs.readFileSync(path.join(tree, "tracked.txt"), "utf8")).toBe("project first\n");
    await run("git.worktree.remove", { cwd: projectRepo, path: "../tree" });
    expect(fs.existsSync(tree)).toBe(false);
    expect(stateOf(gatewayRepo)).toBe(before);
  });

  it("uses the process folder when none is given, and says so", async () => {
    await expect(run("git.status", {})).resolves.toMatchObject({
      cwd: gatewayRepo,
      summary: expect.stringContaining("gateway-staged.txt"),
    });
    await run("git.commit", { message: "Default commit" });
    expect(git(gatewayRepo, "log", "-1", "--format=%s")).toBe("Default commit");
  });

  it("is not redirected by a repository location inherited from the environment", async () => {
    vi.stubEnv("GIT_DIR", path.join(gatewayRepo, ".git"));
    vi.stubEnv("GIT_WORK_TREE", gatewayRepo);
    await run("git.commit", { cwd: projectRepo, message: "Project commit" });
    expect(git(projectRepo, "log", "-1", "--format=%s")).toBe("Project commit");
    expect(git(gatewayRepo, "log", "-1", "--format=%s")).toBe("gateway start");
  });
});

describe("git tools refuse a folder they may not use", () => {
  it.each(GIT_TOOLS)("%s refuses a folder outside the allowed roots", async (toolName) => {
    const before = [stateOf(gatewayRepo), stateOf(outsideRepo)];
    await expect(run(toolName, { ...argsFor(toolName), cwd: outsideRepo })).rejects.toThrow(/outside/iu);
    expect([stateOf(gatewayRepo), stateOf(outsideRepo)]).toEqual(before);
  });

  it.each(GIT_TOOLS)("%s refuses a folder argument that names no folder instead of ignoring it", async (toolName) => {
    const before = stateOf(gatewayRepo);
    for (const cwd of [[projectRepo], null, "", "   "]) {
      await expect(run(toolName, { ...argsFor(toolName), cwd })).rejects.toThrow(/cwd must be/iu);
    }
    expect(stateOf(gatewayRepo)).toBe(before);
  });

  it.each(GIT_TOOLS)("%s refuses a missing folder and a file", async (toolName) => {
    for (const cwd of [path.join(jail, "missing"), path.join(projectRepo, "tracked.txt")]) {
      await expect(run(toolName, { ...argsFor(toolName), cwd })).rejects.toThrow(/not an existing folder/iu);
    }
  });

  it.each(GIT_TOOLS)("%s refuses an allowed folder whose repository starts above the roots", async (toolName) => {
    const parent = path.join(root, "parent");
    const nested = path.join(parent, "workspace");
    fs.mkdirSync(nested);
    config = { ...config, sandbox: { ...config.sandbox, writeJailRoots: [jail, nested] } };
    const before = stateOf(parent);
    await expect(run(toolName, { ...argsFor(toolName), paths: ["."], cwd: nested })).rejects.toThrow(/outside/iu);
    expect(stateOf(parent)).toBe(before);
  });

  it.each(GIT_TOOLS)("%s refuses a checkout whose git data is outside the roots", async (toolName) => {
    const checkout = path.join(jail, "linked");
    git(outsideRepo, "worktree", "add", "--quiet", "-b", "linked", checkout);
    const before = stateOf(outsideRepo);
    await expect(run(toolName, { ...argsFor(toolName), paths: ["."], cwd: checkout })).rejects.toThrow(/outside/iu);
    expect(stateOf(outsideRepo)).toBe(before);
  });

  it("refuses a link that leaves the roots", async () => {
    const link = path.join(jail, "link");
    fs.symlinkSync(outsideRepo, link, "junction");
    const before = stateOf(outsideRepo);
    await expect(run("git.commit", { cwd: link, message: "Escape" })).rejects.toThrow(/outside/iu);
    expect(stateOf(outsideRepo)).toBe(before);
  });

  it("reads a read-only root but changes nothing there", async () => {
    config = { ...config, sandbox: { ...config.sandbox, readOnlyRoots: [outsideRepo] } };
    await expect(run("git.status", { cwd: outsideRepo })).resolves.toMatchObject({ cwd: outsideRepo });
    await expect(run("git.diff", { cwd: outsideRepo })).resolves.toMatchObject({ cwd: outsideRepo });
    const before = stateOf(outsideRepo);
    for (const toolName of GIT_TOOLS.slice(2)) {
      await expect(run(toolName, { ...argsFor(toolName), cwd: outsideRepo })).rejects.toThrow(/outside write jail/iu);
    }
    expect(stateOf(outsideRepo)).toBe(before);
  });

  it("keeps staged paths inside the write roots", async () => {
    await expect(run("git.add", { cwd: projectRepo, paths: ["../../outside/loose.txt"] })).rejects.toThrow(
      /outside write jail/iu,
    );
  });
});

describe("git tools that need no approval run no command the repository defines", () => {
  it("ignores monitors, drivers, filters and hooks", async () => {
    const marker = path.join(root, "ran.txt").replaceAll("\\", "/");
    const command = `echo ran >> '${marker}'; cat`;
    const hooks = path.join(projectRepo, ".git", "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, "reference-transaction"), `#!/bin/sh\necho ran >> '${marker}'\n`, {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(projectRepo, ".gitattributes"), "*.txt filter=probe diff=probe\n");
    for (const [key, value] of [
      ["core.fsmonitor", command],
      ["filter.probe.clean", command],
      ["filter.probe.required", "true"],
      ["diff.probe.textconv", command],
      ["diff.probe.command", command],
      ["diff.external", command],
    ] as const) {
      git(projectRepo, "config", key, value);
    }
    fs.rmSync(marker, { force: true });

    await run("git.status", { cwd: projectRepo });
    await run("git.diff", { cwd: projectRepo });
    await run("git.diff", { cwd: projectRepo, staged: true });
    await run("git.branch.create", { cwd: projectRepo, branch: "requested" });
    expect(fs.existsSync(marker)).toBe(false);
    // The fixture does define commands git would run.
    git(projectRepo, "status");
    expect(fs.existsSync(marker)).toBe(true);
  });
});

describe("git tools that need no approval reach no other repository's commands", () => {
  const marker = () => path.join(root, "ran.txt").replaceAll("\\", "/");

  it("does not fetch a missing object through a transport the repository defines", async () => {
    const script = path.join(root, "transport.sh");
    fs.writeFileSync(script, `echo ran >> '${marker()}'\n`);
    const blob = git(projectRepo, "rev-parse", "HEAD:tracked.txt");
    fs.rmSync(path.join(projectRepo, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", `ext::sh ${script.replaceAll("\\", "/")}`],
      ["protocol.ext.allow", "always"],
    ] as const) {
      git(projectRepo, "config", key, value);
    }
    await expect(run("git.diff", { cwd: projectRepo })).rejects.toThrow(/git diff failed/u);
    await run("git.status", { cwd: projectRepo });
    await run("git.branch.create", { cwd: projectRepo, branch: "requested" });
    expect(fs.existsSync(marker())).toBe(false);
    // The fixture does define a transport git would run.
    expect(() => git(projectRepo, "diff")).toThrow();
    expect(fs.existsSync(marker())).toBe(true);
  });

  it("does not run a submodule's own diff command", async () => {
    git(projectRepo, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", outsideRepo, "module");
    git(projectRepo, "commit", "--quiet", "-m", "Add module");
    const submodule = path.join(projectRepo, "module");
    fs.writeFileSync(path.join(submodule, "tracked.txt"), "changed\n");
    git(submodule, "commit", "--quiet", "-am", "Move module");
    git(submodule, "config", "diff.external", `echo ran >> '${marker()}'; true`);
    git(projectRepo, "config", "diff.submodule", "diff");
    await expect(run("git.diff", { cwd: projectRepo })).resolves.toMatchObject({
      diffSnippet: expect.stringContaining("Subproject commit"),
    });
    await run("git.status", { cwd: projectRepo });
    expect(fs.existsSync(marker())).toBe(false);
    git(projectRepo, "diff", "--no-ext-diff");
    expect(fs.existsSync(marker())).toBe(true);
  });
});

describe("git approvals name the folder that will be used", () => {
  async function previewOf(toolName: string, args: Record<string, unknown>) {
    const { storage, create } = storageStub();
    const result = await new ToolPolicyEngine(config, storage).invoke(request(toolName, args));
    expect(result).toMatchObject({ outcome: "approval_required" });
    return create.mock.lastCall![0].preview;
  }

  it.each(GIT_TOOLS)("%s names the requested folder", async (toolName) => {
    const args = argsFor(toolName);
    expect(await previewOf(toolName, { ...args, cwd: projectRepo })).toMatchObject({ toolName, target: projectRepo });
    expect(await previewOf(toolName, { ...args, cwd: "../project" })).toMatchObject({ target: projectRepo });
  });

  it.each(GIT_TOOLS)("%s names the default folder, whatever unused arguments say", async (toolName) => {
    const args = { ...argsFor(toolName), target: projectRepo, url: "https://example.test" };
    expect(await previewOf(toolName, args)).toMatchObject({ target: gatewayRepo });
  });

  it("does not offer a folder the tool would refuse to read as the default", async () => {
    const preview = await previewOf("git.commit", { message: "Commit", cwd: [projectRepo] });
    expect(preview.target).toBe("Invalid folder; this request will be refused");
  });

  it("names a folder that matches an ordinary variable, but hides a secret in it", async () => {
    vi.stubEnv("INIT_CWD", projectRepo);
    vi.stubEnv("FIXTURE_ACCESS_TOKEN", "synthetic-fixture-amethyst");
    expect(await previewOf("git.status", { cwd: projectRepo })).toMatchObject({ target: projectRepo });
    const { target } = await previewOf("git.commit", {
      message: "Commit",
      cwd: path.join(jail, "synthetic-fixture-amethyst"),
    });
    expect(target).toContain(jail);
    expect(target).not.toContain("amethyst");
  });

  it("shows where a relative worktree path lands", async () => {
    expect(
      await previewOf("git.worktree.create", { cwd: projectRepo, path: "../tree", branch: "spare" }),
    ).toMatchObject({ path: path.join(jail, "tree"), branchTarget: "spare", target: projectRepo });
  });
});

describe("git grants are checked against the folder that will be used", () => {
  const evaluate = async (toolName: string, args: Record<string, unknown>, allowed: string) => {
    const { storage } = storageStub([
      {
        grantId: "grant-git",
        toolPattern: toolName,
        decision: "allow",
        scope: "session",
        scopeRef: "session-1",
        grantType: "persistent",
        constraints: { allowedPaths: [allowed] },
        createdBy: "test",
        createdAt: new Date().toISOString(),
      },
    ]);
    return await new ToolPolicyEngine(config, storage).evaluateAccess(request(toolName, args));
  };

  it("resolves relative staging paths from the requested folder", async () => {
    const args = { cwd: projectRepo, paths: ["loose.txt"] };
    expect((await evaluate("git.add", args, gatewayRepo)).reasonCodes).toEqual(["grant_constraints_block"]);
    expect((await evaluate("git.add", args, projectRepo)).allowed).toBe(true);
  });

  it("holds a commit to the granted folder, given or default", async () => {
    const args = { message: "Commit" };
    expect((await evaluate("git.commit", { ...args, cwd: projectRepo }, projectRepo)).allowed).toBe(true);
    for (const blocked of [{ ...args, cwd: gatewayRepo }, args]) {
      expect((await evaluate("git.commit", blocked, projectRepo)).reasonCodes).toEqual(["grant_constraints_block"]);
    }
  });
});

it.each(GIT_TOOLS)("%s declares its folder argument", (toolName) => {
  const schema = createDefaultToolRegistry().get(toolName)?.argSchema as
    | { properties: Record<string, { type?: string }> }
    | undefined;
  expect(schema?.properties.cwd?.type).toBe("string");
  expect(Object.keys(schema?.properties ?? {})).toEqual(expect.arrayContaining(Object.keys(argsFor(toolName))));
});
