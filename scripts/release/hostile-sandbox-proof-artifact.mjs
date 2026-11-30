#!/usr/bin/env node
// Hands the Windows AppContainer proof to the release certificate writer.
//
// `select-run` picks the release-proof run the writer will cite for
// verify:code-mode:hostile-sandbox, through the same resolveLaneProof/selectProofRun
// path the writer uses, and records its run ID and attempt. The workflow downloads
// that run's lane artifact. `locate` then finds the one proof file in it. The writer
// still checks the proof's commit, repository, run ID and attempt, so a proof from
// another run or attempt keeps the public claim blocked.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchReleaseCommitRun, resolveLaneProof, selectProofRun } from "./release-certificate-proof.mjs";

export const RELEASE_PROOF_WORKFLOW_FILE = "verification-1-0-release-proof.yml";
export const HOSTILE_SANDBOX_LANE_SPEC = Object.freeze({
  name: "verify:code-mode:hostile-sandbox",
  workflowFile: RELEASE_PROOF_WORKFLOW_FILE,
  required: true,
  releaseProofCovered: true,
});
export const HOSTILE_SANDBOX_ARTIFACT_NAME = "verification-release-proof-code-mode-hostile-sandbox-artifacts";
export const HOSTILE_SANDBOX_PROOF_FILE_NAME = "code-mode-hostile-sandbox-proof.json";
const MAX_ARTIFACT_ENTRIES = 512;

export async function selectHostileSandboxProofRun({ commit, readWorkflowRun }) {
  const run = await readWorkflowRun(RELEASE_PROOF_WORKFLOW_FILE);
  const lane = resolveLaneProof({
    spec: HOSTILE_SANDBOX_LANE_SPEC,
    directRun: run,
    releaseProofRun: run,
    releaseProofWorkflowFile: RELEASE_PROOF_WORKFLOW_FILE,
    targetCommit: commit,
  });
  const proofRun = selectProofRun(lane);
  if (lane.status !== "success") {
    throw new Error(
      `The ${HOSTILE_SANDBOX_LANE_SPEC.name} release-proof run for ${commit} is ${lane.status}; ` +
        "it must succeed before its Windows AppContainer proof can be cited.",
    );
  }
  if (
    proofRun?.headSha !== commit ||
    !Number.isSafeInteger(proofRun.workflowRunId) ||
    proofRun.workflowRunId <= 0 ||
    !Number.isSafeInteger(proofRun.workflowRunAttempt) ||
    proofRun.workflowRunAttempt <= 0
  ) {
    throw new Error(`The selected release-proof run for ${commit} has no exact commit, run ID and attempt.`);
  }
  return { runId: proofRun.workflowRunId, runAttempt: proofRun.workflowRunAttempt, headSha: proofRun.headSha };
}

// The lane uploads artifacts/verification, so the proof sits at
// <verification run ID>/diagnostics/code-mode-hostile-sandbox-proof.json.
export function locateHostileSandboxProof(downloadDir) {
  const root = path.resolve(downloadDir);
  const rootStats = fs.lstatSync(root);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error(`The hostile sandbox artifact must be a regular directory: ${root}`);
  }
  const runDirectories = fs.readdirSync(root, { withFileTypes: true });
  if (runDirectories.length > MAX_ARTIFACT_ENTRIES) {
    throw new Error(`The hostile sandbox artifact has more than ${MAX_ARTIFACT_ENTRIES} top-level entries.`);
  }
  const matches = [];
  for (const entry of runDirectories) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(root, entry.name, "diagnostics", HOSTILE_SANDBOX_PROOF_FILE_NAME);
    const stats = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!stats) continue;
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
      throw new Error(`The hostile sandbox proof must be a regular, unlinked file: ${candidate}`);
    }
    matches.push(candidate);
  }
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one ${HOSTILE_SANDBOX_PROOF_FILE_NAME} in ${root}; found ${matches.length}.`);
  }
  return matches[0];
}

export function describeProofRunMismatch(proofFile, { runId, runAttempt, commit }) {
  let githubRun;
  try {
    githubRun = JSON.parse(fs.readFileSync(proofFile, "utf8"))?.githubRun;
  } catch {
    return "The hostile sandbox proof is not valid JSON.";
  }
  if (githubRun?.commit === commit && githubRun.runId === String(runId) && githubRun.attempt === String(runAttempt)) {
    return null;
  }
  return (
    `The hostile sandbox proof names run ${githubRun?.runId ?? "missing"} attempt ${githubRun?.attempt ?? "missing"} ` +
    `on ${githubRun?.commit ?? "missing"}, but the certificate cites run ${runId} attempt ${runAttempt} on ${commit}. ` +
    "The Windows AppContainer claim stays blocked. Re-run the whole release-proof workflow, not only its failed jobs."
  );
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (!["--repository", "--commit", "--dir", "--run-id", "--run-attempt"].includes(flag)) {
      throw new Error(`Unknown argument: ${flag}`);
    }
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    options[flag.slice(2)] = value;
    index += 1;
  }
  if (command !== "select-run" && command !== "locate") {
    throw new Error("Usage: hostile-sandbox-proof-artifact.mjs select-run|locate [options]");
  }
  return { command, options };
}

function requireCommit(value) {
  const commit = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error("--commit must be a full 40-character SHA.");
  return commit;
}

function writeOutputs(outputs) {
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join(""));
  }
  process.stdout.write(lines.join(""));
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const commit = requireCommit(options.commit);
  if (command === "select-run") {
    const repository = options.repository;
    const token = process.env.GITHUB_TOKEN;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository ?? "")) {
      throw new Error("--repository must be owner/name.");
    }
    if (!token) throw new Error("GITHUB_TOKEN is required to select the release-proof run.");
    const selected = await selectHostileSandboxProofRun({
      commit,
      readWorkflowRun: async (workflowFile) => {
        const url =
          `https://api.github.com/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}` +
          `/runs?head_sha=${commit}&per_page=100`;
        const { status, run } = await fetchReleaseCommitRun(url, { commit, token });
        return run
          ? { ...run, status }
          : { status, conclusion: null, html_url: null, id: null, run_attempt: null, head_sha: null };
      },
    });
    writeOutputs({ run_id: selected.runId, run_attempt: selected.runAttempt });
    return;
  }
  if (!options.dir) throw new Error("locate requires --dir.");
  const proofFile = locateHostileSandboxProof(options.dir);
  if (options["run-id"] && options["run-attempt"]) {
    const mismatch = describeProofRunMismatch(proofFile, {
      runId: options["run-id"],
      runAttempt: options["run-attempt"],
      commit,
    });
    if (mismatch) process.stdout.write(`::warning title=Windows AppContainer proof::${mismatch}\n`);
  }
  writeOutputs({ proof_file: proofFile });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
