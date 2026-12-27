import { summarizeFirecrawlSearchFallback } from "./ChatFirecrawlFallbackNotice";
import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import {
  isAwaitingApprovedReceipt,
  mayChangeThingsOnRetry,
  summarizeTurnToolRuns,
  toolRunTarget,
} from "./chat-tool-run-summary";
import { summarizeShellCommand } from "./summarize-shell-command";
import {
  countLineChanges,
  countUnifiedDiffChanges,
  toolRunDuration,
  toolRunLineChanges,
} from "./chat-tool-run-change-stats";

const run = (toolName: string, args: Record<string, unknown> = {}, status: ChatToolRunRecord["status"] = "executed") =>
  ({
    toolRunId: `${toolName}-${JSON.stringify(args)}`,
    turnId: "t",
    sessionId: "s",
    toolName,
    status,
    args,
    startedAt: "2026-10-28T00:00:00.000Z",
    finishedAt: "2026-10-28T00:00:02.000Z",
  }) as ChatToolRunRecord;

describe("summarizeFirecrawlSearchFallback", () => {
  const firecrawlFailed = { requestedBackend: "firecrawl", backend: "native", fallbackUsed: true };
  const exhausted =
    "execution error: browser.search failed: duckduckgo: fetch failed | bing: fetch failed | google: fetch failed";
  const outageNotice = "Firecrawl was unavailable. The backup search engines couldn’t complete the search.";

  it("names the backup search engine from an executed call", () => {
    const search = { ...run("browser.search"), result: { ...firecrawlFailed, engine: "duckduckgo" } };
    expect(summarizeFirecrawlSearchFallback([search])).toBe(
      "Firecrawl was unavailable. Used DuckDuckGo for web search.",
    );
  });

  it("combines executed search steps and ignores skipped steps, page reads, and duplicate engines", () => {
    const duck = { ...firecrawlFailed, engine: "duckduckgo" };
    const bing = { ...firecrawlFailed, engine: "bing" };
    const batch = {
      ...run("chat.tool_batch"),
      result: {
        steps: [
          { toolName: "browser.search", outcome: "executed", result: duck },
          { toolName: "browser.search", outcome: "executed", result: bing },
          { toolName: "browser.search", outcome: "executed", result: duck },
          { toolName: "browser.search", outcome: "skipped", result: { ...firecrawlFailed, engine: "google" } },
          { toolName: "browser.navigate", outcome: "executed", result: { ...firecrawlFailed, engine: "google" } },
        ],
      },
    };
    expect(summarizeFirecrawlSearchFallback([batch])).toBe(
      "Firecrawl was unavailable. Used DuckDuckGo and Bing for web search.",
    );
  });

  it.each([
    [["no_results"], "Firecrawl found no results. Used DuckDuckGo for web search."],
    [
      ["no_results", "paused"],
      "Firecrawl was paused for 2 minutes after two searches without results. Used DuckDuckGo for web search.",
    ],
    [["paused", "unavailable"], "Firecrawl was unavailable. Used DuckDuckGo for web search."],
    [["something else"], "Firecrawl was unavailable. Used DuckDuckGo for web search."],
  ])("says why the backup was used (%j)", (causes, expected) => {
    const searches = causes.map((fallbackCause) => ({
      ...run("browser.search"),
      result: { ...firecrawlFailed, engine: "duckduckgo", fallbackCause },
    }));
    expect(summarizeFirecrawlSearchFallback(searches)).toBe(expected);
  });

  it("omits the notice when the search did not run or never fell back from Firecrawl", () => {
    expect(
      summarizeFirecrawlSearchFallback([
        { ...run("browser.search", {}, "approval_required"), result: firecrawlFailed },
        { ...run("browser.search"), result: { backend: "firecrawl", fallbackUsed: false } },
        { ...run("browser.search"), result: { backend: "native", fallbackUsed: true, engine: "bing" } },
      ]),
    ).toBeUndefined();
  });

  it("reports the backup without showing a raw backend name or error", () => {
    const search = {
      ...run("browser.search"),
      result: { ...firecrawlFailed, engine: "unknown", fallbackReason: "private error" },
    };
    expect(summarizeFirecrawlSearchFallback([search])).toBe("Firecrawl was unavailable. Used backup web search.");
  });

  it("explains an exhausted Firecrawl search inside a combined approval", () => {
    const batch = {
      ...run("chat.tool_batch", { steps: [{ toolName: "browser.search", args: { backend: "firecrawl" } }] }, "blocked"),
      result: { steps: [{ toolName: "browser.search", outcome: "blocked", policyReason: exhausted }] },
    };
    expect(summarizeFirecrawlSearchFallback([batch])).toBe(outageNotice);
  });

  it("explains an exhausted standalone Firecrawl search", () => {
    const search = { ...run("browser.search", { backend: "firecrawl" }, "failed"), error: exhausted };
    expect(summarizeFirecrawlSearchFallback([search])).toBe(outageNotice);
  });

  it.each([{ backend: "native" }, { backend: "firecrawl", firecrawlFallbackToNative: false }, {}])(
    "requires recorded Firecrawl fallback for an exhausted search (%j)",
    (args) => {
      const search = { ...run("browser.search", args, "failed"), error: exhausted };
      expect(summarizeFirecrawlSearchFallback([search])).toBeUndefined();
    },
  );

  it("keeps unrelated failures and a recovered search distinct from a total outage", () => {
    const blocked = run("browser.search", { backend: "firecrawl" }, "blocked");
    expect(summarizeFirecrawlSearchFallback([{ ...blocked, error: "Tool group switched off" }])).toBeUndefined();
    const recovered = { ...run("browser.search"), result: { ...firecrawlFailed, engine: "bing" } };
    expect(summarizeFirecrawlSearchFallback([{ ...blocked, error: exhausted }, recovered])).toBe(
      "Firecrawl was unavailable. Used Bing for web search.",
    );
  });
});

describe("summarizeShellCommand", () => {
  it.each([
    ["cd app && FOO=1 pnpm test 2>&1 | tail -20", "pnpm test"],
    ['pnpm lint; echo "lint_exit=$?"', "pnpm lint"],
    ["cd app && pnpm lint && pnpm test && pnpm build", "pnpm lint + 2 commands"],
    ["git status", "git status"],
    ['grep -n "a && b" file.txt', 'grep -n "a && b" file.txt'],
  ])("reads %j as %j", (command, expected) => {
    expect(summarizeShellCommand(command)).toBe(expected);
  });
});

describe("toolRunTarget", () => {
  it("names a file, a command, a query and a host", () => {
    expect(toolRunTarget(run("fs.patch", { path: "C:\\repo\\src\\hero.css" }))?.label).toBe("hero.css");
    expect(toolRunTarget(run("fs.move", { from: "src/a.ts", to: "src/b.ts" }))?.label).toBe("a.ts");
    expect(toolRunTarget(run("shell.exec", { command: "cd app && pnpm test | tail -5" }))).toEqual({
      label: "pnpm test",
      full: "cd app && pnpm test | tail -5",
      kind: "command",
    });
    expect(toolRunTarget(run("browser.search", { query: "goat cheese" }))?.label).toBe("“goat cheese”");
    expect(toolRunTarget(run("browser.navigate", { url: "https://example.com/docs?x=1" }))?.label).toBe("example.com");
  });

  it("names nothing it cannot read safely", () => {
    expect(toolRunTarget(run("browser.navigate", { url: "javascript:alert(1)" }))).toBeUndefined();
    expect(toolRunTarget(run("tests.run"))).toBeUndefined();
    expect(toolRunTarget(run("fs.read", { path: 42 }))).toBeUndefined();
  });
});

const approvedUncertain = {
  ...run("documents.create"),
  approvalId: "approval-1",
  effectOutcomeKind: "uncertain",
  effectEvidence: {
    version: "goatcitadel.tool-effect.v1",
    outcomeKind: "uncertain",
    reason: "completed_without_canonical_effect_receipt",
    refs: [],
  },
} as unknown as ChatToolRunRecord;

describe("summarizeTurnToolRuns", () => {
  it("reads an approved call whose receipt is still due as in progress while the turn runs (U-CH-047)", () => {
    expect(summarizeTurnToolRuns([approvedUncertain], true)).toMatch(/^Creating 1 document/);
    expect(isAwaitingApprovedReceipt(approvedUncertain, true)).toBe(true);
  });

  it("shows the recorded uncertain outcome once the turn is no longer running (U-CH-047)", () => {
    expect(summarizeTurnToolRuns([approvedUncertain], false)).toMatch(/^May have created 1 document/);
    expect(isAwaitingApprovedReceipt(approvedUncertain, false)).toBe(false);
  });

  it("keeps a different uncertain reason, or a call nobody approved, uncertain while the turn runs", () => {
    const otherReason = {
      ...approvedUncertain,
      effectEvidence: { ...approvedUncertain.effectEvidence, reason: "dispatch_interrupted" },
    } as unknown as ChatToolRunRecord;
    const unapproved = { ...approvedUncertain, approvalId: undefined } as ChatToolRunRecord;
    expect(isAwaitingApprovedReceipt(otherReason, true)).toBe(false);
    expect(isAwaitingApprovedReceipt(unapproved, true)).toBe(false);
  });

  it("names a single target and counts the rest, in a fixed order", () => {
    const runs = [
      run("shell.exec", { command: "pnpm test" }),
      run("fs.read", { path: "a.ts" }),
      run("fs.read", { path: "b.ts" }),
      run("fs.patch", { path: "src/hero.css" }),
      run("shell.exec", { command: "pnpm lint" }, "failed"),
    ];
    expect(summarizeTurnToolRuns(runs, false)).toBe(
      "Changed hero.css, explored 2 files, ran 1 command, tried to run pnpm lint",
    );
  });

  it("reads background output as output, never as a page", () => {
    const checks = [run("shell.background_output", { pid: 1 }), run("shell.background_output", { pid: 2 })];
    expect(summarizeTurnToolRuns([checks[0]!], false)).toBe("Read 1 command output");
    expect(summarizeTurnToolRuns(checks, false)).toBe("Read 2 command outputs");
  });

  it("reads a tool lookup as a looked-up tool, never as a page", () => {
    expect(summarizeTurnToolRuns([run("capabilities.describe", { toolId: "session.history" })], false)).toBe(
      "Looked up session.history",
    );
    const mixed = [
      run("browser.navigate", { url: "https://example.com/a" }),
      run("capabilities.describe", { toolId: "session.history" }),
      run("capabilities.describe", { toolId: "memory.search" }),
    ];
    expect(summarizeTurnToolRuns(mixed, false)).toBe("Read example.com, looked up 2 tools");
  });

  it("names the notes that were searched, read and added to", () => {
    const add = run("obsidian.append", { note: "Home/Garden plan.md", text: "Plant the tulips" });
    const read = run("obsidian.read", { note: "Shopping" });
    expect(summarizeTurnToolRuns([run("obsidian.search", { query: "tulips" }), read, add], false)).toBe(
      "Added to “Garden plan”, searched “tulips”, read “Shopping”",
    );
    expect(toolRunTarget(add)).toEqual({ label: "“Garden plan”", full: "Home/Garden plan.md", kind: "file" });
    expect(summarizeTurnToolRuns([read, { ...read, toolRunId: "other" }], false)).toBe("Read 2 notes");
    expect(summarizeTurnToolRuns([{ ...add, status: "approval_required" }], false)).toBe(
      "Awaiting approval to add to “Garden plan”",
    );
    expect(summarizeTurnToolRuns([{ ...add, effectOutcomeKind: "uncertain" }], false)).toBe(
      "May have added to “Garden plan”",
    );
    expect(summarizeTurnToolRuns([{ ...add, status: "blocked" }], false)).toBe("Tried to add to “Garden plan”");
  });

  it("speaks in the present tense for the call in progress", () => {
    const runs = [run("fs.read", { path: "a.ts" }), run("shell.exec", { command: "cd x && pnpm build" }, "started")];
    expect(summarizeTurnToolRuns(runs, true)).toBe("Explored a.ts, running pnpm build");
  });

  it("never describes a call that did not run as done", () => {
    expect(summarizeTurnToolRuns([run("fs.delete", { path: "important.txt" }, "blocked")], false)).toBe(
      "Tried to change important.txt",
    );
    expect(summarizeTurnToolRuns([run("slack.send", {}, "approval_required")], false)).toBe(
      "Awaiting approval to send 1 message",
    );
    // Recorded effect truth wins over status for calls whose point is an outside effect.
    expect(
      summarizeTurnToolRuns([{ ...run("slack.send", {}), effectOutcomeKind: "uncertain" } as ChatToolRunRecord], false),
    ).toBe("May have sent 1 message");
    expect(
      summarizeTurnToolRuns(
        [{ ...run("fs.delete", { path: "x.txt" }, "failed"), effectOutcomeKind: "uncertain" } as ChatToolRunRecord],
        false,
      ),
    ).toBe("May have changed x.txt");
    expect(
      summarizeTurnToolRuns(
        [{ ...run("fs.patch", { path: "a.css" }), effectOutcomeKind: "none" } as ChatToolRunRecord],
        false,
      ),
    ).toBe("Tried to change a.css");
    // A call a settled turn left unfinished did not happen either.
    expect(summarizeTurnToolRuns([run("fs.patch", { path: "a.css" }, "started")], false)).toBe("Tried to change a.css");
    // A Code Mode request settles as executed even when its code failed; its result says so.
    expect(
      summarizeTurnToolRuns(
        [
          {
            ...run("code_mode.request"),
            result: { status: "failed", error: "Code Mode is off." },
          } as ChatToolRunRecord,
        ],
        false,
      ),
    ).toBe("Tried to use 1 tool");
  });
});

describe("tool run change stats", () => {
  it("counts changed lines between old and new text", () => {
    expect(countLineChanges("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual({ added: 2, removed: 1 });
    expect(countLineChanges("", "one\ntwo")).toEqual({ added: 2, removed: 0 });
  });

  it("counts a unified diff without its file headers", () => {
    expect(countUnifiedDiffChanges("--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-old\n+new\n+more\n same")).toEqual({
      added: 2,
      removed: 1,
    });
  });

  it("counts hunk lines that look like file headers, across several hunks", () => {
    const diff = [
      "--- a/notes.md",
      "+++ b/notes.md",
      "@@ -1,2 +1,2 @@",
      "--- old note",
      "+++ new note",
      " kept",
      "@@ -9 +9,0 @@",
      "-gone",
      "\\ No newline at end of file",
    ].join("\n");
    expect(countUnifiedDiffChanges(diff)).toEqual({ added: 1, removed: 2 });
  });

  it("reports changes only for an edit that ran", () => {
    const patch = { path: "x.css", oldText: "a {}\n", newText: "a { color: red; }\nb {}\n" };
    expect(toolRunLineChanges(run("fs.patch", patch))).toEqual({ added: 2, removed: 1 });
    expect(toolRunLineChanges(run("fs.patch", patch, "failed"))).toBeUndefined();
    expect(toolRunLineChanges(run("fs.read", { path: "x.css" }))).toBeUndefined();
  });

  it("formats a finished call's duration and nothing for an unfinished one", () => {
    expect(toolRunDuration(run("fs.read"))).toBe("2 s");
    expect(toolRunDuration(run("fs.read", {}, "failed"))).toBe("2 s");
    expect(toolRunDuration({ status: "executed", startedAt: "2026-10-28T00:00:00.000Z" })).toBeUndefined();
  });

  it("shows no duration for a call that waited on approval or has not run", () => {
    // Waiting: the recorded finish is the pause, not the work.
    expect(toolRunDuration({ ...run("fs.write", {}, "approval_required"), approvalId: "a-1" })).toBeUndefined();
    // Approved and run: the span includes the wait for the operator.
    expect(toolRunDuration({ ...run("fs.write"), approvalId: "a-1" })).toBeUndefined();
    expect(toolRunDuration(run("fs.delete", {}, "blocked"))).toBeUndefined();
  });
});

describe("mayChangeThingsOnRetry", () => {
  const withEffect = (toolName: string, extra: Record<string, unknown>) =>
    ({ ...run(toolName), ...extra }) as ChatToolRunRecord;

  it("is false for an executed read with no recorded potential, true for a write with none", () => {
    expect(mayChangeThingsOnRetry(run("fs.read"))).toBe(false);
    expect(mayChangeThingsOnRetry(run("fs.write"))).toBe(true);
    expect(mayChangeThingsOnRetry(run("some.unknown_tool"))).toBe(true);
  });

  it("trusts a recorded potential, and a concrete or uncertain outcome beats it", () => {
    expect(mayChangeThingsOnRetry(withEffect("fs.write", { effectPotential: "none" }))).toBe(false);
    expect(mayChangeThingsOnRetry(withEffect("fs.read", { effectPotential: "unknown" }))).toBe(true);
    expect(
      mayChangeThingsOnRetry(withEffect("fs.read", { effectPotential: "none", effectOutcomeKind: "concrete" })),
    ).toBe(true);
    expect(
      mayChangeThingsOnRetry(withEffect("fs.read", { effectPotential: "none", effectOutcomeKind: "uncertain" })),
    ).toBe(true);
  });
});
