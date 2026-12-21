#!/usr/bin/env node
// Read-only. Only the separate, approval-gated job may mint the App token.
// Keep the version scope as narrow as the App's exact GitHub tag exception.
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { evidenceDownloadPlan, readRecord, verifyAcceptanceRecord } from "./release-acceptance-cli.mjs";
import {
  ACCEPTANCE_WORKFLOW_FILE,
  readAcceptanceEvidence,
  validateAcceptanceRecordShape,
} from "./release-acceptance.mjs";
import { RELEASE_PROOF_WORKFLOW_FILE, REQUIRED_LANE_SPECS } from "./release-proof-policy.mjs";
import {
  assertExactReleaseProof,
  fetchReleaseCommitRun,
  selectReleaseCommitRun,
  resolveRequiredLaneProofs,
  summarizeRequiredLaneExactSha,
} from "./release-certificate-proof.mjs";
import { checkMatrix } from "./windows-unsigned.mjs";

const repository = "goatcitadel/GoatCitadel";
const api = `https://api.github.com/repos/${repository}`;
// The acceptance record always uses the logical v-prefixed tag, even for a manual release.
const acceptanceTag = "v1.0.0";
const upgradeWorkflow = "windows-unsigned-upgrades.yml";
const installerWorkflow = "release-installers.yml";
const actionsApp = 15368;
const requiredChecks = ["fast", "lint", "Code Mode Sandbox Canary", "release-proof-result"];
const positiveId = (id) => Number.isSafeInteger(id) && id > 0;

export function validateControllerContext(env, version) {
  const commit = env.GITHUB_SHA;
  if (
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_REPOSITORY_ID !== "1169096639" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_REF_PROTECTED !== "true" ||
    env.GITHUB_WORKFLOW_REF !== `${repository}/.github/workflows/release-controller.yml@refs/heads/main` ||
    !/^[a-f0-9]{40}$/u.test(commit ?? "") ||
    env.CANDIDATE_COMMIT !== commit ||
    !["signed", "unsigned-manual"].includes(env.RELEASE_DELIVERY ?? "signed") ||
    `v${version}` !== acceptanceTag
  ) {
    throw new Error("Require the dedicated controller on protected main at the requested full 1.0.0 commit.");
  }
  return commit;
}

// Tags can start a newer workflow for the same SHA. Never skip a failed or pending main run.
export async function latestMainRun(file, commit, token, fetchImpl) {
  const url = `${api}/actions/workflows/${file}/runs?head_sha=${commit}&per_page=100`;
  return (await fetchReleaseCommitRun(url, { token, commit, branch: "main", fetchImpl })).run;
}

function validateRun(run, file, commit, branch = "main") {
  if (
    !positiveId(run?.id) ||
    !positiveId(run.run_attempt) ||
    run.head_sha !== commit ||
    run.head_branch !== branch ||
    run.path !== `.github/workflows/${file}` ||
    run.repository?.full_name !== repository ||
    run.head_repository?.full_name !== repository ||
    run.status !== "completed" ||
    run.conclusion !== "success" ||
    !["push", "schedule", "workflow_dispatch"].includes(run.event)
  ) {
    throw new Error(`Require a successful ${file} run on ${branch} at ${commit}.`);
  }
  return run;
}

function checkContexts(branch, rules) {
  // Take the union. Legacy branch protection and rulesets can each add checks.
  const checks = requiredChecks.map((context) => ({ context, app_id: actionsApp }));
  const legacy = branch.protection?.required_status_checks;
  checks.push(...(legacy?.checks ?? []));
  for (const context of legacy?.contexts ?? []) {
    if (!checks.some((item) => item.context === context)) checks.push({ context });
  }
  for (const rule of rules) {
    if (rule.type !== "required_status_checks") continue;
    for (const spec of rule.parameters.required_status_checks) {
      checks.push({ context: spec.context, app_id: spec.integration_id });
    }
  }
  const unique = new Map();
  for (const { context, app_id: app } of checks) {
    if (typeof context !== "string" || !context || context.length > 200 || /[\r\n]/u.test(context)) {
      throw new Error("Invalid required check name.");
    }
    const owner = app == null || app === -1 ? actionsApp : app;
    if (!positiveId(owner)) throw new Error("Invalid check integration.");
    unique.set(`${owner}:${context}`, { context, owner });
  }
  return [...unique.values()];
}

async function inspectChecks(commit, branch, get, proofRun) {
  if (!positiveId(proofRun?.check_suite_id)) throw new Error("Missing main release proof check suite.");
  const rules = await get("rules/branches/main");
  return Promise.all(
    checkContexts(branch, rules).map(async ({ context, owner }) => {
      // A newer RC run can emit the same check name and owner for this SHA.
      const proof = context === "release-proof-result" && owner === actionsApp;
      const path = `commits/${commit}/check-runs?filter=${proof ? "all" : "latest"}&per_page=100&check_name=${encodeURIComponent(context)}`;
      const result = await get(path);
      const matches = result.check_runs.filter(
        (item) =>
          item.name === context &&
          item.app?.id === owner &&
          item.head_sha === commit &&
          (!proof || item.check_suite?.id === proofRun.check_suite_id),
      );
      const latest = matches.sort((a, b) => b.id - a.id)[0];
      if (
        result.total_count > 100 ||
        !positiveId(latest?.id) ||
        latest.status !== "completed" ||
        latest.conclusion !== "success"
      ) {
        throw new Error(`Required check is missing or not green: ${context}.`);
      }
      return { context, owner, id: latest.id };
    }),
  );
}

// Only a completed controller that actually created the manual tag may be
// resumed. A pre-existing tag alone is never publication authority.
async function verifyInterruptedRun(get, commit, runId) {
  if (!positiveId(runId)) throw new Error("Invalid recovery run ID.");
  const run = await get("actions/runs/" + runId);
  if (
    run.id !== runId ||
    run.run_attempt !== 1 ||
    run.status !== "completed" ||
    !["cancelled", "failure", "timed_out"].includes(run.conclusion) ||
    run.event !== "workflow_dispatch" ||
    run.path !== ".github/workflows/release-controller.yml" ||
    run.head_branch !== "main" ||
    run.head_sha !== commit ||
    run.repository?.full_name !== repository ||
    run.head_repository?.full_name !== repository
  )
    throw new Error("Require an interrupted controller at this exact main commit.");
  const result = await get("actions/runs/" + runId + "/attempts/1/jobs?per_page=100");
  const completed = (name) =>
    result.jobs.some(
      (job) =>
        job.name === name &&
        job.run_id === runId &&
        job.head_sha === commit &&
        job.status === "completed" &&
        job.conclusion === "success",
    );
  if (
    result.total_count !== result.jobs.length ||
    !completed("create-tag") ||
    !(completed("manual-package / prepare") || completed("manual-package")) ||
    completed("publish-manual")
  ) {
    throw new Error("Missing successful manual staging and tag creation or publication already completed.");
  }
  const ref = await get("git/ref/tags/1.0.0");
  if (ref.ref !== "refs/tags/1.0.0" || ref.object?.type !== "commit" || ref.object.sha !== commit) {
    throw new Error("The existing manual tag does not point to the accepted commit.");
  }
}

export async function inspectCandidate({ env, version, get, latestRun, loadEvidence }) {
  const commit = validateControllerContext(env, version);
  const branch = await get("branches/main");
  if (branch.protected !== true || branch.commit?.sha !== commit || branch.name !== "main") {
    throw new Error("The candidate must still be the protected main tip.");
  }
  const resume = env.RESUME_FROM_RUN ?? "";
  if (resume) {
    if (
      env.RELEASE_DELIVERY !== "unsigned-manual" ||
      env.CREATE_TAG !== "false" ||
      env.GITHUB_RUN_ATTEMPT !== "1" ||
      !/^[1-9][0-9]*$/u.test(resume)
    ) {
      throw new Error("Recovery requires a fresh unsigned manual run with tag creation disabled.");
    }
    await verifyInterruptedRun(get, commit, Number(resume));
  }
  for (const name of resume ? [acceptanceTag] : [acceptanceTag, version]) {
    const refs = await get(`git/matching-refs/tags/${name}`);
    if (!Array.isArray(refs) || refs.some((ref) => ref.ref === `refs/tags/${name}`)) {
      throw new Error(`Stable tag ${name} already exists or cannot be verified.`);
    }
  }
  const files = new Set([
    ...REQUIRED_LANE_SPECS.map((lane) => lane.workflowFile),
    ACCEPTANCE_WORKFLOW_FILE,
    upgradeWorkflow,
  ]);
  const latest = new Map(
    await Promise.all(
      [...files].map(async (file) => {
        const run = validateRun(await latestRun(file, commit), file, commit);
        return [file, run];
      }),
    ),
  );
  const checks = await inspectChecks(commit, branch, get, latest.get(RELEASE_PROOF_WORKFLOW_FILE));
  const lanes = await resolveRequiredLaneProofs({
    specs: REQUIRED_LANE_SPECS,
    releaseProofWorkflowFile: RELEASE_PROOF_WORKFLOW_FILE,
    targetCommit: commit,
    readWorkflowRun: (file) => ({ ...latest.get(file), status: latest.get(file).conclusion }),
  });
  assertExactReleaseProof(summarizeRequiredLaneExactSha(lanes, commit), commit);
  if (!lanes.length || lanes.some((lane) => lane.status !== "success")) throw new Error("Release proof incomplete.");
  const acceptance = latest.get(ACCEPTANCE_WORKFLOW_FILE);
  const upgrades = latest.get(upgradeWorkflow);
  if (
    acceptance.event !== "workflow_dispatch" ||
    upgrades.event !== "workflow_dispatch" ||
    upgrades.run_attempt !== 1 ||
    !acceptance.actor?.login
  ) {
    throw new Error("Require a recorded acceptance and a single complete Windows upgrade attempt.");
  }
  const { record, evidence, readUpgrade } = await loadEvidence(acceptance.id, upgrades.id);
  const observed = new Map([...latest.values()].map((run) => [run.id, run]));
  const verified = await verifyAcceptanceRecord({
    record,
    repository,
    commit,
    tag: acceptanceTag,
    recordActor: acceptance.actor.login,
    evidence,
    fetchRun: async (id) => {
      const run = await get(`actions/runs/${id}`);
      if (run.id !== id) throw new Error("Evidence run ID changed.");
      validateRun(run, id === record.releaseProof.runId ? RELEASE_PROOF_WORKFLOW_FILE : installerWorkflow, commit);
      observed.set(id, run);
      return run;
    },
  });
  checkMatrix(verified, readUpgrade);
  const runs = [...observed.values()].map((run) => ({
    file: run.path.slice(".github/workflows/".length),
    id: run.id,
    attempt: run.run_attempt,
    latest: latest.get(run.path.slice(".github/workflows/".length))?.id === run.id,
  }));
  const tag = env.RELEASE_DELIVERY === "unsigned-manual" ? version : acceptanceTag;
  return {
    commit,
    tag,
    checks,
    runs,
    installers: verified.installers,
    ...(resume ? { resumeRun: Number(resume) } : {}),
  };
}

// A publication can wait for a separate environment approval. Recheck the tag,
// all current branch requirements, the original attempts and the new tag proof.
export async function confirmManualPublication(proof, get) {
  const { commit, tag } = proof;
  if (tag !== "1.0.0" || !/^[a-f0-9]{40}$/u.test(commit)) throw new Error("Unexpected manual target.");
  const ref = await get("git/ref/tags/1.0.0");
  const signed = await get("git/matching-refs/tags/v1.0.0");
  if (
    ref.ref !== "refs/tags/1.0.0" ||
    ref.object?.type !== "commit" ||
    ref.object.sha !== commit ||
    signed.some((item) => item.ref === "refs/tags/v1.0.0")
  ) {
    throw new Error("Release tag changed or conflicts with the signed path.");
  }
  const branch = await get("branches/main");
  if (branch.protected !== true || branch.commit?.sha !== commit || branch.name !== "main") {
    throw new Error("Protected main moved.");
  }
  if (proof.resumeRun !== undefined) await verifyInterruptedRun(get, commit, proof.resumeRun);
  let mainProof;
  const newest = async (file, branch) => {
    const path = `actions/workflows/${file}/runs?head_sha=${commit}&branch=${branch}&per_page=100`;
    return selectReleaseCommitRun((await get(path)).workflow_runs, commit, branch);
  };
  for (const { file, id, latest, attempt } of proof.runs) {
    const run = latest ? await newest(file, "main") : await get(`actions/runs/${id}`);
    validateRun(run, file, commit);
    if (latest && file === RELEASE_PROOF_WORKFLOW_FILE) mainProof = run;
    if (run.id !== id || run.run_attempt !== attempt) throw new Error("Superseded " + file);
  }
  await inspectChecks(commit, branch, get, mainProof);
  const tagRun = await newest(RELEASE_PROOF_WORKFLOW_FILE, tag);
  validateRun(tagRun, RELEASE_PROOF_WORKFLOW_FILE, commit, tag);
  if (tagRun.event !== "push") throw new Error("Require the release proof triggered by this tag.");
}

function downloadEvidence(root, acceptanceId, upgradeId) {
  const download = (args) => execFileSync("gh", args, { stdio: "inherit", windowsHide: true });
  const dir = join(root, "evidence");
  const matrix = join(root, "matrix");
  download([
    "run",
    "download",
    String(acceptanceId),
    "--repo",
    repository,
    "--name",
    "release-candidate-acceptance",
    "--dir",
    root,
  ]);
  const record = readRecord(join(root, "release-candidate-acceptance.json"));
  if (validateAcceptanceRecordShape(record).length) throw new Error("Invalid acceptance record.");
  for (const args of evidenceDownloadPlan({
    repository,
    candidateRun: record.candidate.runId,
    liveRun: record.liveAcceptance.runId,
    dir,
  }))
    download(args);
  download([
    "run",
    "download",
    String(upgradeId),
    "--repo",
    repository,
    "--pattern",
    "*-upgrade-proof",
    "--dir",
    matrix,
  ]);
  return readAcceptanceEvidence(dir).then((evidence) => ({
    record,
    evidence,
    readUpgrade(key, target) {
      const file = join(matrix, key, target + "-beta-upgrade-proof.json");
      const stat = lstatSync(file);
      if (
        !lstatSync(join(matrix, key)).isDirectory() ||
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > 1024 * 1024
      ) {
        throw new Error("Invalid upgrade proof file.");
      }
      return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/u, ""));
    },
  }));
}

async function main() {
  const env = process.env;
  const token = env.GITHUB_TOKEN;
  if (!token || !env.GITHUB_OUTPUT || !env.GITHUB_STEP_SUMMARY) throw new Error("GitHub Actions context required.");
  const version = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  const root = mkdtempSync(join(tmpdir(), "goat-release-check-"));
  try {
    const snapshot = await inspectCandidate({
      env,
      version,
      async get(resource) {
        const response = await fetch(`${api}/${resource}`, {
          headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`Release metadata unavailable (HTTP ${response.status}).`);
        }
        return response.json();
      },
      latestRun: (file, commit) => latestMainRun(file, commit, token),
      loadEvidence: (acceptance, upgrades) => downloadEvidence(root, acceptance, upgrades),
    });
    const upgradeRun = snapshot.runs.find((run) => run.file === upgradeWorkflow);
    appendFileSync(env.GITHUB_OUTPUT, `snapshot=${JSON.stringify(snapshot)}\nupgrade_run=${upgradeRun.id}\n`);
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      [
        `### Verified ${snapshot.tag} at ${snapshot.commit}`,
        ...Object.entries(snapshot.installers).map(([target, file]) => `- ${target} SHA-256 ${file.sha256}`),
        ...snapshot.runs.map(
          ({ file, id, attempt }) =>
            `- [${file} run ${id}, attempt ${attempt}](https://github.com/${repository}/actions/runs/${id}/attempts/${attempt})`,
        ),
        "",
        "No tag or release was created by this check.",
        "",
      ].join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
