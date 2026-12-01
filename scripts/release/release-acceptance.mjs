// Release-candidate acceptance record for signed GoatCitadel releases from 1.0 on.
//
// The record names the unsigned candidate run, the installed live acceptance run and
// the release-proof run for one commit. It also names the candidate EXE digests and
// the doc's acceptance rows (docs/1_0_RELEASE_EVIDENCE.md "Release-candidate acceptance").
// Every row is derived from CI evidence. The tag gate re-derives the record from the
// same runs and refuses any difference. Operator links are kept as extra, attested
// evidence; they never replace CI evidence.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ACCEPTANCE_WORKFLOW_FILE = "release-candidate-acceptance.yml";
export const ACCEPTANCE_RECORD_ARTIFACT = "release-candidate-acceptance";
export const ACCEPTANCE_RECORD_FILE = "release-candidate-acceptance.json";
export const ACCEPTANCE_RECORD_KIND = "goatcitadel-release-candidate-acceptance";
export const ACCEPTANCE_TARGETS = Object.freeze(["windows-x64", "windows-arm64"]);
export const LIVE_TARGET = "windows-x64";
export const LIVE_ACCEPTANCE_ARTIFACT = "windows-x64-installed-live-acceptance";
export const LIVE_CHECK_FILES = Object.freeze({
  liveProvider: "provider.json",
  liveChannel: "channel.json",
  governedApproval: "approval.json",
});
export const PER_TARGET_ROWS = Object.freeze(["cleanInstallFirstLaunch", "unattendedBetaUpgrade", "uninstall"]);
export const SINGLE_ROWS = Object.freeze(["exactCandidateProof", ...Object.keys(LIVE_CHECK_FILES)]);
export const ROW_ORDER = Object.freeze([
  "exactCandidateProof",
  "cleanInstallFirstLaunch",
  "unattendedBetaUpgrade",
  "uninstall",
  "liveProvider",
  "liveChannel",
  "governedApproval",
]);

const WORKFLOWS = Object.freeze({
  installers: ".github/workflows/release-installers.yml",
  releaseProof: ".github/workflows/verification-1-0-release-proof.yml",
});
const RELEASE_PROOF_EVENTS = new Set(["push", "schedule", "workflow_dispatch"]);
const MAX_EVIDENCE_JSON_BYTES = 256 * 1024;
const MAX_LINKS_PER_ROW = 5;
const MAX_LINK_LENGTH = 512;
export const MAX_ACCEPTANCE_RECORD_BYTES = 256 * 1024;

export const candidateInstallerArtifact = (target) => `${target}-unsigned-package-smoke-assets`;
export const candidateInstallerFile = (target) => `GoatCitadel-Setup-${target}.exe`;
export const betaUpgradeArtifact = (target) => `${target}-beta-upgrade-proof`;
export const betaUpgradeFile = (target) => `${target}-beta-upgrade-proof.json`;

/**
 * Every `v` tag with a major version of 1 or more, prereleases included, needs acceptance.
 * The major is the leading digits after `v`, whatever follows them, because the release
 * workflow also accepts tags such as `v1rc1`.
 */
export function acceptanceRequiredForTag(tag) {
  const match = /^v(\d+)/u.exec(String(tag ?? ""));
  return Boolean(match && Number(match[1]) >= 1);
}

/** Artifacts the gate downloads before verifying, as [runKey, artifactName] pairs. */
export function acceptanceEvidenceArtifacts() {
  return [
    ...ACCEPTANCE_TARGETS.flatMap((target) => [
      ["candidate", candidateInstallerArtifact(target)],
      ["candidate", betaUpgradeArtifact(target)],
    ]),
    ["live", LIVE_ACCEPTANCE_ARTIFACT],
  ];
}

export function rowPaths() {
  return ROW_ORDER.flatMap((row) =>
    PER_TARGET_ROWS.includes(row) ? ACCEPTANCE_TARGETS.map((target) => `${row}.${target}`) : [row],
  );
}

/** Reads the downloaded evidence: recomputed EXE digests and the bounded JSON proofs. */
export async function readAcceptanceEvidence(evidenceDir) {
  const root = path.resolve(evidenceDir);
  const installers = {};
  const betaUpgrades = {};
  for (const target of ACCEPTANCE_TARGETS) {
    const exe = path.join(root, candidateInstallerArtifact(target), candidateInstallerFile(target));
    assertRegularFile(exe);
    installers[target] = {
      sha256: await hashFile(exe),
      sidecarSha256: readSidecarDigest(`${exe}.sha256`),
    };
    betaUpgrades[target] = readEvidenceJson(path.join(root, betaUpgradeArtifact(target), betaUpgradeFile(target)));
  }
  const liveDir = path.join(root, LIVE_ACCEPTANCE_ARTIFACT);
  const live = { lifecycle: readEvidenceJson(path.join(liveDir, "lifecycle.json")) };
  for (const [row, file] of Object.entries(LIVE_CHECK_FILES)) {
    live[row] = readEvidenceJson(path.join(liveDir, file));
  }
  return { installers, betaUpgrades, live };
}

/**
 * Builds the record from GitHub run metadata and the read evidence. Throws one error
 * that lists every problem, so an operator sees all gaps at once.
 */
export function deriveAcceptanceRecord(input) {
  const problems = [];
  const check = (condition, message) => {
    if (!condition) problems.push(message);
  };
  const { repository, commit, version, tag, runs, evidence, recordedBy, recordedAt } = input;
  const links = normalizeLinks(input.links, problems);
  check(/^[a-f0-9]{40}$/u.test(commit ?? ""), "The commit must be a full lowercase 40-character SHA.");
  check(/^[0-9][0-9a-z.+-]{0,79}$/iu.test(version ?? "") && !version.includes(".."), "The version is invalid.");
  check(tag === `v${version}`, `The tag must be v${version}.`);
  check(acceptanceRequiredForTag(tag), `${tag} is not a 1.0-or-later release tag.`);
  check(/^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/u.test(recordedBy ?? ""), "recordedBy must be a GitHub login.");
  check(isIsoTimestamp(recordedAt), "recordedAt must be an ISO timestamp.");

  checkRun(check, "candidate", runs?.candidate, {
    repository,
    commit,
    path: WORKFLOWS.installers,
    events: ["workflow_dispatch"],
  });
  checkRun(check, "live acceptance", runs?.live, {
    repository,
    commit,
    path: WORKFLOWS.installers,
    events: ["workflow_dispatch"],
  });
  checkRun(check, "release proof", runs?.releaseProof, {
    repository,
    commit,
    path: WORKFLOWS.releaseProof,
    events: [...RELEASE_PROOF_EVENTS],
  });

  const installers = {};
  for (const target of ACCEPTANCE_TARGETS) {
    const digest = evidence?.installers?.[target];
    check(/^[a-f0-9]{64}$/u.test(digest?.sha256 ?? ""), `${target}: the candidate EXE digest is missing.`);
    check(digest?.sidecarSha256 === digest?.sha256, `${target}: the candidate EXE does not match its .sha256 file.`);
    installers[target] = { fileName: candidateInstallerFile(target), sha256: digest?.sha256 ?? null };
  }

  const rows = {
    exactCandidateProof: passed([runEvidence("verification-1-0-release-proof.yml", runs?.releaseProof)]),
    cleanInstallFirstLaunch: {},
    unattendedBetaUpgrade: {},
    uninstall: {},
  };
  for (const target of ACCEPTANCE_TARGETS) {
    const proof = evidence?.betaUpgrades?.[target];
    const sha256 = installers[target].sha256;
    check(proof?.target === target, `${target}: the beta upgrade proof names another target.`);
    check(proof?.candidateCommit === commit, `${target}: the beta upgrade proof names another commit.`);
    check(proof?.candidateVersion === version, `${target}: the beta upgrade proof names another version.`);
    check(proof?.candidateInstallerSha256 === sha256, `${target}: the beta upgrade proof names another installer.`);
    check(isShortText(proof?.fromVersion), `${target}: the beta upgrade proof has no source version.`);
    check(isShortText(proof?.storageBackend), `${target}: the beta upgrade proof has no storage backend.`);
    const retained = Array.isArray(proof?.retained) ? proof.retained : [];
    check(retained.includes("uninstalled profile data"), `${target}: the uninstall kept no record of profile data.`);
    const installerEvidence = artifactEvidence(
      runs?.candidate,
      candidateInstallerArtifact(target),
      candidateInstallerFile(target),
    );
    const upgradeEvidence = artifactEvidence(runs?.candidate, betaUpgradeArtifact(target), betaUpgradeFile(target));
    rows.cleanInstallFirstLaunch[target] = passed([installerEvidence]);
    rows.unattendedBetaUpgrade[target] = {
      ...passed([upgradeEvidence]),
      fromVersion: proof?.fromVersion ?? null,
      storageBackend: proof?.storageBackend ?? null,
    };
    rows.uninstall[target] = {
      ...passed([installerEvidence, upgradeEvidence]),
      dataHandling: "Profile data kept after uninstall",
    };
  }

  const lifecycle = evidence?.live?.lifecycle;
  check(
    lifecycle?.sourceCommit === commit && lifecycle?.sourceModified === false,
    "Live acceptance ran another or modified commit.",
  );
  check(lifecycle?.candidateVersion === version, "Live acceptance ran another version.");
  check(lifecycle?.target === LIVE_TARGET, `Live acceptance must run ${LIVE_TARGET}.`);
  check(lifecycle?.installerSha256 === installers[LIVE_TARGET].sha256, "Live acceptance installed another EXE.");
  check(
    String(lifecycle?.installerRunId ?? "") === String(runs?.candidate?.id ?? "-"),
    "Live acceptance replayed another candidate run.",
  );
  check(
    lifecycle?.nativeFirstLaunch === true &&
      lifecycle?.installedPayloadValidated === true &&
      lifecycle?.uninstallVerified === true,
    "Live acceptance did not record first launch, payload validation and uninstall.",
  );
  for (const [row, file] of Object.entries(LIVE_CHECK_FILES)) {
    const result = evidence?.live?.[row];
    check(result?.status === "passed", `Live ${file} did not pass.`);
    check(
      result?.sourceCommit === commit && result?.target === LIVE_TARGET,
      `Live ${file} names another commit or target.`,
    );
    rows[row] = {
      ...passed([artifactEvidence(runs?.live, LIVE_ACCEPTANCE_ARTIFACT, file)]),
      target: LIVE_TARGET,
      windowsBuild: isShortText(lifecycle?.windowsVersion) ? lifecycle.windowsVersion : null,
    };
  }

  for (const [rowPath, urls] of Object.entries(links)) {
    const [row, target] = rowPath.split(".");
    const entry = target ? rows[row][target] : rows[row];
    entry.evidence.push(...urls.map((url) => ({ kind: "link", url, attestedBy: recordedBy })));
  }

  if (problems.length > 0) {
    throw new Error(`Release-candidate acceptance is not proven:\n- ${problems.join("\n- ")}`);
  }
  return {
    schemaVersion: 1,
    kind: ACCEPTANCE_RECORD_KIND,
    product: "GoatCitadel",
    version,
    tag,
    commit,
    repository,
    candidate: runReference("release-installers.yml", runs.candidate),
    liveAcceptance: runReference("release-installers.yml", runs.live),
    releaseProof: runReference("verification-1-0-release-proof.yml", runs.releaseProof),
    installers,
    rows,
    links,
    recordedBy,
    recordedAt,
  };
}

/** Structural check of a stored record, used before trusting any of its run IDs. */
export function validateAcceptanceRecordShape(record) {
  const problems = [];
  const check = (condition, message) => {
    if (!condition) problems.push(message);
  };
  check(record && typeof record === "object" && !Array.isArray(record), "The record must be a JSON object.");
  check(
    record?.schemaVersion === 1 && record?.kind === ACCEPTANCE_RECORD_KIND,
    "The record kind or schema is not supported.",
  );
  check(record?.product === "GoatCitadel", "The record names another product.");
  check(/^[a-f0-9]{40}$/u.test(record?.commit ?? ""), "The record has no full commit SHA.");
  for (const key of ["candidate", "liveAcceptance", "releaseProof"]) {
    const ref = record?.[key];
    check(isPositiveId(ref?.runId) && isPositiveId(ref?.runAttempt), `The record's ${key} run is missing.`);
  }
  for (const target of ACCEPTANCE_TARGETS) {
    check(
      /^[a-f0-9]{64}$/u.test(record?.installers?.[target]?.sha256 ?? ""),
      `The record has no ${target} EXE digest.`,
    );
  }
  for (const rowPath of rowPaths()) {
    const [row, target] = rowPath.split(".");
    const entry = target ? record?.rows?.[row]?.[target] : record?.rows?.[row];
    check(entry?.status === "passed", `Row ${rowPath} has not passed.`);
    check(
      Array.isArray(entry?.evidence) && entry.evidence.some(isWorkflowEvidence),
      `Row ${rowPath} has no CI evidence.`,
    );
  }
  check(isIsoTimestamp(record?.recordedAt) && typeof record?.recordedBy === "string", "The record has no sign-off.");
  return problems;
}

/** What the certificate says about acceptance for this tag. Never throws on a bad record. */
export function assessAcceptanceForCertificate(record, { tag, version, commit, repository }) {
  const required = acceptanceRequiredForTag(tag);
  if (!record) {
    return {
      required,
      status: required ? "missing" : "not_required",
      blockers: required ? ["No acceptance record was provided."] : [],
    };
  }
  const blockers = validateAcceptanceRecordShape(record);
  if (record.tag !== tag || record.version !== version) blockers.push("The record names another tag or version.");
  if (record.commit !== commit) blockers.push("The record names another commit.");
  if (record.repository !== repository) blockers.push("The record names another repository.");
  return { required, status: blockers.length === 0 ? "recorded" : "invalid", blockers };
}

export function parseAcceptanceRecord(raw) {
  if (raw.length === 0 || raw.length > MAX_ACCEPTANCE_RECORD_BYTES) {
    throw new Error(`The acceptance record must be between 1 and ${MAX_ACCEPTANCE_RECORD_BYTES} bytes.`);
  }
  return JSON.parse(stripBom(raw.toString("utf8")));
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function checkRun(check, label, run, { repository, commit, path: workflowPath, events }) {
  check(isPositiveId(run?.id) && isPositiveId(run?.run_attempt), `The ${label} run is missing.`);
  if (!run) return;
  check(run.path === workflowPath, `The ${label} run is not ${workflowPath}.`);
  check(events.includes(run.event), `The ${label} run was started by ${run.event}.`);
  check(run.status === "completed" && run.conclusion === "success", `The ${label} run did not succeed.`);
  check(run.head_sha === commit, `The ${label} run tested ${run.head_sha}, not ${commit}.`);
  check(
    run.repository?.full_name === repository && run.head_repository?.full_name === repository,
    `The ${label} run belongs to another repository.`,
  );
}

function normalizeLinks(value, problems) {
  if (value === undefined || value === null || value === "") return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("Links must be a JSON object of row paths to URL lists.");
    return {};
  }
  const allowed = new Set(rowPaths());
  const result = {};
  for (const rowPath of rowPaths()) {
    if (!(rowPath in value)) continue;
    const urls = value[rowPath];
    const valid =
      Array.isArray(urls) &&
      urls.length > 0 &&
      urls.length <= MAX_LINKS_PER_ROW &&
      urls.every((url) => typeof url === "string" && url.length <= MAX_LINK_LENGTH && /^https:\/\/[^\s]+$/u.test(url));
    if (valid) result[rowPath] = [...urls];
    else problems.push(`Links for ${rowPath} must be 1 to ${MAX_LINKS_PER_ROW} https URLs.`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) problems.push(`Links name an unknown row: ${key}.`);
  }
  return result;
}

function passed(evidence) {
  return { status: "passed", evidence };
}

function runReference(workflowFile, run) {
  return { workflowFile, runId: run.id, runAttempt: run.run_attempt };
}

function runEvidence(workflowFile, run) {
  return { kind: "workflow-run", workflowFile, runId: run?.id ?? null, runAttempt: run?.run_attempt ?? null };
}

function artifactEvidence(run, artifact, file) {
  return { kind: "workflow-artifact", runId: run?.id ?? null, artifact, file };
}

function isWorkflowEvidence(evidence) {
  if (!isPositiveId(evidence?.runId)) return false;
  if (evidence.kind === "workflow-run") {
    return evidence.workflowFile === "verification-1-0-release-proof.yml" && isPositiveId(evidence.runAttempt);
  }
  return (
    evidence.kind === "workflow-artifact" && isNonblankString(evidence.artifact) && isNonblankString(evidence.file)
  );
}

function isNonblankString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isShortText(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 120;
}

function isIsoTimestamp(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/u.test(value) && !Number.isNaN(Date.parse(value));
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function assertRegularFile(filePath) {
  const stats = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stats || !stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`Acceptance evidence is missing or not a regular file: ${filePath}`);
  }
  return stats;
}

function readEvidenceJson(filePath) {
  const stats = assertRegularFile(filePath);
  if (stats.size === 0 || stats.size > MAX_EVIDENCE_JSON_BYTES) {
    throw new Error(`Acceptance evidence must be between 1 and ${MAX_EVIDENCE_JSON_BYTES} bytes: ${filePath}`);
  }
  return JSON.parse(stripBom(fs.readFileSync(filePath, "utf8")));
}

function readSidecarDigest(filePath) {
  const stats = assertRegularFile(filePath);
  if (stats.size > 1024) throw new Error(`Checksum file is too large: ${filePath}`);
  return stripBom(fs.readFileSync(filePath, "utf8")).trim().split(/\s+/u)[0]?.toLowerCase() ?? null;
}

async function hashFile(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}
