import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ACCEPTANCE_RECORD_ARTIFACT,
  ACCEPTANCE_WORKFLOW_FILE,
  LIVE_ACCEPTANCE_ARTIFACT,
  MAX_ACCEPTANCE_RECORD_BYTES,
  acceptanceRequiredForTag,
  assessAcceptanceForCertificate,
  deriveAcceptanceRecord,
  readAcceptanceEvidence,
  rowPaths,
  validateAcceptanceRecordShape,
} from "./release-acceptance.mjs";
import { evidenceDownloadPlan, parseCliArgs, verifyAcceptanceRecord } from "./release-acceptance-cli.mjs";
import {
  FIXTURE_ACTOR,
  FIXTURE_REPOSITORY,
  acceptanceFixture,
  fixtureRecord,
  writeEvidenceTree,
} from "./release-acceptance.fixture.mjs";

const commit = "a".repeat(40);
const workflowText = (file) => fs.readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), "utf8");

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goat-release-acceptance-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function withChange(change) {
  const fixture = structuredClone(acceptanceFixture());
  change(fixture);
  return fixture;
}

function workflowJobBlock(workflow, jobName) {
  return workflow.match(new RegExp(`\\n  ${jobName}:\\n([\\s\\S]*?)(?=\\n  [a-z0-9][a-z0-9-]*:\\n|$)`, "u"))?.[1];
}

function jobNeeds(block) {
  const single = block.match(/^ {4}needs: ([a-z0-9-]+)$/mu);
  if (single) return [single[1]];
  const list = block.match(/^ {4}needs:\n((?: {6}- [a-z0-9-]+\n?)+)/mu);
  return list ? [...list[1].matchAll(/- ([a-z0-9-]+)/gu)].map((match) => match[1]) : [];
}

function workflowJobs(workflow) {
  const section = workflow.slice(workflow.indexOf("\njobs:\n"));
  return new Map(
    [...section.matchAll(/\n {2}([a-z0-9][a-z0-9-]*):\n/gu)].map(([, name]) => {
      const block = workflowJobBlock(section, name);
      return [name, { block, needs: jobNeeds(block) }];
    }),
  );
}

function waitsOn(jobs, name, target, seen = new Set()) {
  if (seen.has(name)) return false;
  seen.add(name);
  const needs = jobs.get(name)?.needs ?? [];
  return needs.includes(target) || needs.some((need) => waitsOn(jobs, need, target, seen));
}

function assertInOrder(block, markers) {
  const indexes = markers.map((marker) => {
    const index = block.indexOf(marker);
    assert.notEqual(index, -1, `missing ${marker}`);
    return index;
  });
  assert.deepEqual(
    indexes,
    [...indexes].sort((left, right) => left - right),
  );
}

test("acceptance is required for every v tag from 1.0 on, prereleases included", () => {
  for (const tag of [
    "v1.0.0",
    "v1.0.0-rc.1",
    "v1.2.3+build.4",
    "v2.0.0",
    "v10.1.0",
    "v1",
    "v1rc1",
    "v01.0.0",
    "v1234567.0.0",
  ]) {
    assert.equal(acceptanceRequiredForTag(tag), true, tag);
  }
  for (const tag of ["v0.9.11", "v0.10.0-beta.1", "v0rc1", "v0", "preview-1.0.0", "1.0.0", "vnext", "", undefined]) {
    assert.equal(acceptanceRequiredForTag(tag), false, String(tag));
  }
});

test("derives a record bound to the commit, both candidate EXE digests and every acceptance row", () => {
  const fixture = acceptanceFixture();
  const record = deriveAcceptanceRecord({
    ...fixture,
    links: { "cleanInstallFirstLaunch.windows-arm64": ["https://github.com/goatcitadel/GoatCitadel/issues/1#c"] },
  });
  assert.equal(record.commit, commit);
  assert.equal(record.tag, "v1.0.0");
  assert.deepEqual(Object.keys(record.installers), ["windows-x64", "windows-arm64"]);
  assert.equal(record.installers["windows-x64"].sha256, fixture.evidence.installers["windows-x64"].sha256);
  assert.deepEqual(record.candidate, { workflowFile: "release-installers.yml", runId: 501, runAttempt: 1 });
  assert.deepEqual(validateAcceptanceRecordShape(record), []);
  assert.equal(record.rows.unattendedBetaUpgrade["windows-arm64"].storageBackend, "sqlite");
  assert.equal(record.rows.liveProvider.windowsBuild, "10.0.26100.0");
  assert.deepEqual(record.rows.cleanInstallFirstLaunch["windows-arm64"].evidence.at(-1), {
    kind: "link",
    url: "https://github.com/goatcitadel/GoatCitadel/issues/1#c",
    attestedBy: FIXTURE_ACTOR,
  });
  assert.equal(rowPaths().length, 10);
});

test("refuses evidence that is not bound to this commit, these EXEs and these runs", () => {
  const cases = [
    ["candidate on another commit", (f) => (f.runs.candidate.head_sha = "b".repeat(40)), /candidate run tested/u],
    ["failed candidate", (f) => (f.runs.candidate.conclusion = "failure"), /candidate run did not succeed/u],
    [
      "pull-request candidate",
      (f) => (f.runs.candidate.event = "pull_request"),
      /candidate run was started by pull_request/u,
    ],
    [
      "live run from a fork",
      (f) => (f.runs.live.head_repository.full_name = "fork/GoatCitadel"),
      /live acceptance run belongs to another repository/u,
    ],
    [
      "release proof from another workflow",
      (f) => (f.runs.releaseProof.path = ".github/workflows/verification-fast.yml"),
      /release proof run is not/u,
    ],
    ["missing release proof", (f) => (f.runs.releaseProof = undefined), /release proof run is missing/u],
    [
      "EXE differs from its checksum",
      (f) => (f.evidence.installers["windows-arm64"].sidecarSha256 = "0".repeat(64)),
      /windows-arm64: the candidate EXE does not match/u,
    ],
    [
      "upgrade proof for another EXE",
      (f) => (f.evidence.betaUpgrades["windows-x64"].candidateInstallerSha256 = "0".repeat(64)),
      /windows-x64: the beta upgrade proof names another installer/u,
    ],
    [
      "upgrade proof for another commit",
      (f) => (f.evidence.betaUpgrades["windows-arm64"].candidateCommit = "b".repeat(40)),
      /windows-arm64: the beta upgrade proof names another commit/u,
    ],
    [
      "uninstall dropped profile data",
      (f) => (f.evidence.betaUpgrades["windows-x64"].retained = ["workspace"]),
      /windows-x64: the uninstall kept no record/u,
    ],
    [
      "live install of another EXE",
      (f) => (f.evidence.live.lifecycle.installerSha256 = "0".repeat(64)),
      /Live acceptance installed another EXE/u,
    ],
    [
      "live replay of another candidate run",
      (f) => (f.evidence.live.lifecycle.installerRunId = "499"),
      /replayed another candidate run/u,
    ],
    [
      "failed live provider",
      (f) => (f.evidence.live.liveProvider.status = "failed"),
      /Live provider\.json did not pass/u,
    ],
    [
      "live channel on another commit",
      (f) => (f.evidence.live.liveChannel.sourceCommit = "b".repeat(40)),
      /Live channel\.json names another commit/u,
    ],
    ["pre-1.0 tag", (f) => Object.assign(f, { version: "0.9.12", tag: "v0.9.12" }), /not a 1\.0-or-later release tag/u],
    ["tag and version disagree", (f) => (f.tag = "v1.0.1"), /tag must be v1\.0\.0/u],
    [
      "link for an unknown row",
      (f) => (f.links = { signedInstall: ["https://example.test"] }),
      /unknown row: signedInstall/u,
    ],
    ["plain http link", (f) => (f.links = { liveChannel: ["http://example.test"] }), /Links for liveChannel/u],
  ];
  for (const [name, change, expected] of cases) {
    assert.throws(() => deriveAcceptanceRecord(withChange(change)), expected, name);
  }
});

test("a stored record needs CI evidence on every row, not only operator links", () => {
  const record = fixtureRecord();
  const binding = { commit, tag: record.tag, version: record.version, repository: FIXTURE_REPOSITORY };
  const artifact = record.rows.liveChannel.evidence[0];
  for (const item of [
    null,
    {},
    { ...artifact, kind: "unknown" },
    { ...artifact, runId: 0 },
    { ...artifact, artifact: "" },
    { ...artifact, file: " " },
    { kind: "link", url: "https://example.test", attestedBy: FIXTURE_ACTOR },
  ]) {
    const invalid = structuredClone(record);
    invalid.rows.liveChannel.evidence = [item];
    const assessment = assessAcceptanceForCertificate(invalid, binding);
    assert.equal(assessment.status, "invalid");
    assert.ok(assessment.blockers.includes("Row liveChannel has no CI evidence."));
  }
  const invalidRun = structuredClone(record);
  invalidRun.rows.exactCandidateProof.evidence[0].runAttempt = null;
  assert.ok(validateAcceptanceRecordShape(invalidRun).includes("Row exactCandidateProof has no CI evidence."));
  const notPassed = structuredClone(record);
  notPassed.rows.uninstall["windows-arm64"].status = "skipped";
  assert.match(validateAcceptanceRecordShape(notPassed).join("\n"), /Row uninstall\.windows-arm64 has not passed/u);
  const noDigest = structuredClone(record);
  delete noDigest.installers["windows-arm64"];
  assert.match(validateAcceptanceRecordShape(noDigest).join("\n"), /no windows-arm64 EXE digest/u);
});

test("the evidence-runs command accepts a record at the byte limit and rejects one byte more", (t) => {
  const cli = fileURLToPath(new URL("./release-acceptance-cli.mjs", import.meta.url));
  const file = path.join(tempDir(t), "release-candidate-acceptance.json");
  const preload = path.join(path.dirname(file), "reject-unbounded-reads.cjs");
  fs.writeFileSync(
    preload,
    `const fs = require("node:fs");
const readFileSync = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (file === ${JSON.stringify(file)} || typeof file === "number") {
    throw new Error("Acceptance records must use bounded reads.");
  }
  return readFileSync(file, ...args);
};`,
  );
  const json = JSON.stringify(fixtureRecord());
  fs.writeFileSync(file, json.padEnd(MAX_ACCEPTANCE_RECORD_BYTES, " "));
  const run = () =>
    spawnSync(process.execPath, ["--require", preload, cli, "evidence-runs", "--record", file], {
      env: { ...process.env, GITHUB_OUTPUT: "" },
      encoding: "utf8",
    });
  const atLimit = run();
  assert.equal(atLimit.status, 0, atLimit.stderr);
  assert.match(atLimit.stdout, /^candidate_run=501\r?\n/u);

  fs.appendFileSync(file, " ");
  const oversized = run();
  assert.equal(oversized.status, 1, oversized.stderr);
  assert.match(oversized.stderr, /The acceptance record must be between 1 and 262144 bytes/u);
  assert.equal(oversized.stdout, "");
});

test("reads downloaded evidence, recomputing EXE digests and accepting BOM-prefixed JSON", async (t) => {
  const fixture = acceptanceFixture();
  const root = writeEvidenceTree(tempDir(t), fixture, { bom: true });
  const evidence = await readAcceptanceEvidence(root);
  assert.deepEqual(evidence, fixture.evidence);

  fs.rmSync(path.join(root, LIVE_ACCEPTANCE_ARTIFACT, "approval.json"));
  await assert.rejects(readAcceptanceEvidence(root), /missing or not a regular file/u);
});

test("the tag gate accepts only a record that still matches its runs, evidence and signer", async () => {
  const fixture = acceptanceFixture();
  const record = fixtureRecord();
  const runsById = new Map(Object.values(fixture.runs).map((run) => [run.id, run]));
  const base = {
    record,
    repository: FIXTURE_REPOSITORY,
    commit,
    tag: "v1.0.0",
    recordActor: FIXTURE_ACTOR,
    evidence: fixture.evidence,
    fetchRun: async (id) => structuredClone(runsById.get(id)),
  };
  assert.deepEqual(await verifyAcceptanceRecord(base), record);

  const tampered = structuredClone(record);
  tampered.rows.liveProvider.windowsBuild = "10.0.99999.0";
  await assert.rejects(verifyAcceptanceRecord({ ...base, record: tampered }), /no longer matches/u);

  const reRun = async (id) => ({ ...structuredClone(runsById.get(id)), run_attempt: id === 501 ? 2 : 1 });
  await assert.rejects(verifyAcceptanceRecord({ ...base, fetchRun: reRun }), /no longer matches/u);

  const swappedExe = structuredClone(fixture.evidence);
  swappedExe.installers["windows-arm64"] = { sha256: "e".repeat(64), sidecarSha256: "e".repeat(64) };
  await assert.rejects(
    verifyAcceptanceRecord({ ...base, evidence: swappedExe }),
    /beta upgrade proof names another installer/u,
  );

  await assert.rejects(verifyAcceptanceRecord({ ...base, commit: "b".repeat(40) }), /not the tag commit/u);
  await assert.rejects(verifyAcceptanceRecord({ ...base, tag: "v1.0.1" }), /not v1\.0\.1/u);
  await assert.rejects(verifyAcceptanceRecord({ ...base, recordActor: "someone-else" }), /sign-off does not match/u);
});

test("the certificate reads acceptance as recorded, missing, invalid or not required", () => {
  const binding = { tag: "v1.0.0", version: "1.0.0", commit, repository: FIXTURE_REPOSITORY };
  assert.deepEqual(assessAcceptanceForCertificate(fixtureRecord(), binding), {
    required: true,
    status: "recorded",
    blockers: [],
  });
  assert.equal(assessAcceptanceForCertificate(null, binding).status, "missing");
  assert.equal(assessAcceptanceForCertificate(fixtureRecord({ commit: "b".repeat(40) }), binding).status, "invalid");
  assert.deepEqual(assessAcceptanceForCertificate(null, { ...binding, tag: "v0.9.12", version: "0.9.12" }), {
    required: false,
    status: "not_required",
    blockers: [],
  });
});

test("downloads exactly the candidate and live artifacts the record cites", () => {
  const plan = evidenceDownloadPlan({
    repository: FIXTURE_REPOSITORY,
    candidateRun: "501",
    liveRun: "502",
    dir: "evidence",
  });
  assert.deepEqual(
    plan.map((args) => [args[2], args[6]]),
    [
      ["501", "windows-x64-unsigned-package-smoke-assets"],
      ["501", "windows-x64-beta-upgrade-proof"],
      ["501", "windows-arm64-unsigned-package-smoke-assets"],
      ["501", "windows-arm64-beta-upgrade-proof"],
      ["502", LIVE_ACCEPTANCE_ARTIFACT],
    ],
  );
  assert.ok(plan.every((args) => args[0] === "run" && args[1] === "download" && args[4] === FIXTURE_REPOSITORY));
  assert.throws(
    () => evidenceDownloadPlan({ repository: FIXTURE_REPOSITORY, candidateRun: "1;rm", liveRun: "2", dir: "x" }),
    /workflow run ID/u,
  );
  assert.throws(
    () => evidenceDownloadPlan({ repository: "bad repo", candidateRun: "1", liveRun: "2", dir: "x" }),
    /owner\/name/u,
  );
  assert.throws(() => parseCliArgs(["verify", "--unknown", "x"]), /Unknown argument/u);
});

test("the scope command tells the workflow whether a tag needs acceptance", () => {
  const cli = fileURLToPath(new URL("./release-acceptance-cli.mjs", import.meta.url));
  for (const [tag, expected] of [
    ["v1.0.0-rc.1", "true"],
    ["v0.9.12", "false"],
  ]) {
    const result = spawnSync(process.execPath, [cli, "scope", "--tag", tag], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: "" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `required=${expected}\n`);
  }
});

test("the evidence names match what the installer and live workflows upload", () => {
  const installers = workflowText("release-installers.yml");
  assert.match(
    installers,
    /name: \$\{\{ matrix\.target \}\}-unsigned-package-smoke-assets\s+path: \|\s+artifacts\/installers\/windows\/GoatCitadel-Setup-\$\{\{ matrix\.target \}\}\.exe\s+artifacts\/installers\/windows\/GoatCitadel-Setup-\$\{\{ matrix\.target \}\}\.exe\.sha256/u,
  );
  assert.match(
    installers,
    /name: \$\{\{ matrix\.target \}\}-beta-upgrade-proof\s+path: \$\{\{ runner\.temp \}\}\/beta-upgrade\/\$\{\{ matrix\.target \}\}-beta-upgrade-proof\.json/u,
  );
  assert.match(
    installers,
    new RegExp(
      `name: ${LIVE_ACCEPTANCE_ARTIFACT}\\s+path: \\|\\s+\\$\\{\\{ runner\\.temp \\}\\}/installed-live/evidence/\\*\\.json`,
      "u",
    ),
  );
  const smoke = fs.readFileSync(new URL("../packaging/smoke-windows-installer.ps1", import.meta.url), "utf8");
  assert.match(smoke, /"\$Target-beta-upgrade-proof\.json"/u);
  assert.match(smoke, /candidateInstallerSha256 = /u);
  assert.match(smoke, /Join-Path \$lifecycleEvidence "lifecycle\.json"/u);
  const live = fs.readFileSync(new URL("../packaging/windows-installed-live.mjs", import.meta.url), "utf8");
  assert.match(live, /\["provider", realProvider\], \["channel", realChannel\], \["approval", governedApproval\]/u);
  assert.match(live, /path\.join\(evidence, `\$\{name\}\.json`\)/u);
});

test("a v tag cannot reach signing or publication without the acceptance gate", () => {
  const workflow = workflowText("release-installers.yml");
  const gate = workflowJobBlock(workflow, "release-acceptance");
  assert.ok(gate, "release-acceptance job should exist");
  assert.match(
    gate,
    /if: \$\{\{ github\.event_name == 'push' && github\.repository == 'goatcitadel\/GoatCitadel' && startsWith\(github\.ref, 'refs\/tags\/v'\) \}\}/u,
  );
  assert.match(gate, /permissions:\s*\n\s*actions: read\s*\n\s*contents: read\s*\n\s*id-token: none/u);
  assert.doesNotMatch(gate, /environment:|secrets\.(?!GITHUB_TOKEN)|continue-on-error/u);
  assertInOrder(gate, [
    "release-acceptance-cli.mjs scope",
    "release-acceptance-cli.mjs select-record-run",
    `name: ${ACCEPTANCE_RECORD_ARTIFACT}\n`,
    "run-id: ${{ steps.record-run.outputs.run_id }}",
    "release-acceptance-cli.mjs evidence-runs",
    "release-acceptance-cli.mjs download-evidence",
    "release-acceptance-cli.mjs verify",
    '--record-actor "$RECORD_ACTOR"',
    "name: release-candidate-acceptance-${{ env.RELEASE_TAG }}",
  ]);
  // Every step after the tag-ref check, checkout and scope step runs only when acceptance is required.
  const requiredSteps = gate.split("\n      - name: ").slice(4);
  assert.equal(requiredSteps.length, 6);
  assert.ok(requiredSteps.every((step) => step.includes("if: ${{ steps.scope.outputs.required == 'true' }}")));

  const inputs = workflowJobBlock(workflow, "release-inputs");
  assert.match(inputs, /needs:\s*\n\s*- release-acceptance\s*\n\s*- windows\s*\n\s*- linux\s*\n\s*- macos/u);
  const assemble = workflowJobBlock(workflow, "release-assemble");
  assertInOrder(assemble, [
    "release-acceptance-cli.mjs scope",
    "name: release-candidate-acceptance-${{ env.RELEASE_TAG }}",
    "write-release-certificate.mjs",
    "--require-success",
    "--acceptance-record artifacts/release/acceptance-record/release-candidate-acceptance.json",
  ]);
});

test("no job in the release environment can use signing credentials before the acceptance gate passes", () => {
  const jobs = workflowJobs(workflowText("release-installers.yml"));
  for (const [name, { needs }] of jobs) {
    for (const need of needs) assert.ok(jobs.has(need), `${name} needs an unknown job: ${need}`);
  }
  const releaseJobs = [...jobs]
    .filter(([, { block }]) => /^ {4}environment: release$/mu.test(block))
    .map(([name]) => name);
  for (const signer of ["windows-component-sign", "windows-installer-sign", "macos-sign-notarize"]) {
    assert.ok(releaseJobs.includes(signer), `${signer} should run in the release environment`);
    assert.ok(
      jobs.get(signer).needs.includes("release-acceptance"),
      `${signer} should need release-acceptance directly`,
    );
  }
  for (const name of releaseJobs) {
    assert.ok(waitsOn(jobs, name, "release-acceptance"), `${name} should wait on release-acceptance`);
  }
});

test("the acceptance workflow records only from a dispatched branch and keeps inputs out of scripts", () => {
  const workflow = workflowText(ACCEPTANCE_WORKFLOW_FILE);
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n/mu);
  assert.doesNotMatch(workflow, /\n {2}(?:push|pull_request|schedule|workflow_run):/u);
  assert.match(workflow, /permissions:\s*\n\s*actions: read\s*\n\s*contents: read\s*\n\s*id-token: none/u);
  assert.match(
    workflow,
    /if: \$\{\{ github\.repository == 'goatcitadel\/GoatCitadel' && startsWith\(github\.ref, 'refs\/heads\/'\) \}\}/u,
  );
  const runBlocks = [...workflow.matchAll(/run: \|\n([\s\S]*?)(?=\n {6}- |\n*$)/gu)].map((match) => match[1]);
  assert.ok(runBlocks.length >= 2);
  assert.ok(
    runBlocks.every((block) => !block.includes("${{")),
    "inputs reach scripts only through env",
  );
  assert.match(workflow, /--recorded-by "\$GITHUB_ACTOR"/u);
  assert.match(
    workflow,
    /name: release-candidate-acceptance\s+path: artifacts\/release\/release-candidate-acceptance\.json/u,
  );
  for (const action of [...workflow.matchAll(/uses:\s*([^\s#]+)/gu)].map((match) => match[1])) {
    assert.match(action, /^[^@\s]+@[a-f0-9]{40}$/u, action);
  }
});
