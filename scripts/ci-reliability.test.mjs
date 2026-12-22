import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { failedAttempts, matchArtifact, readEvidence, readEvidenceZip } from "./ci-attempt-evidence.mjs";
import { collectReport, inspectEvidence, markdown } from "./ci-reliability.mjs";
import { createDeflatedZip } from "./verification/test-support/deflated-zip.mjs";

const sha = "a".repeat(40);
const run = { id: 1, head_sha: sha, name: "Verification Fast", run_attempt: 3, conclusion: "success" };
const first = {
  id: 101,
  name: "Tests (gateway-3)",
  run_id: run.id,
  head_sha: sha,
  run_attempt: 1,
  conclusion: "failure",
  started_at: "2026-12-22T01:00:00Z",
  completed_at: "2026-12-22T01:10:00Z",
  labels: ["ubuntu-24.04"],
};
const last = { ...first, id: 103, run_attempt: 3, conclusion: "success" };
const artifact = {
  name: "verification-fast-part-tests-gateway-3",
  id: 11,
  workflow_run: { id: run.id, head_sha: sha },
  size_in_bytes: 234,
  created_at: "2026-12-22T01:09:59Z",
};

test("recovery requires a unique later job in the same workflow run and revision", () => {
  for (const change of [
    { run_id: 2 },
    { head_sha: "b" },
    { name: "Tests (ui)" },
    { conclusion: "skipped" },
    { run_attempt: 1 },
  ]) {
    assert.equal(failedAttempts(run, [first, { ...last, ...change }])[0].recovered, undefined);
  }
  assert.equal(failedAttempts(run, [first, last, { ...last, id: 104 }])[0].recovered, undefined);
  assert.equal(failedAttempts(run, [last, first])[0].recovered, last);
});

test("same-named artifacts require an exact job window, run and revision", async () => {
  const retry = { ...artifact, id: 12, created_at: "2026-12-22T01:17:00Z" };
  const other = { ...artifact, workflow_run: { id: 1, head_sha: "b" } };
  assert.equal(matchArtifact(first, [other, retry, artifact], artifact.name), artifact);
  assert.equal(matchArtifact(first, [other, retry], artifact.name), undefined);
  assert.equal(matchArtifact(first, [artifact, { ...artifact, id: 13 }], artifact.name), undefined);
  for (const [change, expected] of [
    [{ expired: true }, "expired artifact"],
    [{ size_in_bytes: 26 * 1024 * 1024 }, "oversized artifact"],
  ]) {
    const result = await readEvidence(first, [{ ...artifact, ...change }], artifact.name);
    assert.equal(result.artifactId, 11);
    assert.equal(result.gap, expected);
  }
});

test("read only digest-verified relevant evidence with an expansion bound", async () => {
  const digest = (data) => "sha256:" + createHash("sha256").update(data).digest("hex");
  const data = createDeflatedZip("a/diagnostics/test.stderr.log", Buffer.from("example"));
  assert.equal((await readEvidenceZip(data, digest(data))).get("a/diagnostics/test.stderr.log"), "example");
  await assert.rejects(readEvidenceZip(data, "sha256:bad"), /digest/);
  const ignored = createDeflatedZip("a/code.js", Buffer.from("example"));
  assert.equal((await readEvidenceZip(ignored, digest(ignored))).size, 0);
  const large = createDeflatedZip("review.json", Buffer.alloc(4 * 1024 * 1024 + 1));
  await assert.rejects(readEvidenceZip(large, digest(large)), /oversized/);
});

const logs = (id, ms) =>
  new Map([
    ["run/manifest.json", JSON.stringify({ scenarios: [{ id, status: "failed", durationMs: 120000 }] })],
    ["run/diagnostics/" + id + ".stdout.log", "packages/core test:coverage: × private title " + ms + "ms\n"],
    [
      "run/diagnostics/" + id + ".stderr.log",
      "packages/core test:coverage: \u001b[31m FAIL \u001b[39m |policy| src/api/file.test.ts > suite > private title\nError: Test timed out in 15000ms.\n",
    ],
  ]);

test("recurrence counts separate runs, preserves original failures and omits raw titles", async () => {
  const attempts = (current) => ({
    missing: [],
    artifacts: [artifact],
    failures:
      current.id === 1
        ? [
            { job: first, recovered: last },
            { job: { ...first, id: 102, run_attempt: 2 }, recovered: last },
            {
              job: {
                ...first,
                id: 104,
                name: "fast",
                steps: [{ name: "Enforce upstream job results", conclusion: "failure" }],
              },
            },
          ]
        : [{ job: { ...first, run_id: 2, id: 201, name: "Tests (gateway-1)" } }],
  });
  const evidence = async (job, _, name) => {
    assert.equal(name, "verification-fast-part-tests-gateway-" + (job.id === 201 ? "1" : "3"));
    return { artifactId: job.id + 10, files: logs("fast.test.gateway.shard" + job.id, job.id + 15000) };
  };
  const single = await collectReport([run, run], { attempts, evidence });
  assert.equal(single.recurring, 0);
  assert.equal(single.rows.length, 2);
  const report = await collectReport([run, { ...run, id: 2, conclusion: "failure" }], { attempts, evidence });
  assert.equal(report.recurring, 1);
  assert.deepEqual(
    report.rows.map((x) => x.distinctRuns),
    [2, 2, 2],
  );
  assert.deepEqual(
    report.rows.map((x) => x.attempt),
    [1, 2, 1],
  );
  assert.deepEqual(
    report.rows.map((x) => x.recovery?.attempt),
    [3, 3, undefined],
  );
  assert.equal(report.rows[0].testMs, 15101);
  assert.equal(report.rows[0].scenarioMs, 120000);
  assert.equal(report.rows[0].jobMs, 600000);
  assert.equal(report.rows[0].runner, "ubuntu-24.04");
  assert.equal(report.rows[0].reason, "test timeout");
  assert.equal(report.rows[0].artifactId, 111);
  assert.doesNotMatch(JSON.stringify(report), /private title/);
  assert.match(markdown(report), /runs\/1\/job\/101/);
});

test("ambiguous duration and missing evidence remain explicit", async () => {
  const files = logs("fast.test.libraries", 1123);
  files.set("run/diagnostics/fast.test.libraries.extra.log", "× private title 1070ms");
  assert.equal(inspectEvidence(files).findings[0].testMs, undefined);
  const report = await collectReport([run], {
    attempts: () => ({ missing: [2], artifacts: [], failures: [{ job: first }] }),
    evidence: async () => ({ gap: "missing or ambiguous artifact" }),
    readLog: () => "",
  });
  assert.equal(report.rows[0].gap, "missing or ambiguous artifact");
  assert.equal(report.rows[0].recovery, undefined);
  assert.equal(report.gaps[0].attempt, 2);
  assert.equal(report.recurring, 0);
});

test("checks without scenario records retain build, baseline and infrastructure diagnostics", () => {
  for (const [line, reason] of [
    ["error TS2322: type mismatch", "build failure"],
    ["missing_baseline", "missing baseline"],
    ["ERR_PNPM_FETCH_403", "package access denied"],
    ["docker.io returned 429", "registry throttling"],
    ["Hostile sandbox canary launch timed out after 120000ms", "canary launch timeout"],
    ['step "launch managed Chrome" did not finish within 20000ms', "Chrome startup timeout"],
  ]) {
    const result = inspectEvidence(
      new Map([
        ["manifest.json", "{}"],
        ["diagnostics/workspace-build.log", line],
      ]),
    );
    assert.equal(result.findings[0].reason, reason);
    assert.equal(result.gap, "no failed scenario");
  }
});

test("a single scenario may use a differently named proof log without attributing it to unrelated scenarios", () => {
  const id = "sandbox.promotion";
  const files = new Map([
    ["review.json", JSON.stringify({ items: [{ scenarioId: id, summary: "canaries failed" }] })],
    ["diagnostics/sandbox.proof.stdout.log", "canary launch timed out after 120000ms"],
  ]);
  assert.equal(inspectEvidence(files).findings[0].reason, "canary launch timeout");
  files.set("manifest.json", JSON.stringify({ scenarios: [{ id: "other", status: "failed" }] }));
  assert.deepEqual(
    inspectEvidence(files).findings.map((x) => x.reason),
    ["scenario failure", "scenario failure"],
  );
});

test("missing manifests can use bounded failure markers without exposing the job log", async () => {
  const data = await collectReport([run], {
    attempts: () => ({ missing: [], artifacts: [], failures: [{ job: first }] }),
    evidence: async () => ({ files: new Map([["review.json", '{"items":[{"scenarioId":"memory-truth.manifest"}]}']]) }),
    readLog: (job) => {
      assert.equal(job.id, first.id);
      return "Error: Failed to build verification UI private-output";
    },
  });
  assert.equal(data.rows[0].reason, "build failure");
  assert.equal(data.rows[0].gap, "no failed scenario");
  assert.doesNotMatch(JSON.stringify(data), /private-output/);
});

for (const step of ["Verify artifact redaction", "Merge verification manifests"]) {
  test(`fast retains an independent ${step} failure alongside a failed shard`, async () => {
    const gate = {
      ...first,
      id: 5,
      name: "fast",
      steps: [
        { name: step, conclusion: "failure" },
        { name: "Enforce upstream job results", conclusion: "failure" },
      ],
    };
    const data = await collectReport([run], {
      attempts: () => ({ missing: [], artifacts: [], failures: [{ job: first }, { job: gate }] }),
      evidence: async () => ({ gap: "missing or ambiguous artifact" }),
      readLog: () => "",
    });
    assert.equal(data.rows.length, 2);
    assert.equal(data.rows[1].step, step);
  });
}

test("a failing beforeAll retains the file without inventing a test name or timing", () => {
  const files = new Map([
    [
      "diagnostics/policy.stderr.log",
      "FAIL  |policy| src/engine.test.ts [ src/engine.test.ts ]\nError: Hook timed out in 10000ms.",
    ],
  ]);
  const [failure] = inspectEvidence(files).findings;
  assert.equal(failure.file, "engine.test.ts");
  assert.equal(failure.reason, "hook timeout");
  assert.equal(failure.testMs, undefined);
});

test("a baseline coverage mismatch requires actual missing files to count as missing", () => {
  for (const missingFiles of [[], ["fixture.png"]]) {
    const files = new Map([
      ["diagnostics/visual-baseline-coverage.json", JSON.stringify({ missingFiles, unexpectedFiles: ["other.png"] })],
    ]);
    assert.equal(inspectEvidence(files).findings[0]?.reason, missingFiles.length ? "missing baseline" : undefined);
  }
});
