// Advisory only. Do not retry checks, write to the ledger, or echo log excerpts into CI.
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { actions, jobLog, loadAttempts, readEvidence, resolveCompletedRun } from "./ci-attempt-evidence.mjs";
import { DEFAULT_WORKFLOW, normalizeSignatureText, parseJobLane } from "./ci-signature-tripwire.mjs";

function artifactName(workflow, job) {
  if (workflow === DEFAULT_WORKFLOW) {
    const lane = parseJobLane(job);
    if (lane) return "verification-release-proof-" + lane + "-artifacts";
  }
  if (workflow === "Verification Fast") {
    const slice = /^Tests \(([a-z0-9-]+)\)$/u.exec(job)?.[1];
    if (slice) return "verification-fast-part-tests-" + slice;
    if (job === "Checks") return "verification-fast-part-checks";
    if (job === "fast") return "verification-fast-artifacts";
  }
  if (workflow === "Verification UX Budgets Nightly" && job === "ux-budgets") {
    return "verification-ux-budgets-nightly-artifacts";
  }
}

function reasonFor(text) {
  if (
    /ERR_PNPM_FETCH_403|(?:packages\.|registry\.|apt-get|archive\.ubuntu)[^\n]{0,240}403|403 Forbidden[^\n]{0,120}(?:packages\.|archive\.ubuntu)/iu.test(
      text,
    )
  )
    return "package access denied";
  if (
    /toomanyrequests:|docker(?:\.io)?[^\n]{0,200}(?:429|rate limit)|failed to fetch anonymous token[^\n]{0,200}429/iu.test(
      text,
    )
  )
    return "registry throttling";
  if (
    /missing[_ ]baseline|baseline (?:image )?(?:is )?(?:missing|not found)|no visual baseline|visual baseline coverage[^\n]{0,120}missing:/iu.test(
      text,
    )
  )
    return "missing baseline";
  if (/launch managed Chrome[^\n]{0,160}(?:timed out|did not finish)/iu.test(text)) return "Chrome startup timeout";
  if (/canary launch timed out/iu.test(text)) return "canary launch timeout";
  if (/Hook timed out/iu.test(text)) return "hook timeout";
  if (/Test timed out/iu.test(text)) return "test timeout";
  if (/timed out|timeout \d+ms exceeded|did not finish within/iu.test(text)) return "timeout";
  if (
    /error TS\d{4}:|failed to build verification|build (?:failed|exited with)|ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL[^\n]{0,160} build/iu.test(
      text,
    )
  )
    return "build failure";
  if (/AssertionError|assertion failed/iu.test(text)) return "assertion";
}

function fingerprint(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

function label(value) {
  return String(value ?? "")
    .slice(0, 150)
    .replace(/[^a-zA-Z0-9().,: /_-]/gu, " ")
    .trim();
}

// Vitest may write the timed test line to stdout and the failure heading to stderr.
// A repeated title has ambiguous timing, even if the last duration looks plausible.
function testFailures(log) {
  const times = new Map();
  const headings = [];
  const lines = stripVTControlCharacters(log).split(/\r?\n/u);
  for (const [i, raw] of lines.entries()) {
    const line = raw.slice(0, 2000);
    const timed = /[×✗]\s+(.+?)\s+(\d+)ms\s*$/u.exec(line);
    if (timed) times.set(timed[1], times.has(timed[1]) ? undefined : Number(timed[2]));
    const fail = /\bFAIL\s+(?:\|[^|]+\|\s+)?(\S+\.(?:test|spec)\.\w+)\s+(?:>\s+(.+)|\[[^\]]+\])$/u.exec(line);
    if (fail) headings.push({ i, file: fail[1].replaceAll("\\", "/"), title: fail[2]?.trim() });
  }
  return headings.map(({ i, file, title }, index) => {
    const end = Math.min(i + 18, headings[index + 1]?.i ?? lines.length);
    const reason = reasonFor(lines.slice(i + 1, end).join("\n")) ?? "test failure";
    const leaf = title?.split(" > ").at(-1);
    return {
      file: label(path.posix.basename(file)),
      reason,
      testMs: times.get(leaf),
      signature: fingerprint(file, title ? normalizeSignatureText(title) : null, reason),
    };
  });
}

export function inspectEvidence(files) {
  const scenarios = new Map();
  const logs = [];
  let gap;
  for (const [name, content] of files) {
    if (name.endsWith(".log") || name.endsWith(".txt")) {
      logs.push([name, content]);
      continue;
    }
    try {
      const data = JSON.parse(content);
      if (name.endsWith("/visual-baseline-coverage.json")) {
        if (Array.isArray(data.missingFiles) && data.missingFiles.length) logs.push([name, "missing_baseline"]);
        continue;
      }
      for (const scenario of data.scenarios ?? []) {
        if (["failed", "degraded", "blocked"].includes(scenario.status)) {
          const current = scenarios.get(scenario.id);
          scenarios.set(scenario.id, {
            ...current,
            durationMs: scenario.durationMs,
            summary: current?.summary ?? scenario.summary,
          });
        }
      }
      for (const item of data.items ?? []) {
        // A generated ".manifest" placeholder describes a failed run with no scenario.
        if (String(item.scenarioId).endsWith(".manifest")) continue;
        scenarios.set(item.scenarioId, { ...scenarios.get(item.scenarioId), summary: item.summary ?? item.title });
      }
    } catch {
      gap = "invalid manifest or review";
    }
  }
  const findings = [];
  for (const [id, scenario] of scenarios) {
    if (typeof id !== "string" || !/^[\w.-]{1,150}$/u.test(id)) {
      gap = "unknown scenario identifier";
      continue;
    }
    const related = logs.filter(([file]) => path.posix.basename(file).startsWith(id + "."));
    const log = (related.length || scenarios.size > 1 ? related : logs).map(([, value]) => value).join("\n");
    const source = { scenario: id, scenarioMs: Number.isFinite(scenario.durationMs) ? scenario.durationMs : undefined };
    const failures = testFailures(log);
    if (failures.length) {
      for (const failure of failures) findings.push({ ...source, ...failure });
    } else {
      const summary = String(scenario.summary ?? "");
      const reason = reasonFor(summary) ?? reasonFor(log) ?? "scenario failure";
      findings.push({
        ...source,
        reason,
        signature: fingerprint(id, reason, reason === "scenario failure" ? normalizeSignatureText(summary) : ""),
      });
    }
  }
  if (!scenarios.size) {
    const log = logs.map(([, value]) => value).join("\n");
    findings.push(...testFailures(log));
    const reason = reasonFor(log);
    if (!findings.length && reason) findings.push({ reason });
    gap ??= "no failed scenario";
  }
  return { findings, gap };
}

// Suppress only the exact dependency summaries. A redaction, coverage or other failure
// in an aggregate job needs its own row even when an upstream test failed too.
function repeatsUpstream(workflow, job) {
  const steps = job.steps?.filter((s) => ["failure", "timed_out"].includes(s.conclusion)) ?? [];
  if (!steps.length) return false;
  if (workflow === "Verification Fast" && job.name === "fast") {
    // Merging also validates revision binding and scenario uniqueness. Never infer
    // that a failed merge is redundant from the presence of a failed shard.
    return steps.every((step) => step.name === "Enforce upstream job results");
  }
  return (
    workflow === DEFAULT_WORKFLOW &&
    job.name === "release-proof-result" &&
    steps.every((step) => step.name === "Require the matrix and security gate to pass")
  );
}

function duration(job) {
  const ms = Date.parse(job.completed_at) - Date.parse(job.started_at);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

export async function collectReport(runs, { attempts = loadAttempts, evidence = readEvidence, readLog = jobLog } = {}) {
  const rows = [];
  const gaps = [];
  const occurrences = new Map();
  const unique = new Map(runs.map((run) => [run.id, run]));
  for (const run of unique.values()) {
    if (run.run_attempt === 1 && !["failure", "timed_out"].includes(run.conclusion)) continue;
    const info = { runId: run.id, sha: run.head_sha, workflow: label(run.name), conclusion: run.conclusion };
    let data;
    try {
      data = attempts(run);
    } catch {
      gaps.push({ ...info, gap: "job history unavailable" });
      continue;
    }
    for (const attempt of data.missing) gaps.push({ ...info, attempt, gap: "attempt history unavailable" });
    if (!data.failures.length && ["failure", "timed_out"].includes(run.conclusion)) {
      gaps.push({ ...info, gap: "missing failed job" });
    }
    for (const { job, recovered } of data.failures) {
      if (
        repeatsUpstream(run.name, job) &&
        data.failures.some((other) => other.job.run_attempt === job.run_attempt && other.job.name !== job.name)
      )
        continue;
      const name = artifactName(run.name, job.name);
      const artifact = name ? await evidence(job, data.artifacts, name) : { gap: "no mapped artifact" };
      const { findings, gap } = inspectEvidence(artifact.files ?? new Map());
      const failedStep = job.steps?.find((step) => ["failure", "timed_out"].includes(step.conclusion));
      const source = {
        ...info,
        attempt: job.run_attempt,
        jobId: job.id,
        job: label(job.name),
        runner: job.labels?.map(label).join(", "),
        jobMs: duration(job),
        step: label(failedStep?.name),
        artifactId: artifact.artifactId,
        gap: artifact.gap ?? gap,
        recovery: recovered && { attempt: recovered.run_attempt, jobId: recovered.id, jobMs: duration(recovered) },
      };
      if (!findings.length) {
        // A bounded lookup of only the failed job can explain early build, baseline and
        // infrastructure failures. Do not attribute a test identity from arbitrary job output.
        const reason =
          reasonFor(readLog(job)) ??
          reasonFor(failedStep?.name ?? "") ??
          (job.conclusion === "timed_out" ? "job timeout" : "unclassified");
        findings.push({ reason });
      }
      for (const finding of findings) {
        rows.push({ ...source, ...finding });
        if (!finding.signature) continue;
        if (!occurrences.has(finding.signature)) occurrences.set(finding.signature, new Set());
        occurrences.get(finding.signature).add(run.id);
      }
    }
  }
  for (const row of rows) {
    if (row.signature) row.distinctRuns = occurrences.get(row.signature).size;
  }
  const recurring = [...occurrences.values()].filter((ids) => ids.size > 1).length;
  return { runs: unique.size, recurring, rows, gaps };
}

export function markdown({ runs, recurring, rows, gaps }) {
  const base = "https://github.com/goatcitadel/GoatCitadel/actions/runs/";
  const lines = [
    "## CI reliability",
    "",
    `Reviewed ${runs} completed runs. Found ${recurring} signatures in multiple runs.`,
    "A recovery means the same job passed on a later attempt at the same revision. Individual test execution and the cause still need review.",
    "",
    "| Original failure | Runner | Evidence | Duration | Later job pass | Distinct runs |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const row of rows.slice(0, 150)) {
    const link = base + row.runId + "/job/";
    const attempt = `[${row.runId} #${row.attempt}](${link}${row.jobId})`;
    const pass = row.recovery ? `[#${row.recovery.attempt}](${link}${row.recovery.jobId})` : "—";
    const detail = [
      row.file ?? row.scenario ?? row.step,
      row.reason,
      row.signature,
      row.artifactId && `artifact ${row.artifactId}`,
      row.gap,
    ]
      .filter(Boolean)
      .join(" · ");
    const time =
      row.testMs != null
        ? `test ${row.testMs} ms`
        : row.scenarioMs != null
          ? `scenario ${row.scenarioMs} ms`
          : row.jobMs != null
            ? `job ${row.jobMs} ms`
            : "—";
    const count = row.distinctRuns > 1 ? `**${row.distinctRuns}**` : (row.distinctRuns ?? "—");
    lines.push(
      `| ${attempt} · ${row.sha.slice(0, 12)} · ${row.job} | ${row.runner} | ${detail} | ${time} | ${pass} | ${count} |`,
    );
  }
  if (rows.length > 150) lines.push("", `${rows.length - 150} more findings are available with --json.`);
  if (!rows.length) lines.push("", "No failed job records found in the available evidence.");
  for (const gap of gaps) lines.push("", `- [Run ${gap.runId}](${base}${gap.runId}) ${gap.attempt ?? ""} · ${gap.gap}`);
  return lines.join("\n");
}

function recentRuns(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("Expected --limit from 1 to 500.");
  const runs = [];
  for (let page = 1; page <= Math.ceil(limit / 100); page++) {
    const result = actions(`runs?status=completed&per_page=100&page=${page}`);
    runs.push(...result.workflow_runs);
    if (result.workflow_runs.length < 100) break;
  }
  return runs.slice(0, limit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      run: { type: "string", multiple: true },
      limit: { type: "string" },
      json: { type: "boolean" },
    },
  });
  if (values.run && values.limit) throw new Error("Specify --run or --limit separately.");
  const runs = values.run ? [...new Set(values.run)].map(resolveCompletedRun) : recentRuns(Number(values.limit ?? 100));
  const report = await collectReport(runs);
  console.log(values.json ? JSON.stringify(report, null, 2) : markdown(report));
}
