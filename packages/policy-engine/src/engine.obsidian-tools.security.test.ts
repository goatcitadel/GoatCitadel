import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OBSIDIAN_TOOL_NAMES,
  toolGroupForTool,
  type ToolInvokeRequest,
  type ToolPolicyConfig,
} from "@goatcitadel/contracts";
import { createSqliteAsyncStorage, Storage, type AsyncStorage } from "@goatcitadel/storage";
import { ToolPolicyEngine } from "./engine.js";
import { executeTool } from "./tool-executor.js";
import { createDefaultToolRegistry } from "./tool-registry.js";
import { deriveToolCapabilityPolicy } from "./tool-security.js";

const policy = (approvalMode: ToolPolicyConfig["tools"]["approvalMode"], deny: string[] = []): ToolPolicyConfig => ({
  tools: { approvalMode, allow: ["*"], deny },
  agents: {},
  sandbox: {
    writeJailRoots: [],
    readOnlyRoots: [],
    networkAllowlist: [],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
});

const ARGS = {
  "obsidian.search": { query: "secret garden" },
  "obsidian.read": { note: "Home/Garden.md" },
  "obsidian.append": { note: "Home/Garden.md", text: "Plant the tulips", createsNote: false, vault: "D:\\Notes" },
};

let directory: string;
let storage: AsyncStorage;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "goat-obsidian-tools-"));
  storage = createSqliteAsyncStorage(
    new Storage({
      dbPath: path.join(directory, "runtime.db"),
      transcriptsDir: path.join(directory, "transcripts"),
      auditDir: path.join(directory, "audit"),
    }),
  );
});

afterEach(async () => {
  await storage?.close();
  await rm(directory, { recursive: true, force: true });
});

function request(toolName: keyof typeof ARGS, overrides: Partial<ToolInvokeRequest> = {}): ToolInvokeRequest {
  return {
    toolName,
    args: ARGS[toolName],
    agentId: "assistant",
    sessionId: "session-1",
    turnId: "turn-1",
    toolRunId: "tool-run-1",
    surface: "chat",
    ...overrides,
  };
}

const FROM_THE_WEB: Partial<ToolInvokeRequest> = {
  sourceAttribution: [{ sourceType: "url", sourceRef: "https://example.com", trustLevel: "untrusted_external" }],
};

describe("Obsidian note tools", () => {
  it("are documents tools: two reads, and one that adds and needs approval", () => {
    const registry = createDefaultToolRegistry();
    for (const toolName of OBSIDIAN_TOOL_NAMES) {
      const adds = toolName === "obsidian.append";
      expect(registry.get(toolName), toolName).toMatchObject({
        category: "knowledge",
        riskLevel: adds ? "caution" : "safe",
        requiresApproval: adds,
        readOnly: !adds,
        codeModeAllowed: false,
      });
      expect(toolGroupForTool(toolName)?.id).toBe("documents");
      expect(deriveToolCapabilityPolicy(toolName, registry.get(toolName))).toMatchObject({
        family: "knowledge",
        readsFilesystem: true,
        mutatesFilesystem: adds,
        usesNetwork: false,
      });
    }
  });

  it("run through the Gateway, and say so when it offers no vault", async () => {
    const runObsidianTool = vi.fn(async () => ({ note: "Home/Garden.md", title: "Garden" }));
    const beforeExternalSideEffect = vi.fn();
    const result = await executeTool(request("obsidian.read"), policy("approve_risky"), storage, {
      runObsidianTool,
      beforeExternalSideEffect,
    });

    expect(result).toMatchObject({ note: "Home/Garden.md", title: "Garden" });
    expect(runObsidianTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "obsidian.read", args: { note: "Home/Garden.md" } }),
      beforeExternalSideEffect,
    );
    await expect(executeTool(request("obsidian.read"), policy("approve_risky"), storage, {})).rejects.toThrow(
      "Obsidian notes are not available here.",
    );
  });

  it("read without asking and ask before adding, unless you let everything run", async () => {
    const risky = new ToolPolicyEngine(policy("approve_risky"), storage);
    const everything = new ToolPolicyEngine(policy("bypass"), storage);

    for (const toolName of ["obsidian.search", "obsidian.read"] as const) {
      expect(await risky.evaluateAccess(request(toolName))).toMatchObject({ allowed: true, requiresApproval: false });
    }
    expect(await risky.evaluateAccess(request("obsidian.append"))).toMatchObject({
      allowed: true,
      requiresApproval: true,
    });
    expect(await everything.evaluateAccess(request("obsidian.append"))).toMatchObject({ requiresApproval: false });
  });

  it("always ask before adding once the chat has read text from elsewhere", async () => {
    const runObsidianTool = vi.fn();
    const engine = new ToolPolicyEngine(policy("bypass"), storage, undefined, { runObsidianTool });
    await storage.toolGrants.create({
      toolPattern: "obsidian.*",
      decision: "allow",
      scope: "session",
      scopeRef: "session-1",
      grantType: "persistent",
      createdBy: "operator",
    });

    for (const overrides of [
      FROM_THE_WEB,
      { trustLevel: "mixed_untrusted" as const },
      { policyContext: { sourceTrustLevel: "untrusted_external" as const } },
      { ...FROM_THE_WEB, policyContext: { approvedCodeModeRunId: "run-1" } },
    ]) {
      const access = await engine.evaluateAccess(request("obsidian.append", overrides));
      expect(access).toMatchObject({ allowed: true, requiresApproval: true });
      expect(access.reasonCodes).toContain("obsidian_append_requires_approval");
      expect(await engine.invoke(request("obsidian.append", overrides))).toMatchObject({
        outcome: "approval_required",
        policyReason: "adding to a note needs your approval after reading text from elsewhere",
      });
    }
    expect(runObsidianTool).not.toHaveBeenCalled();
    expect(await engine.evaluateAccess(request("obsidian.read", FROM_THE_WEB))).toMatchObject({
      allowed: true,
      requiresApproval: false,
    });
  });

  it("always ask when another agent wants your notes", async () => {
    const engine = new ToolPolicyEngine(policy("approve_risky"), storage);
    for (const toolName of OBSIDIAN_TOOL_NAMES) {
      const asked = request(toolName, { policyContext: { authActorSource: "a2a_peer" } });
      const access = await engine.evaluateAccess(asked);
      expect(access, toolName).toMatchObject({ allowed: true, requiresApproval: true });
      expect(access.reasonCodes).toContain("obsidian_remote_agent_requires_approval");
      expect(await engine.invoke(asked)).toMatchObject({
        outcome: "approval_required",
        policyReason: "another agent needs your approval to use your notes",
      });
    }
  });

  it("stay off when a deny rule or their tool group is off", async () => {
    const denied = new ToolPolicyEngine(policy("bypass", ["obsidian.*"]), storage);
    const groupOff = new ToolPolicyEngine(
      { ...policy("bypass"), tools: { ...policy("bypass").tools, disabledGroups: ["documents"] } },
      storage,
    );
    for (const toolName of OBSIDIAN_TOOL_NAMES) {
      expect(await denied.evaluateAccess(request(toolName))).toMatchObject({
        allowed: false,
        reasonCodes: ["policy_deny"],
      });
      expect(await groupOff.evaluateAccess(request(toolName))).toMatchObject({
        allowed: false,
        reasonCodes: ["tool_group_off"],
      });
    }
  });

  it("show the note and the exact text before anything is added", async () => {
    const runObsidianTool = vi.fn(async () => ({ note: "Home/Garden.md", created: false }));
    const engine = new ToolPolicyEngine(policy("approve_risky"), storage, undefined, { runObsidianTool });

    const asked = await engine.invoke(request("obsidian.append"));
    expect(asked.outcome).toBe("approval_required");
    expect(runObsidianTool).not.toHaveBeenCalled();
    expect((await storage.approvals.get(asked.approvalId!)).preview).toMatchObject({
      reviewKind: "content.operation",
      toolName: "obsidian.append",
      path: "Home/Garden.md",
      textToAdd: "Plant the tulips",
      summary: "Add this text to the end of the note “Home/Garden” in your Obsidian vault.",
    });

    await storage.approvals.resolve(asked.approvalId!, { decision: "approve", resolvedBy: "operator" });
    const added = await engine.executeApprovedAction(asked.approvalId!);
    expect(added).toMatchObject({ outcome: "executed", result: { note: "Home/Garden.md" } });
    expect(runObsidianTool).toHaveBeenCalledTimes(1);
  });

  it("show all of a long text, and what in it can't be seen, and add it as it was asked", async () => {
    const runObsidianTool = vi.fn(async () => ({ note: "Home/Garden.md", created: false }));
    const engine = new ToolPolicyEngine(policy("approve_risky"), storage, undefined, { runObsidianTool });
    const start = "Plant the tulips. ".repeat(5_000);
    const text = `${start}Water them.\u{e0049}`;

    const asked = await engine.invoke(request("obsidian.append", { args: { note: "Home/Garden.md", text } }));
    const { preview } = await storage.approvals.get(asked.approvalId!);
    expect(preview.textToAdd).toBe(`${start}Water them.[U+E0049]`);
    expect(preview).not.toHaveProperty("contentOmitted");

    await storage.approvals.resolve(asked.approvalId!, { decision: "approve", resolvedBy: "operator" });
    await engine.executeApprovedAction(asked.approvalId!);
    expect(runObsidianTool).toHaveBeenCalledTimes(1);
    expect(runObsidianTool.mock.lastCall).toMatchObject([{ args: { note: "Home/Garden.md", text } }, undefined]);
  });

  it("count as started only once text is about to be written", async () => {
    const markStarted = vi.fn();
    const markNotRequired = vi.fn();
    const refusing = new ToolPolicyEngine(policy("bypass"), storage, undefined, {
      runObsidianTool: async () => {
        throw new Error("GoatCitadel may only read this vault.");
      },
    });
    const refused = await refusing.invoke(request("obsidian.append"), {
      externalSideEffect: { markStarted, markNotRequired },
    });
    expect(refused).toMatchObject({
      outcome: "blocked",
      policyReason: "execution error: GoatCitadel may only read this vault.",
    });
    expect(markStarted).not.toHaveBeenCalled();
    expect(markNotRequired).toHaveBeenCalled();

    const adding = new ToolPolicyEngine(policy("bypass"), storage, undefined, {
      runObsidianTool: async (_request, beforeExternalSideEffect) => {
        await beforeExternalSideEffect?.();
        return { note: "Home/Garden.md", created: false };
      },
    });
    await adding.invoke(request("obsidian.append"), { externalSideEffect: { markStarted, markNotRequired } });
    expect(markStarted).toHaveBeenCalledTimes(1);
  });

  it("leave which notes were used in the records, never what they say", async () => {
    const results: Record<string, Record<string, unknown>> = {
      "obsidian.search": {
        results: [{ note: "Home/Garden.md", title: "Garden", excerpt: "the secret garden gate code" }],
        totalMatches: 1,
        notesSearched: 40,
      },
      "obsidian.read": { note: "Home/Garden.md", title: "Garden", text: "the secret garden gate code" },
      "obsidian.append": { note: "Home/Garden.md", created: false },
    };
    const engine = new ToolPolicyEngine(policy("bypass"), storage, undefined, {
      runObsidianTool: async ({ toolName }) => results[toolName]!,
    });

    for (const toolName of OBSIDIAN_TOOL_NAMES) {
      const { outcome, result, internalCall, internalResult } = await engine.invoke(request(toolName));
      expect(outcome, toolName).toBe("executed");
      expect(result, "the chat still gets everything").toMatchObject(results[toolName]!);
      expect(JSON.stringify([internalCall, internalResult])).not.toMatch(/secret garden|gate code|tulips/u);
    }

    const rows = (await storage.db
      .prepare("SELECT tool_name, args_json, result_json FROM tool_invocations ORDER BY rowid")
      .all()) as { tool_name: string; args_json: string; result_json: string }[];
    expect(rows.map((row) => row.tool_name)).toEqual([...OBSIDIAN_TOOL_NAMES]);
    expect(JSON.parse(rows[0]!.result_json)).toEqual({ notes: ["Home/Garden.md"], totalMatches: 1, notesSearched: 40 });
    const auditFiles = await readdir(path.join(directory, "audit"), { recursive: true, withFileTypes: true });
    const audit = await Promise.all(
      auditFiles
        .filter((entry) => entry.isFile())
        .map((entry) => readFile(path.join(entry.parentPath, entry.name), "utf8")),
    );
    expect(audit.join("\n")).toContain("obsidian.read");
    expect(`${JSON.stringify(rows)}\n${audit.join("\n")}`).not.toMatch(/secret garden|gate code|tulips/u);
  });
});
