import { describe, expect, it } from "vitest";
import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { readWorkResults, type WorkResult } from "./chat-finished-work-results.js";

let count = 0;
function run(
  toolName: string,
  args: Record<string, unknown>,
  result: Record<string, unknown> | undefined,
  extra: Partial<ChatToolRunRecord> = {},
): ChatToolRunRecord {
  count += 1;
  return {
    toolRunId: `run-${count}`,
    turnId: "turn-1",
    sessionId: "session-1",
    toolName,
    status: "executed",
    startedAt: "2026-12-26T00:00:00.000Z",
    finishedAt: "2026-12-26T00:00:01.000Z",
    args,
    ...(result ? { result } : {}),
    ...extra,
  };
}
const read = (record: ChatToolRunRecord): WorkResult => readWorkResults([record])[0]!;
const shell = (command: string, exitCode: number | undefined, extra: Record<string, unknown> = {}) =>
  run("shell.exec", { command }, { command, ...(exitCode === undefined ? {} : { exitCode }), ...extra });

const refusedFolder = (reasonCode: string) =>
  run(
    "tests.run",
    { cwd: "C:/shop" },
    { workspacePathBridge: { status: "blocked", reasonCode } },
    { status: "blocked" },
  );
/** As the policy engine records a project script that ended with an error, or was cut off (-1). */
const failedTool = (toolName: string, exitCode: number) =>
  run(toolName, {}, undefined, {
    status: "failed",
    error: `execution error: Command failed with exit code ${exitCode}\nstdout: 2 passed, 1 failed`,
  });
const helpers = (status: string, ...results: Record<string, unknown>[]) => run("agent.fanout", {}, { status, results });
const FOUND = { status: "completed", output: "The pump failed." };
const ALREADY_WRITTEN =
  "execution error: fs.write made no changes to a.ts. The target already contains identical content; inspect the file or provide a concrete changed edit.";

describe("how a recorded result ended", () => {
  it.each([
    ["a file change", run("fs.patch", { path: "a.ts" }, { path: "a.ts" }), "worked"],
    ["a command that failed", shell("node a.js", 2), "failed"],
    ["a tool that failed", run("fs.read", {}, undefined, { status: "failed", error: "ENOENT" }), "failed"],
    ["a page that refused", run("http.get", { url: "https://a.example" }, { status: 403, body: "no" }), "failed"],
    ["a rule", run("shell.exec", {}, undefined, { status: "blocked", error: "Not allowed" }), "blocked"],
    ["a folder that couldn't be read", refusedFolder("canonicalization_failed"), "failed"],
    ["a folder outside the workspace", refusedFolder("outside_jail"), "blocked"],
    ["a folder behind a link that leads outside", refusedFolder("symlink_escape"), "blocked"],
    [
      "a file that already had that content",
      run("fs.write", { path: "a.ts" }, undefined, { status: "failed", error: ALREADY_WRITTEN }),
      "worked",
    ],
    [
      "a refused approval",
      run("shell.exec", {}, { approvalOutcome: "denied" }, { status: "blocked", error: "Denied by the operator." }),
      "refused",
    ],
    ["a call still running", run("shell.exec", {}, undefined, { status: "started" }), "unfinished"],
    ["helpers still working", run("agent.fanout", {}, { status: "started", helpers: [{ index: 0 }] }), "unfinished"],
    ["a waiting approval", run("fs.write", {}, undefined, { status: "approval_required" }), "unfinished"],
    ["helpers that all failed", helpers("failed", { status: "failed", error: "No access" }), "failed"],
    ["helpers that were cancelled", helpers("cancelled", { status: "cancelled" }), "failed"],
    ["helpers that a rule stopped", helpers("blocked"), "blocked"],
    ["helpers of which only some finished", helpers("partial", { status: "failed" }, FOUND), "partly"],
    ["helpers that finished", helpers("completed", FOUND), "worked"],
  ])("%s", (_name, record, outcome) => {
    expect(read(record).outcome).toBe(outcome);
  });

  it.each([
    ["a search that found nothing", shell("rg -n recieve", 1), "worked"],
    ["a search that can't read its folder", shell("rg -n recieve", 2), "failed"],
    ["a search after a look at the folder", shell('bash -c "cd app && rg -n recieve"', 1), "worked"],
    ["texts that differ", shell("git diff --exit-code", 1, { stdout: "+ a" }), "worked"],
    ["an audit that found something", shell("npm audit --json", 1, { stdout: '{"vulnerabilities":{}}' }), "worked"],
    ["an audit that said nothing", shell("npm audit --json", 1), "failed"],
    // The message says that another part of the script failed.
    ["a missing folder", shell('bash -c "cd app && rg -n recieve"', 1, { stderr: "cd: app: No such file" }), "failed"],
    ["a failing test run", shell("pnpm test", 1), "failed"],
  ])("takes exit code 1 for an answer only where it is one: %s", (_name, record, outcome) => {
    expect(read(record).outcome).toBe(outcome);
  });

  it("calls an outside change uncertain when nobody can say whether it went through", () => {
    const evidence = (reason: "dispatch_may_have_occurred" | "interrupted_after_possible_dispatch") => ({
      status: "failed" as const,
      effectOutcomeKind: "uncertain" as const,
      effectEvidence: {
        version: "goatcitadel.tool-effect.v1" as const,
        outcomeKind: "uncertain" as const,
        reason,
        refs: [],
      },
    });
    for (const outside of ["http.post", "gmail.send", "mcp.invoke", "mesh:laptop/print", "plugin:shop/order"]) {
      expect(read(run(outside, {}, undefined, evidence("dispatch_may_have_occurred"))).outcome).toBe("uncertain");
    }
    expect(read(run("shell.exec", {}, undefined, evidence("interrupted_after_possible_dispatch"))).outcome).toBe(
      "uncertain",
    );
    expect(read(run("http.post", {}, { externalOutcome: "unknown_after_send" })).outcome).toBe("uncertain");
    // Nothing outside this computer can have changed, so these simply failed.
    for (const local of ["browser.navigate", "tests.run", "shell.exec", "fs.patch"]) {
      expect(read(run(local, {}, undefined, evidence("dispatch_may_have_occurred"))).outcome).toBe("failed");
    }
  });

  it("calls an addition to a note uncertain only when the text may already be in it", () => {
    const failed = (effectOutcomeKind: "none" | "uncertain") =>
      run("obsidian.append", { note: "Projects/Ideas.md", text: "Tulips" }, undefined, {
        status: "failed",
        error: "It didn't work.",
        effectOutcomeKind,
      });
    expect(read(failed("uncertain")).outcome).toBe("uncertain");
    expect(read(failed("none")).outcome).toBe("failed");
  });
});

describe("checks", () => {
  it("reads whether a check passed from its exit code", () => {
    expect(read(shell("pnpm test", 0)).check).toMatchObject({ kinds: ["tests"], passed: true });
    expect(read(shell("pnpm lint", 1)).check).toMatchObject({ kinds: ["lint"], passed: false });
    expect(read(run("tests.run", { filter: "shop" }, { exitCode: 0 })).check).toEqual({
      kinds: ["tests"],
      passed: true,
      scope: ["shop"],
    });
    expect(read(run("build.run", {}, { exitCode: 0 })).check).toMatchObject({ kinds: ["build"], passed: true });
    expect(read(failedTool("lint.run", 1)).check).toMatchObject({ kinds: ["lint"], passed: false });
  });

  it("does not take a check that never ran or was cut off for a result", () => {
    expect(read(run("tests.run", {}, undefined, { status: "failed", error: "No test script" })).check).toBeUndefined();
    expect(read(shell("pnpm test", undefined, {})).check?.passed).toBeUndefined();
    expect(read(shell("pnpm test", -1)).check?.passed).toBeUndefined();
    expect(read(failedTool("tests.run", -1)).check).toMatchObject({ kinds: ["tests"], passed: undefined });
    expect(read(run("shell.exec", { command: "pnpm test" }, undefined, { status: "blocked" })).check).toBeUndefined();
    expect(read({ ...shell("pnpm test", 0), reused: true }).check).toBeUndefined();
  });

  it.each([
    ["Tests  42 passed (42)", true],
    ["Tests  1 failed | 41 passed (42)", false],
    ["\u001b[32m5 passed\u001b[0m, 0 failed", true],
    ["still going", undefined],
  ])("reads the printed outcome when the script hides the exit code: %s", (stdout, passed) => {
    const check = read(shell('bash -c "pnpm test | tail -5"', 0, { stdout })).check;
    expect(check?.passed).toBe(passed);
  });

  it("reads a background command only when it has ended", () => {
    const background = (result: Record<string, unknown>) =>
      read(run("shell.background_output", { outputId: "out-1" }, { command: "pnpm test", ...result })).check;
    expect(background({ running: true })).toBeUndefined();
    expect(background({ running: false, exitCode: 0 })).toMatchObject({ kinds: ["tests"], passed: true });
    expect(read(run("shell.exec_background", { command: "pnpm test" }, { pid: 1 })).check).toBeUndefined();
  });

  it("keeps the folder a check ran in", () => {
    expect(read(run("shell.exec", { command: "pnpm test", cwd: "apps/shop" }, { exitCode: 0 })).check?.scope).toEqual([
      "in apps/shop",
    ]);
  });
});

describe("changes", () => {
  it("counts no change for a file that already had the content", () => {
    const again = run("fs.write", { path: "a.ts" }, undefined, { status: "failed", error: ALREADY_WRITTEN });
    expect(read(again)).toMatchObject({ changes: "none", onlyLooks: false });
  });

  it.each([
    [run("fs.patch", { path: "src/a.ts" }, { path: "src/a.ts" }), "files"],
    [run("fs.write", { path: "CHANGELOG.md" }, { path: "CHANGELOG.md" }), "documents"],
    [run("fs.move", { from: "a.md", to: "b.ts" }, {}), "files"],
    [run("git.branch.switch", {}, {}), "files"],
    [run("documents.create", { title: "Report" }, { path: "report.docx" }), "documents"],
    [run("obsidian.append", { note: "Ideas", text: "Tulips" }, { note: "Ideas.md", created: true }), "documents"],
    [run("code_mode.request", {}, { ok: true }), "maybe"],
    [run("mcp.drive.create_file", { title: "pricing.csv" }, { output: { id: "1" } }), "maybe"],
    [run("mcp.drive.read_file", { id: "1" }, { output: { text: "x" } }), "none"],
    [run("fs.read", { path: "src/a.ts" }, { content: "x" }), "none"],
    [run("fs.patch", { path: "src/a.ts" }, undefined, { status: "failed" }), "none"],
    [run("fs.patch", { path: "src/a.ts" }, undefined, { status: "blocked" }), "none"],
    [shell("git merge topic", 1), "files"],
    [shell("node seed.js", 0), "maybe"],
  ])("%#", (record, changes) => {
    expect(read(record).changes).toBe(changes);
  });

  it("knows what only looked something up", () => {
    const looks = (record: ChatToolRunRecord) => read(record).onlyLooks;
    expect(looks(run("fs.read", {}, { content: "x" }))).toBe(true);
    expect(looks(run("browser.navigate", {}, { text: "x" }))).toBe(true);
    expect(looks(shell("git status", 0))).toBe(true);
    expect(looks(shell("pnpm test", 0))).toBe(true);
    expect(looks(shell("git commit -m x", 0))).toBe(false);
    expect(looks(shell("pnpm build", 0))).toBe(false);
    expect(looks(run("fs.patch", {}, {}))).toBe(false);
    expect(looks(run("mcp.invoke", {}, {}))).toBe(false);
    expect(looks(run("mcp.drive.create_file", {}, {}))).toBe(false);
    expect(looks(run("mcp.drive.list_files", {}, {}))).toBe(true);
    expect(looks(run("obsidian.read", {}, { text: "x" }))).toBe(true);
    expect(looks(run("obsidian.append", {}, {}))).toBe(false);
  });

  it("marks a command that nothing here knows", () => {
    const unknown = (record: ChatToolRunRecord) => read(record).unknownCommand;
    expect(unknown(shell("./scripts/check-all.sh", 0))).toBe(true);
    expect(unknown(run("shell.background_output", {}, { command: "make verify", running: false, exitCode: 0 }))).toBe(
      true,
    );
    for (const known of ["pnpm test", "git commit -m x", "ls", "rm a.ts", "pnpm install"]) {
      expect(unknown(shell(known, 0))).toBe(false);
    }
    expect(unknown(run("code_mode.request", {}, { ok: true }))).toBe(false);
  });
});

describe("opened sources", () => {
  it.each([
    [run("browser.navigate", { url: "https://a.example" }, { url: "https://a.example", text: "Release notes" }), true],
    [run("http.get", { url: "https://a.example" }, { status: 200, bodySnippet: "Release notes" }), true],
    [run("fs.read", { path: "docs/a.md" }, { path: "docs/a.md", content: "Text" }), true],
    [run("docs.search", { query: "x" }, { items: [{ text: "A passage" }] }), true],
    [run("obsidian.read", { note: "Ideas.md" }, { note: "Ideas.md", text: "Tulips" }), true],
    [run("obsidian.read", { note: "Ideas.md" }, { note: "Ideas.md", text: "" }), false],
    [run("obsidian.search", { query: "tulips" }, { results: [{ note: "Ideas.md", excerpt: "Tulips" }] }), false],
    [helpers("completed", FOUND), true],
    [helpers("partial", { status: "failed" }, FOUND), true],
    [helpers("completed", { status: "completed", output: "" }), false],
    [helpers("failed", { status: "failed", error: "No access" }), false],
    [run("mcp.firecrawl.firecrawl_scrape", { url: "https://a.example" }, { output: { markdown: "Pricing" } }), true],
    [run("mcp.firecrawl.firecrawl_scrape", { url: "https://a.example" }, { output: {} }), false],
    [shell("cat docs/a.md", 0, { stdout: "Text" }), true],
    [shell("cat docs/a.md", 0, { stdout: "" }), false],
    [shell("cat docs/a.md", 1, { stdout: "Text" }), false],
    [shell("ls docs", 0, { stdout: "a.md" }), false],
    [run("browser.search", { query: "x" }, { results: [{ snippet: "x" }] }), false],
    [run("code.search", { query: "x" }, { matches: ["a.ts"] }), false],
    [run("docs.search", { query: "x" }, { items: [] }), false],
    [run("browser.navigate", { url: "https://a.example" }, { text: "Access denied" }), false],
    [run("browser.navigate", { url: "https://a.example" }, { status: 404, text: "Not found" }), false],
    [run("browser.navigate", { url: "https://a.example" }, { text: "" }), false],
    [run("browser.navigate", { url: "https://a.example" }, undefined, { status: "failed" }), false],
  ])("%#", (record, opened) => {
    expect(read(record).openedSource).toBe(opened);
  });
});

it("names the results in the order they came", () => {
  expect(readWorkResults([shell("git status", 0), shell("pnpm test", 0)]).map((result) => result.name)).toEqual([
    "r1",
    "r2",
  ]);
});
