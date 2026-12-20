import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HOSTILE_SANDBOX_ARTIFACT_NAME,
  HOSTILE_SANDBOX_LANE_SPEC,
  HOSTILE_SANDBOX_PROOF_FILE_NAME,
  RELEASE_PROOF_WORKFLOW_FILE,
  describeProofRunMismatch,
  locateHostileSandboxProof,
  selectHostileSandboxProofRun,
} from "./hostile-sandbox-proof-artifact.mjs";
import { REQUIRED_LANE_SPECS } from "./release-proof-policy.mjs";

const commit = "a".repeat(40);

function releaseProofRun(overrides = {}) {
  return {
    status: "success",
    conclusion: "success",
    html_url: "https://example.test/run",
    id: 77,
    run_attempt: 3,
    head_sha: commit,
    ...overrides,
  };
}

function makeArtifactDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goat-hostile-proof-artifact-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeProof(
  root,
  runDirectory,
  githubRun = { commit, repository: "goatcitadel/GoatCitadel", runId: "77", attempt: "3" },
) {
  const file = path.join(root, runDirectory, "diagnostics", HOSTILE_SANDBOX_PROOF_FILE_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ githubRun }));
  return file;
}

test("selects the exact-SHA release-proof run and attempt the certificate writer cites", async () => {
  const requested = [];
  const selected = await selectHostileSandboxProofRun({
    commit,
    readWorkflowRun: async (workflowFile) => {
      requested.push(workflowFile);
      return releaseProofRun();
    },
  });
  assert.deepEqual(requested, [RELEASE_PROOF_WORKFLOW_FILE]);
  assert.deepEqual(selected, { runId: 77, runAttempt: 3, headSha: commit });
});

test("refuses to cite a failed, missing, other-commit or attempt-less release-proof run", async () => {
  for (const [name, run] of [
    ["failed", releaseProofRun({ status: "failure", conclusion: "failure" })],
    ["missing", { status: "missing", conclusion: null, html_url: null, id: null, run_attempt: null, head_sha: null }],
    ["other-commit", releaseProofRun({ head_sha: "b".repeat(40) })],
    ["no-attempt", releaseProofRun({ run_attempt: null })],
  ]) {
    await assert.rejects(
      selectHostileSandboxProofRun({ commit, readWorkflowRun: async () => run }),
      /release-proof run/u,
      name,
    );
  }
});

test("locates the one proof file inside the downloaded lane artifact", (t) => {
  const root = makeArtifactDir(t);
  fs.writeFileSync(path.join(root, "latest-run.json"), "{}");
  const proof = writeProof(root, "code-mode-hostile-sandbox-20261130");
  fs.mkdirSync(path.join(root, "review-only", "diagnostics"), { recursive: true });
  assert.equal(locateHostileSandboxProof(root), proof);
});

test("fails closed when the artifact holds no proof or more than one", (t) => {
  const empty = makeArtifactDir(t);
  assert.throws(() => locateHostileSandboxProof(empty), /found 0/u);

  const twice = makeArtifactDir(t);
  writeProof(twice, "first-run");
  writeProof(twice, "second-run");
  assert.throws(() => locateHostileSandboxProof(twice), /found 2/u);
});

test("refuses a proof that is a link or a directory", (t) => {
  const asDirectory = makeArtifactDir(t);
  fs.mkdirSync(path.join(asDirectory, "run", "diagnostics", HOSTILE_SANDBOX_PROOF_FILE_NAME), { recursive: true });
  assert.throws(() => locateHostileSandboxProof(asDirectory), /regular, unlinked file/u);

  const hardLinked = makeArtifactDir(t);
  const original = writeProof(hardLinked, "run");
  fs.linkSync(original, path.join(hardLinked, "copy.json"));
  assert.throws(() => locateHostileSandboxProof(hardLinked), /regular, unlinked file/u);
});

test("explains a proof from another run attempt without accepting it", (t) => {
  const root = makeArtifactDir(t);
  const proof = writeProof(root, "run");
  assert.equal(describeProofRunMismatch(proof, { runId: 77, runAttempt: 3, commit }), null);
  assert.match(
    describeProofRunMismatch(proof, { runId: 77, runAttempt: 4, commit }),
    /names run 77 attempt 3[\s\S]*cites run 77 attempt 4[\s\S]*Re-run the whole release-proof workflow/u,
  );
  assert.match(describeProofRunMismatch(proof, { runId: 78, runAttempt: 3, commit }), /stays blocked/u);
});

test("the workflow downloads the selected run's lane artifact and passes its proof to the writer", () => {
  const releaseWorkflow = fs.readFileSync(
    new URL("../../.github/workflows/release-installers.yml", import.meta.url),
    "utf8",
  );
  const proofWorkflow = fs.readFileSync(
    new URL(`../../.github/workflows/${RELEASE_PROOF_WORKFLOW_FILE}`, import.meta.url),
    "utf8",
  );
  const writer = fs.readFileSync(new URL("./write-release-certificate.mjs", import.meta.url), "utf8");
  const scenario = fs.readFileSync(
    new URL("../verification/lib/scenarios/code-mode-sandbox-lanes.mjs", import.meta.url),
    "utf8",
  );

  // The helper selects the same lane, from the same workflow, as the writer.
  assert.match(writer, /specs: REQUIRED_LANE_SPECS/u);
  const lane = REQUIRED_LANE_SPECS.find((spec) => spec.name === HOSTILE_SANDBOX_LANE_SPEC.name);
  assert.equal(lane?.workflowFile, RELEASE_PROOF_WORKFLOW_FILE);
  assert.equal(lane.required, true);
  assert.equal(lane.releaseProofCovered, true);

  // The lane writes the proof under its verification run and uploads artifacts/verification.
  assert.match(
    proofWorkflow,
    /laneScript: verify:code-mode:hostile-sandbox\s+artifactSlug: code-mode-hostile-sandbox\s+runner: windows-latest/u,
  );
  assert.match(
    proofWorkflow,
    /name: verification-release-proof-\$\{\{ matrix\.artifactSlug \}\}-artifacts\s+path: artifacts\/verification/u,
  );
  assert.equal(HOSTILE_SANDBOX_ARTIFACT_NAME, "verification-release-proof-code-mode-hostile-sandbox-artifacts");
  assert.match(
    scenario,
    /path\.join\(context\.artifactRoot, "diagnostics", "code-mode-hostile-sandbox-proof\.json"\)/u,
  );

  const assemble = releaseWorkflow.match(
    /\n {2}release-assemble:\n([\s\S]*?)(?=\n {2}release-certificate-sign:\n)/u,
  )?.[1];
  assert.ok(assemble, "release-assemble job should exist");
  const order = [
    "hostile-sandbox-proof-artifact.mjs select-run",
    `name: ${HOSTILE_SANDBOX_ARTIFACT_NAME}`,
    "run-id: ${{ steps.hostile-sandbox-run.outputs.run_id }}",
    "hostile-sandbox-proof-artifact.mjs locate",
    '--run-attempt "$PROOF_RUN_ATTEMPT"',
    "HOSTILE_SANDBOX_PROOF: ${{ steps.hostile-sandbox-proof.outputs.proof_file }}",
    "write-release-certificate.mjs",
    '--hostile-sandbox-proof "$HOSTILE_SANDBOX_PROOF"',
  ].map((marker) => {
    const index = assemble.indexOf(marker);
    assert.notEqual(index, -1, `release-assemble is missing ${marker}`);
    return index;
  });
  assert.deepEqual(
    order,
    [...order].sort((left, right) => left - right),
  );
  assert.match(assemble, /PROOF_RUN_ATTEMPT: \$\{\{ steps\.hostile-sandbox-run\.outputs\.run_attempt \}\}/u);
  assert.doesNotMatch(assemble, /continue-on-error/u);
});
