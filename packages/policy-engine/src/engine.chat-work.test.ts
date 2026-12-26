import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteAsyncStorage, Storage, type AsyncStorage } from "@goatcitadel/storage";
import type { ToolGrantCreateInput, ToolInvokeRequest, ToolPolicyConfig } from "@goatcitadel/contracts";
import { ToolPolicyEngine } from "./engine.js";
import { OFFICIAL_SEARCH_CREDENTIAL_ENV_ALIASES } from "./research-search-official-providers.js";
import type { ChatWorkHooks, ShareableOfficialSearch } from "./tool-executor/chat-work-hooks.js";

const BRAVE = "api.search.brave.com";
const PARALLEL = "api.parallel.ai";
const SEARCH = { query: " release date ", backend: "official", providers: ["brave"], limit: 3 };
let storage: AsyncStorage;
let directory: string;
let sequence = 0;

beforeAll(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "goat-chat-work-")));
  storage = createSqliteAsyncStorage(
    new Storage({
      dbPath: path.join(directory, "runtime.db"),
      transcriptsDir: path.join(directory, "transcripts"),
      auditDir: path.join(directory, "audit"),
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await storage?.close();
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

function config(files = directory): ToolPolicyConfig {
  return {
    profiles: { minimal: [] },
    tools: {
      profile: "minimal",
      approvalMode: "bypass",
      allow: ["browser.search", "fs.write", "fs.patch", "fs.copy", "fs.move", "fs.delete", "fs.read"],
      deny: [],
    },
    agents: {},
    sandbox: {
      writeJailRoots: [files],
      readOnlyRoots: [files],
      networkAllowlist: [BRAVE, PARALLEL],
      riskyShellPatterns: [],
      requireApprovalForRiskyShell: true,
    },
  };
}

describe("searches that chats may share", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(async () =>
      Response.json({ web: { results: [{ title: "Notes", url: "https://example.com/notes", description: "Out" }] } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    // Only the keys of a test count, not those of the computer it runs on.
    for (const name of Object.values(OFFICIAL_SEARCH_CREDENTIAL_ENV_ALIASES).flat()) vi.stubEnv(name, "");
  });

  async function fixture(grant: Partial<ToolGrantCreateInput> | null = {}) {
    const { workspaceId } = await storage.workspaces.create({ name: `chat work ${++sequence}` });
    const record = grant
      ? await storage.toolGrants.create({
          toolPattern: "browser.search",
          decision: "allow",
          scope: "workspace",
          scopeRef: workspaceId,
          createdBy: "operator",
          constraints: { allowedHosts: [BRAVE] },
          ...grant,
        })
      : undefined;
    const keys = vi.fn((provider: string) => (provider === "brave" ? "synthetic-key" : undefined));
    const share = vi.fn<NonNullable<ChatWorkHooks["shareOfficialSearch"]>>((search) => search.run());
    const noteWebSearch = vi.fn<NonNullable<ChatWorkHooks["noteWebSearch"]>>();
    const policy = config();
    const engine = new ToolPolicyEngine(policy, storage, undefined, {
      resolveCredential: keys,
      shareOfficialSearch: share,
      noteWebSearch,
    });
    const request = (args: Record<string, unknown> = SEARCH): ToolInvokeRequest => ({
      toolName: "browser.search",
      args,
      agentId: "assistant",
      sessionId: `chat-${sequence}`,
      workspaceId,
      policyContext: { fullWebAccess: false },
    });
    return { engine, policy, record, request, share, noteWebSearch, keys };
  }

  it("offers one under a standing permission for exactly its providers", async () => {
    const { engine, request, share } = await fixture();
    const result = await engine.invoke(request());
    expect(result).toMatchObject({
      outcome: "executed",
      result: { action: "search", backend: "official", backendUsed: true, results: [{ title: "Notes" }] },
    });
    expect(share).toHaveBeenCalledTimes(1);
    expect(share.mock.calls[0]![0]).toMatchObject({
      request: { toolName: "browser.search", sessionId: request().sessionId },
      search: { query: "release date", mode: "quick", providers: ["brave"], maxResults: 3 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("hands another chat's answer to this chat as its own result", async () => {
    const { engine, request, share } = await fixture();
    let answer: Awaited<ReturnType<ShareableOfficialSearch["run"]>>;
    share.mockImplementationOnce(async (search) => (answer = await search.run()));
    await engine.invoke(request());
    share.mockImplementationOnce(async () => answer);
    const result = await engine.invoke(request());
    expect(result).toMatchObject({
      outcome: "executed",
      result: { action: "search", backend: "official", backendUsed: true, results: [{ title: "Notes" }] },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lets a chat that waited in vain search with the keys it has", async () => {
    const { engine, request, share } = await fixture({ constraints: { allowedHosts: [BRAVE, PARALLEL] } });
    share.mockImplementationOnce(async ({ assertStillAllowed, run }) => {
      await assertStillAllowed();
      return run();
    });
    const both = { ...SEARCH, mode: "research", providers: ["brave", "parallel"] };
    expect(await engine.invoke(request(both))).toMatchObject({
      outcome: "executed",
      result: { results: [{ title: "Notes" }], routing: { successfulProviders: ["brave"], partial: true } },
    });
  });

  it("lets a chat have an answer while it has a key for each provider that gave it", async () => {
    const { engine, request, share, keys } = await fixture({ constraints: { allowedHosts: [BRAVE, PARALLEL] } });
    const checks: boolean[] = [];
    share.mockImplementationOnce(async ({ run, hasKeysFor }) => {
      // Brave answers first, so nobody asks Parallel, which has no key.
      const answer = await run();
      checks.push(await hasKeysFor(answer));
      keys.mockImplementation(() => undefined);
      checks.push(await hasKeysFor(answer));
      keys.mockImplementation(() => {
        throw new Error("The key store is locked.");
      });
      checks.push(await hasKeysFor(answer));
      return answer;
    });
    await engine.invoke(request({ ...SEARCH, providers: ["brave", "parallel"] }));
    expect(checks).toEqual([true, false, false]);
  });

  it.each([
    ["a permission for one use", { grantType: "one_time", usesRemaining: 1 }],
    ["a permission with a limit per hour", { constraints: { allowedHosts: [BRAVE], maxCallsPerHour: 5 } }],
  ] as const)("runs a search under %s on its own", async (_label, grant) => {
    const { engine, request, share } = await fixture(grant as Partial<ToolGrantCreateInput>);
    expect((await engine.invoke(request())).outcome).toBe("executed");
    expect(share).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("runs an approved search on its own", async () => {
    const { engine, request, share } = await fixture(null);
    const pending = await engine.invoke(request());
    expect(pending.outcome).toBe("approval_required");
    await storage.approvals.resolve(pending.approvalId!, { decision: "approve", resolvedBy: "operator" });
    const result = await engine.executeApprovedAction(pending.approvalId!);
    expect(result?.outcome).toBe("executed");
    expect(share).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never offers or notes a search that holds something private", async () => {
    const { engine, request, share, noteWebSearch } = await fixture();
    await engine.invoke(request({ ...SEARCH, query: "192.168.1.1 admin login" }));
    expect(share).not.toHaveBeenCalled();
    expect(noteWebSearch).not.toHaveBeenCalled();
  });

  it("notes the words of any web search once it may run", async () => {
    const { engine, request, noteWebSearch } = await fixture();
    await engine.invoke(request());
    expect(noteWebSearch.mock.calls.map(([, query]) => query)).toEqual([" release date "]);
  });

  it.each([
    [
      "the permission was withdrawn",
      ({ record }: Awaited<ReturnType<typeof fixture>>) =>
        storage.toolGrants.revoke(record!.grantId, undefined, "operator"),
    ],
    [
      "the provider's site was removed from the allowed sites",
      ({ policy }: Awaited<ReturnType<typeof fixture>>) => {
        policy.sandbox.networkAllowlist = ["example.com"];
      },
    ],
    [
      "the tool was switched off",
      ({ policy }: Awaited<ReturnType<typeof fixture>>) => {
        policy.tools.deny.push("browser.search");
      },
    ],
  ] as const)("refuses the other chat's answer when %s during the wait", async (_label, change) => {
    const test = await fixture();
    const answer = { title: "Other chat's answer" };
    test.share.mockImplementationOnce(async (search) => {
      await search.assertStillAllowed();
      await change(test);
      await search.assertStillAllowed();
      return answer as never;
    });
    const result = await test.engine.invoke(test.request());
    expect(result.outcome).toBe("blocked");
    expect(JSON.stringify(result)).not.toContain(answer.title);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("files that chats change", () => {
  async function fixture(root = path.join(directory, `files-${++sequence}`)) {
    await fs.mkdir(root, { recursive: true });
    const notes: string[][] = [];
    const engine = new ToolPolicyEngine(config(root), storage, undefined, {
      noteFileChange: (_request, paths) => {
        notes.push(paths);
      },
    });
    const call = (toolName: string, args: Record<string, unknown>) =>
      engine.invoke({ toolName, args, agentId: "assistant", sessionId: "chat", workspaceId: "default" });
    return { root, notes, call };
  }

  it("names every file a call changes, by its resolved path", async () => {
    const { root, notes, call } = await fixture();
    const file = (name: string) => path.join(root, name);
    await fs.mkdir(file("docs"));
    const content = "one\n";
    const sha = createHash("sha256").update(content).digest("hex");

    expect((await call("fs.write", { path: path.join(root, "docs", "..", "a.md"), content })).outcome).toBe("executed");
    await call("fs.patch", { path: file("a.md"), expectedSha256: sha, oldText: "one", newText: "two" });
    await call("fs.copy", { from: file("a.md"), to: file("b.md") });
    await call("fs.move", { from: file("b.md"), to: file("c.md") });
    await call("fs.delete", { path: file("c.md") });
    await call("fs.read", { path: file("a.md") });
    expect(notes).toEqual([
      [file("a.md")],
      [file("a.md")],
      [file("b.md")],
      [file("b.md"), file("c.md")],
      [file("c.md")],
    ]);
  });

  it("follows a link to the real file", async () => {
    const { root, notes, call } = await fixture();
    await fs.mkdir(path.join(root, "real"));
    await fs.symlink(path.join(root, "real"), path.join(root, "link"), "junction");
    await call("fs.write", { path: path.join(root, "link", "a.md"), content: "one" });
    expect(notes).toEqual([[path.join(root, "real", "a.md")]]);
  });

  it("notes nothing for a file the tool may not change", async () => {
    const { notes, call } = await fixture();
    const result = await call("fs.write", { path: path.join(os.tmpdir(), "goat-outside.md"), content: "one" });
    expect(result.outcome).not.toBe("executed");
    expect(notes).toEqual([]);
  });

  it.each([{ content: "one" }, { path: "", content: "one" }])(
    "notes nothing for a call that names no file",
    async (args) => {
      // Relative names count from here, so a name made up for the missing one would be inside the allowed folder.
      const { notes, call } = await fixture(process.cwd());
      const result = await call("fs.write", args);
      expect(result.outcome).not.toBe("executed");
      expect(notes).toEqual([]);
    },
  );
});
