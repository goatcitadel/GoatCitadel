#!/usr/bin/env node
// Commands behind the release-candidate acceptance workflow and the tag gate.
//   scope              --tag <tag>                       → required=true|false
//   select-record-run  --repository --commit             → run_id, actor of the newest acceptance run
//   evidence-runs      --record <file>                   → candidate_run, live_run named by the record
//   download-evidence  --repository --candidate-run --live-run --dir
//   build              --repository --commit --version --candidate-run --live-run --evidence-dir
//                      --recorded-by --out [--links-json <json>]
//   verify             --repository --commit --tag --record --evidence-dir --record-actor
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCEPTANCE_WORKFLOW_FILE,
  MAX_ACCEPTANCE_RECORD_BYTES,
  acceptanceEvidenceArtifacts,
  acceptanceRequiredForTag,
  canonicalJson,
  deriveAcceptanceRecord,
  parseAcceptanceRecord,
  readAcceptanceEvidence,
  validateAcceptanceRecordShape,
} from "./release-acceptance.mjs";
import { fetchReleaseCommitRun } from "./release-certificate-proof.mjs";

const OPTIONS = new Set([
  "--tag",
  "--repository",
  "--commit",
  "--record",
  "--dir",
  "--candidate-run",
  "--live-run",
  "--version",
  "--evidence-dir",
  "--recorded-by",
  "--out",
  "--links-json",
  "--record-actor",
]);

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (!OPTIONS.has(flag)) throw new Error(`Unknown argument: ${flag}`);
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    options[flag.slice(2)] = value;
  }
  return { command, options };
}

/** The `gh run download` argument lists, in a fixed order, for the evidence the gate re-checks. */
export function evidenceDownloadPlan({ repository, candidateRun, liveRun, dir }) {
  const runs = { candidate: requireRunId(candidateRun, "--candidate-run"), live: requireRunId(liveRun, "--live-run") };
  return acceptanceEvidenceArtifacts().map(([runKey, artifact]) => [
    "run",
    "download",
    String(runs[runKey]),
    "--repo",
    requireRepository(repository),
    "--name",
    artifact,
    "--dir",
    path.join(dir, artifact),
  ]);
}

/** Rebuilds the record from its own runs and evidence; any difference is a failure. */
export async function verifyAcceptanceRecord({ record, repository, commit, tag, recordActor, fetchRun, evidence }) {
  const problems = validateAcceptanceRecordShape(record);
  if (record?.commit !== commit) problems.push(`The record names ${record?.commit}, not the tag commit ${commit}.`);
  if (record?.tag !== tag) problems.push(`The record names ${record?.tag}, not ${tag}.`);
  if (record?.repository !== repository) problems.push("The record names another repository.");
  if (record?.recordedBy !== recordActor)
    problems.push("The record's sign-off does not match the acceptance run's actor.");
  if (problems.length > 0) {
    throw new Error(`The release-candidate acceptance record is not valid:\n- ${problems.join("\n- ")}`);
  }
  const runs = {
    candidate: await fetchRun(record.candidate.runId),
    live: await fetchRun(record.liveAcceptance.runId),
    releaseProof: await fetchRun(record.releaseProof.runId),
  };
  const derived = deriveAcceptanceRecord({
    repository,
    commit,
    version: record.version,
    tag,
    runs,
    evidence,
    links: record.links,
    recordedBy: record.recordedBy,
    recordedAt: record.recordedAt,
  });
  if (canonicalJson(derived) !== canonicalJson(record)) {
    throw new Error(
      "The acceptance record no longer matches its runs and evidence (a run was re-run, or the record was changed). " +
        "Record acceptance again on this commit.",
    );
  }
  return derived;
}

function requireRunId(value, flag) {
  if (!/^[1-9][0-9]{0,19}$/u.test(String(value ?? ""))) throw new Error(`${flag} must be a workflow run ID.`);
  const id = Number(value);
  if (!Number.isSafeInteger(id)) throw new Error(`${flag} is out of range.`);
  return id;
}

function requireRepository(value) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value ?? "")) throw new Error("--repository must be owner/name.");
  return value;
}

function requireCommit(value) {
  const commit = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error("--commit must be a full 40-character SHA.");
  return commit;
}

function requireToken() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is required.");
  return token;
}

function githubHeaders(token) {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
  };
}

function runFetcher(repository, token) {
  return async (runId) => {
    const response = await fetch(
      `https://api.github.com/repos/${repository}/actions/runs/${requireRunId(runId, "run")}`,
      {
        headers: githubHeaders(token),
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GitHub returned ${response.status} for workflow run ${runId}.`);
    }
    return response.json();
  };
}

async function selectRunForCommit(repository, commit, workflowFile, token) {
  const url =
    `https://api.github.com/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}` +
    `/runs?head_sha=${commit}&per_page=100`;
  // A tag push can rerun release proof on the same SHA after a candidate is published.
  const branch = process.env.GITHUB_REF === "refs/heads/main" ? "main" : undefined;
  return fetchReleaseCommitRun(url, { commit, token, branch });
}

export function readRecord(filePath) {
  const resolved = path.resolve(filePath);
  const named = fs.lstatSync(resolved, { throwIfNoEntry: false, bigint: true });
  if (!named?.isFile()) throw new Error(`The acceptance record is missing: ${resolved}`);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const handle = fs.openSync(resolved, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(handle, { bigint: true });
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) {
      throw new Error(`The acceptance record changed while it was opened: ${resolved}`);
    }
    if (opened.size < 1n || opened.size > MAX_ACCEPTANCE_RECORD_BYTES) {
      throw new Error(`The acceptance record must be between 1 and ${MAX_ACCEPTANCE_RECORD_BYTES} bytes.`);
    }
    const raw = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < raw.length) {
      const bytesRead = fs.readSync(handle, raw, offset, raw.length - offset, offset);
      if (bytesRead === 0) throw new Error(`The acceptance record ended before its expected size: ${resolved}`);
      offset += bytesRead;
    }
    const after = fs.fstatSync(handle, { bigint: true });
    if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
      throw new Error(`The acceptance record changed while it was read: ${resolved}`);
    }
    return parseAcceptanceRecord(raw);
  } finally {
    fs.closeSync(handle);
  }
}

function writeOutputs(outputs) {
  const text = Object.entries(outputs)
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, text);
  process.stdout.write(text);
}

const COMMANDS = {
  async scope({ tag }) {
    writeOutputs({ required: acceptanceRequiredForTag(tag) ? "true" : "false" });
  },
  async "select-record-run"({ repository, commit }) {
    const repo = requireRepository(repository);
    const sha = requireCommit(commit);
    const { status, run } = await selectRunForCommit(repo, sha, ACCEPTANCE_WORKFLOW_FILE, requireToken());
    if (!run || status !== "success" || run.head_sha !== sha || run.event !== "workflow_dispatch") {
      throw new Error(
        `No successful ${ACCEPTANCE_WORKFLOW_FILE} run exists for ${sha} (newest: ${status}). ` +
          "Record release-candidate acceptance on this commit before tagging it.",
      );
    }
    if (!/^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/u.test(run.actor?.login ?? "")) {
      throw new Error("The acceptance run has no actor login.");
    }
    writeOutputs({ run_id: run.id, actor: run.actor.login });
  },
  async "evidence-runs"({ record }) {
    const parsed = readRecord(record);
    const problems = validateAcceptanceRecordShape(parsed);
    if (problems.length > 0) throw new Error(`The acceptance record is not valid:\n- ${problems.join("\n- ")}`);
    writeOutputs({ candidate_run: parsed.candidate.runId, live_run: parsed.liveAcceptance.runId });
  },
  async "download-evidence"({ repository, "candidate-run": candidateRun, "live-run": liveRun, dir }) {
    if (!dir) throw new Error("--dir is required.");
    if (!process.env.GH_TOKEN) throw new Error("GH_TOKEN is required to download evidence.");
    for (const args of evidenceDownloadPlan({ repository, candidateRun, liveRun, dir })) {
      execFileSync("gh", args, { stdio: "inherit", windowsHide: true });
    }
  },
  async build(options) {
    const repository = requireRepository(options.repository);
    const commit = requireCommit(options.commit);
    const token = requireToken();
    const fetchRun = runFetcher(repository, token);
    const releaseProof = await selectRunForCommit(repository, commit, "verification-1-0-release-proof.yml", token);
    if (!releaseProof.run) throw new Error(`No release-proof run exists for ${commit} (${releaseProof.status}).`);
    const record = deriveAcceptanceRecord({
      repository,
      commit,
      version: options.version,
      tag: `v${options.version}`,
      runs: {
        candidate: await fetchRun(requireRunId(options["candidate-run"], "--candidate-run")),
        live: await fetchRun(requireRunId(options["live-run"], "--live-run")),
        releaseProof: await fetchRun(releaseProof.run.id),
      },
      evidence: await readAcceptanceEvidence(options["evidence-dir"]),
      links: options["links-json"] ? JSON.parse(options["links-json"]) : {},
      recordedBy: options["recorded-by"],
      recordedAt: new Date().toISOString(),
    });
    fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
    fs.writeFileSync(path.resolve(options.out), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    process.stdout.write(`Release-candidate acceptance recorded for ${record.tag} at ${commit}.\n`);
  },
  async verify(options) {
    const repository = requireRepository(options.repository);
    const record = await verifyAcceptanceRecord({
      record: readRecord(options.record),
      repository,
      commit: requireCommit(options.commit),
      tag: options.tag,
      recordActor: options["record-actor"],
      fetchRun: runFetcher(repository, requireToken()),
      evidence: await readAcceptanceEvidence(options["evidence-dir"]),
    });
    process.stdout.write(`Release-candidate acceptance verified for ${record.tag} at ${record.commit}.\n`);
  },
};

async function main() {
  const { command, options } = parseCliArgs(process.argv.slice(2));
  const run = COMMANDS[command];
  if (!run) throw new Error(`Usage: release-acceptance-cli.mjs ${Object.keys(COMMANDS).join("|")} [options]`);
  await run(options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
