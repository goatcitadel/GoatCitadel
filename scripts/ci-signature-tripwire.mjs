// Failure-signature tripwire for Release Proof. Inspect failed attempts even when a later
// attempt succeeded. Missing evidence and unclassified drafts always need review.
//
// Usage:
//   node scripts/ci-signature-tripwire.mjs                  # newest completed run
//   node scripts/ci-signature-tripwire.mjs --run <id>       # a specific run
//   node scripts/ci-signature-tripwire.mjs --update-ledger  # append NEW signatures
//                                                           # as unclassified entries
//   node scripts/ci-signature-tripwire.mjs --json           # machine-readable output
//
// The ledger is the authority on what red is tolerated; --update-ledger only
// drafts entries (classification "unclassified") that a human must finish.
// Requires the GitHub CLI (`gh`) authenticated for the repository in cwd.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  actions,
  DEFAULT_MAX_ARTIFACT_MB,
  loadAttempts,
  readEvidence,
  resolveCompletedRun,
} from "./ci-attempt-evidence.mjs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_WORKFLOW = "Verification 1.0 Release Proof";
export { DEFAULT_MAX_ARTIFACT_MB };

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const LEDGER_PATH = path.join(REPO_ROOT, "docs", "ci", "known-chronic-signatures.json");

/** "required-lanes (verify:realtime:truth, realtime-truth, ubuntu-latest)" -> "realtime-truth" */
export function parseJobLane(jobName) {
  return /^required-lanes \([^,]+, ([a-z0-9-]+), /u.exec(jobName ?? "")?.[1];
}

/**
 * Collapse run-specific noise (timestamps, uuids, hashes, ports, paths,
 * durations, ANSI) so the same defect produces the same signature text on
 * every run.
 */
export function normalizeSignatureText(input) {
  let text = String(input ?? "");
  const ansiPattern = new RegExp(String.fromCharCode(27) + "?\\[[0-9;]*m", "g");
  text = text.replace(ansiPattern, "");
  text = text.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, "<ts>");
  text = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>");
  text = text.replace(/\b[0-9a-f]{12,64}\b/gi, "<hash>");
  text = text.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");
  text = text.replace(/(?:[A-Za-z]:)?[\\/](?:[\w.-]+[\\/])+[\w.-]+/g, "<path>");
  text = text.replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m)\b/g, "<dur>");
  text = text.replace(/\s+/g, " ").trim();
  return text.slice(0, 240);
}

/** Extract [{lane, scenarioId, text}] from one lane's review.json payload. */
export function extractLaneSignatures(lane, review) {
  const items = Array.isArray(review?.items) ? review.items : [];
  return items.map((item) => ({
    lane,
    scenarioId: String(item?.scenarioId ?? "unknown"),
    text: normalizeSignatureText(item?.summary ?? item?.title ?? "unknown failure"),
  }));
}

export function matchesLedgerEntry(signature, entry) {
  const lanes = Array.isArray(entry?.lanes) ? entry.lanes : [];
  if (!lanes.includes(signature.lane)) {
    return false;
  }
  if (!entry.scenarioId || entry.scenarioId === "*" || entry.scenarioId !== signature.scenarioId) return false;
  const disposition = typeof entry.disposition === "string" ? entry.disposition.trim() : "";
  if (
    !["environmental", "fixable", "scenario-drift", "held"].includes(entry.classification) ||
    !disposition ||
    /^TODO/iu.test(disposition) ||
    signature.scenarioId === "unknown" ||
    signature.scenarioId.endsWith(".manifest")
  )
    return false;
  const needle = normalizeSignatureText(entry.match);
  return Boolean(needle && needle !== "*" && signature.text.includes(needle));
}

export function diffSignatures(signatures, ledgerEntries) {
  const chronic = [];
  const fresh = [];
  for (const signature of signatures) {
    const entry = (ledgerEntries ?? []).find((candidate) => matchesLedgerEntry(signature, candidate));
    if (entry) {
      chronic.push({ ...signature, classification: entry.classification });
    } else {
      fresh.push(signature);
    }
  }
  return { chronic, fresh };
}

/** Draft unclassified ledger entries for fresh signatures (returns a NEW ledger). */
export function appendFreshToLedger(ledger, freshSignatures, runId) {
  const additions = freshSignatures.map((signature) => ({
    lanes: [signature.lane],
    scenarioId: signature.scenarioId,
    match: signature.text.slice(0, 120),
    classification: "unclassified",
    detail: `Auto-drafted from run ${runId}; verify the mechanism before keeping.`,
    disposition: "TODO: classify (fixable / environmental / scenario-drift / held) and either fix or justify.",
  }));
  return { ...ledger, signatures: [...(ledger.signatures ?? []), ...additions] };
}

export async function collectRunSignatures(
  run,
  maxArtifactMb,
  { attempts = loadAttempts, evidence = readEvidence } = {},
) {
  const { failures, artifacts, missing } = attempts(run);
  const signatures = missing.map((attempt) => ({
    lane: "workflow",
    scenarioId: "*",
    attempt,
    text: "missing attempt evidence",
  }));
  const skipped = [];
  if (!failures.length && !missing.length && run.conclusion !== "success") {
    signatures.push({ lane: "workflow", scenarioId: "*", text: "no failed job evidence" });
  }
  for (const { job, recovered } of failures) {
    // The aggregate repeats an upstream failure. Keep a stand-alone gate failure visible.
    const failedSteps = job.steps?.filter((step) => step.conclusion === "failure") ?? [];
    if (
      job.name === "release-proof-result" &&
      failedSteps.length &&
      failedSteps.every((step) => step.name === "Require the matrix and security gate to pass") &&
      failures.some((other) => other.job.run_attempt === job.run_attempt && other.job.name !== job.name)
    )
      continue;
    const slug = parseJobLane(job.name);
    const lane = slug ?? job.name;
    const source = { attempt: job.run_attempt, jobId: job.id, recoveredOn: recovered?.run_attempt };
    const result = slug
      ? await evidence(job, artifacts, `verification-release-proof-${slug}-artifacts`, maxArtifactMb)
      : { gap: "failed job without a release lane artifact" };
    if (result.sizeMb) skipped.push({ lane, ...source, sizeMb: result.sizeMb });
    const items = [];
    let gap = result.gap;
    for (const [name, content] of result.files ?? []) {
      if (!name.endsWith("/review.json") && name !== "review.json") continue;
      try {
        items.push(...extractLaneSignatures(lane, JSON.parse(content)));
      } catch {
        gap = "invalid review.json";
      }
    }
    if (gap || !items.length) items.push({ lane, scenarioId: "*", text: gap ?? "no failure in review.json" });
    for (const item of items) signatures.push({ ...item, ...source, artifactId: result.artifactId });
  }
  return { signatures, skipped };
}

function attemptLabel(item) {
  if (!item.attempt) return "";
  return ` (attempt ${item.attempt}${item.recoveredOn ? `, job passed on ${item.recoveredOn}` : ""})`;
}

export function formatReport(run, diff, skipped, { json = false } = {}) {
  if (json) {
    return JSON.stringify({ run, ...diff, skipped }, null, 2);
  }
  const lines = [
    `Release Proof run ${run.id} (${run.createdAt}, ${String(run.headSha).slice(0, 9)}) concluded: ${run.conclusion}`,
  ];
  for (const item of diff.chronic) {
    lines.push(`  chronic  ${item.lane} / ${item.scenarioId} [${item.classification}]${attemptLabel(item)}`);
  }
  for (const item of diff.fresh) {
    lines.push(`  NEW      ${item.lane} / ${item.scenarioId}: ${item.text.slice(0, 160)}${attemptLabel(item)}`);
  }
  for (const item of skipped) {
    lines.push(`  (skipped ${item.lane} artifact download: ${item.sizeMb}MB over cap)`);
  }
  lines.push(
    diff.fresh.length === 0
      ? `0 new signatures (${diff.chronic.length} chronic).`
      : `${diff.fresh.length} NEW signature(s) — triage required.`,
  );
  return lines.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      run: { type: "string" },
      "max-artifact-mb": { type: "string" },
      json: { type: "boolean" },
      "update-ledger": { type: "boolean" },
    },
  });
  const maxArtifactMb = Number(values["max-artifact-mb"] ?? DEFAULT_MAX_ARTIFACT_MB);
  if (!Number.isFinite(maxArtifactMb) || maxArtifactMb <= 0 || maxArtifactMb > DEFAULT_MAX_ARTIFACT_MB) {
    throw new Error(`The artifact limit must be positive and at most ${DEFAULT_MAX_ARTIFACT_MB} MiB.`);
  }
  const ledger = JSON.parse(readFileSync(LEDGER_PATH, "utf8"));
  const raw = values.run
    ? resolveCompletedRun(values.run)
    : actions("workflows/verification-1-0-release-proof.yml/runs?status=completed&per_page=1").workflow_runs[0];
  if (!raw || raw.name !== (ledger.workflow ?? DEFAULT_WORKFLOW))
    throw new Error("Expected a completed Release Proof run.");
  const run = {
    id: raw.id,
    createdAt: raw.created_at,
    headSha: raw.head_sha,
    conclusion: raw.conclusion,
    attempts: raw.run_attempt,
  };
  const { signatures, skipped } = await collectRunSignatures(raw, maxArtifactMb);
  const diff = diffSignatures(signatures, ledger.signatures);
  console.log(formatReport(run, diff, skipped, { json: values.json }));
  const drafts = diff.fresh.filter((item) => item.scenarioId !== "*");
  if (drafts.length > 0 && values["update-ledger"]) {
    const next = appendFreshToLedger(ledger, drafts, run.id);
    writeFileSync(LEDGER_PATH, `${JSON.stringify(next, null, 2)}\n`);
    console.error(`Drafted ${drafts.length} unclassified entries in ${path.relative(REPO_ROOT, LEDGER_PATH)}.`);
  }
  if (diff.fresh.length > 0) {
    process.exitCode = 1;
  }
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectExecution) {
  await main();
}
