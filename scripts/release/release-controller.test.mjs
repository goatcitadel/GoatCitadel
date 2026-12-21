import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
  confirmManualPublication,
  inspectCandidate,
  latestMainRun,
  validateControllerContext,
} from "./release-controller.mjs";
import {
  acceptanceFixture,
  fixtureRecord,
  fixtureRun,
  fixtureUpgradeProof,
  FIXTURE_REPOSITORY,
} from "./release-acceptance.fixture.mjs";

const workflow = readFileSync(
  new URL("../../.github/workflows/release-controller.yml", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
const [tagJob, manualPublisher] = workflow.split("\n  create-tag:\n")[1].split("\n  publish-manual:\n");
const repo = FIXTURE_REPOSITORY;
const api = "https://api.github.com/repos/" + repo + "/";
const commit = "a".repeat(40);
const different = "b".repeat(40);
const env = {
  GITHUB_REPOSITORY: repo,
  GITHUB_REPOSITORY_ID: "1169096639",
  GITHUB_SHA: commit,
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_WORKFLOW_REF: repo + "/.github/workflows/release-controller.yml@refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_RUN_ATTEMPT: "1",
  CANDIDATE_COMMIT: commit,
};

function data() {
  const { runs, evidence } = acceptanceFixture({ commit });
  const record = fixtureRecord({ commit });
  const run = (id, file) => fixtureRun(id, { commit, workflowPath: ".github/workflows/" + file });
  const latest = [
    run(601, "verification-fast.yml"),
    run(602, "security-trivy.yml"),
    run(603, "verification-1-0-release-proof.yml"),
    run(604, "release-candidate-acceptance.yml"),
    run(605, "windows-unsigned-upgrades.yml"),
  ];
  const all = [...latest, ...Object.values(runs)];
  for (const item of all) item.head_branch = "main";
  const checks = ["fast", "lint", "Code Mode Sandbox Canary", "release-proof-result", "legacy", "extra"].map(
    (name, i) => ({
      name,
      id: 100 + i,
      app: { id: 15368 },
      head_sha: commit,
      status: "completed",
      conclusion: "success",
    }),
  );
  const state = {
    branch: {
      protected: true,
      name: "main",
      commit: { sha: commit },
      protection: { required_status_checks: { checks: [{ context: "legacy", app_id: 15368 }] } },
    },
    rules: [
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "extra", integration_id: 15368 }] },
      },
    ],
    refs: [],
    latest,
    all,
    checks,
    record,
    evidence,
    runs,
    readUpgrade: (key, target) => fixtureUpgradeProof(record, key, target),
    last: (file) => latest.find((item) => item.path === ".github/workflows/" + file),
    get(resource) {
      const url = new URL(resource, api);
      if (resource === "branches/main") return this.branch;
      if (resource === "rules/branches/main") return this.rules;
      if (resource.startsWith("git/matching-refs/tags/")) return this.refs;
      if (resource.startsWith("commits/" + commit + "/check-runs?")) {
        const matches = checks.filter((item) => item.name === url.searchParams.get("check_name"));
        return { total_count: matches.length, check_runs: matches };
      }
      const byId = /^actions\/runs\/(\d+)$/u.exec(resource);
      if (byId) return all.find((item) => item.id === Number(byId[1]));
      const byFile = /^actions\/workflows\/([^/]+)\/runs\?/u.exec(resource);
      if (byFile && url.searchParams.get("head_sha") === commit) return { workflow_runs: [state.last(byFile[1])] };
      assert.fail("Unexpected read " + resource);
    },
  };
  return state;
}

function inspect(state, delivery = "signed") {
  return inspectCandidate({
    env: { ...env, RELEASE_DELIVERY: delivery },
    version: "1.0.0",
    get: (path) => state.get(path),
    latestRun: state.last,
    loadEvidence(acceptance, matrix) {
      assert.equal(acceptance, 604);
      assert.equal(matrix, 605);
      return state;
    },
  });
}

test("the read-only job is the default and the write job has an independent approval and no checkout", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:/mu);
  assert.doesNotMatch(workflow, /^  (?:push|pull_request|workflow_run|schedule|workflow_call):/mu);
  assert.match(workflow, /create_tag:[\s\S]*?type: boolean\s+default: false/u);
  assert.match(workflow, /actions: read\s+checks: read\s+contents: read\s+id-token: none/u);
  assert.match(
    tagJob,
    /needs: \[preflight, manual-package\][\s\S]*inputs\.create_tag &&[\s\S]*github\.ref_protected && github\.run_attempt == 1/u,
  );
  assert.match(tagJob, /environment: release-controller/u);
  assert.match(tagJob, /"v1\.0\.0@\$GITHUB_SHA"[\s\S]*actions\/create-github-app-token@[0-9a-f]{40}/u);
  assert.match(tagJob, /repositories: GoatCitadel\s+permission-contents: write/u);
  assert.doesNotMatch(tagJob, /checkout@|run download|scripts\/|id-token: write|secrets: inherit|git push|gh release/u);
  assert.doesNotMatch(workflow.split("\n  create-tag:\n")[0], /secrets\.|: write|environment:/u);
  assert.equal(tagJob.match(/secrets\./gu)?.length, 1);
  assert.match(workflow, /default: signed\s+options:\s+- signed\s+- unsigned-manual/u);
  assert.match(workflow, /inputs\.delivery == 'unsigned-manual' && needs\.manual-package\.result == 'success'/u);
  assert.match(tagJob, /"\$ENABLED" == true && "\$AUTHORIZATION" == "1\.0\.0@\$GITHUB_SHA"/u);
  assert.match(tagJob, /"\$PACKAGE_TAG" == 1\.0\.0/u);
  assert.match(
    manualPublisher,
    /needs\.create-tag\.result == 'success' && inputs\.create_tag && inputs\.delivery == 'unsigned-manual'/u,
  );
  assert.match(manualPublisher, /environment: unsigned-release/u);
  assert.match(manualPublisher, /"\$APPROVAL" == "1\.0\.0@\$GITHUB_SHA:\$DIGEST"/u);
  assert.match(manualPublisher, /artifact-ids: \$\{\{ needs\.manual-package\.outputs\.artifact \}\}/u);
  assert.doesNotMatch(manualPublisher, /id-token: write|APP_PRIVATE_KEY|SIGNING|release-installers/u);
  assert.equal(workflow.match(/method: 'POST'/gu)?.length, 1);
  assert.doesNotMatch(workflow, /\b(?:PATCH|DELETE|PUT)\b|\/releases\b|--force/u);
});

test("rejects wrong branch, repository, workflow, event, target, stale SHA and version before reading evidence", () => {
  for (const change of [
    { RELEASE_DELIVERY: "unknown" },
    { GITHUB_REPOSITORY: "someone/fork" },
    { GITHUB_REPOSITORY_ID: "1234" },
    { GITHUB_REF: "refs/heads/dev" },
    { GITHUB_WORKFLOW_REF: "another.yml" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REF_PROTECTED: "false" },
    { CANDIDATE_COMMIT: different },
    { GITHUB_SHA: "short", CANDIDATE_COMMIT: "short" },
  ])
    assert.throws(() => validateControllerContext({ ...env, ...change }, "1.0.0"), /protected main/u);
  for (const version of ["1.0.0-rc.3", "1.0.1", "0.9.18", "1.0.0\n"]) {
    assert.throws(() => validateControllerContext(env, version), /protected main/u);
  }
});

test("preflight covers both the original acceptance evidence and the newest release-proof attempt", async () => {
  const state = data();
  let checked = 0;
  state.readUpgrade = (key, target) => {
    checked += 1;
    return fixtureUpgradeProof(state.record, key, target);
  };
  const proof = await inspect(state);
  assert.equal(proof.commit, commit);
  assert.equal(proof.tag, "v1.0.0");
  assert.equal(checked, 12);
  assert.deepEqual(proof.installers, state.record.installers);
  assert.equal(proof.checks.length, 6);
  assert.equal(proof.runs.length, 8);
  assert.equal(proof.runs.find((run) => run.id === 503).latest, false);
  assert.equal(proof.runs.find((run) => run.id === 603).latest, true);
});

test("a newer RC tag cannot mask main or make a failed or pending main look green", async () => {
  const file = "verification-1-0-release-proof.yml";
  const main = data().last(file);
  const tag = { ...main, id: 803, head_branch: "1.0.0-rc.5", event: "push" };
  const other = { ...main, id: 802, head_branch: "topic" };
  const select = (runs) =>
    latestMainRun(file, commit, "test", async (url) => {
      assert.equal(url.searchParams.get("branch"), "main");
      assert.equal(url.searchParams.get("head_sha"), commit);
      return Response.json({ workflow_runs: runs });
    });
  assert.equal((await select([tag, other, main])).id, main.id);
  assert.equal(await select([tag, other]), null);
  const interleaved = (before) => (state) => {
    const get = state.get.bind(state);
    state.get = (path) => {
      const response = get(path);
      if (!path.startsWith("actions/workflows/" + file + "/runs?")) return response;
      assert.equal(new URL(path, api).searchParams.get("branch"), "main");
      return { workflow_runs: [...before, ...response.workflow_runs] };
    };
  };
  const valid = await exerciseWriter({ change: interleaved([tag, other]) });
  assert.ifError(valid.error);
  assert.equal(valid.writes.length, 1);
  for (const change of [{ status: "in_progress", conclusion: null }, { conclusion: "failure" }]) {
    const newer = { ...main, id: 801, ...change };
    assert.equal((await select([tag, newer, main])).id, newer.id);
    const state = data();
    Object.assign(state.last(file), newer);
    await assert.rejects(inspect(state), /successful/u);
    const blocked = await exerciseWriter({ change: interleaved([tag, newer]) });
    assert.match(blocked.error.message, /superseded/u);
    assert.equal(blocked.writes.length, 0);
  }
});

const changedEvidence = {
  "moved main": (s) => {
    s.branch.commit.sha = different;
  },
  "unprotected main": (s) => {
    s.branch.protected = false;
  },
  "existing tag": (s) => {
    s.refs.push({ ref: "refs/tags/v1.0.0" });
  },
  "unprefixed stable name": (s) => {
    s.refs.push({ ref: "refs/tags/1.0.0" });
  },
  "missing legacy check": (s) => {
    s.checks.splice(4, 1);
  },
  "untrusted check source": (s) => {
    s.checks[0].app.id = 900;
  },
  "new failed duplicate check": (s) => {
    s.checks.push({ ...s.checks[1], id: 999, conclusion: "failure" });
  },
  "skipped ruleset check": (s) => {
    s.checks.at(-1).conclusion = "skipped";
  },
  "missing fast proof": (s) => {
    s.latest.shift();
  },
  "direct Trivy failure": (s) => {
    s.latest[1].conclusion = "failure";
  },
  "pull request proof": (s) => {
    s.latest[2].event = "pull_request";
  },
  "wrong proof SHA": (s) => {
    s.latest[2].head_sha = different;
  },
  "wrong proof branch": (s) => {
    s.latest[2].head_branch = "topic";
  },
  "in-progress acceptance": (s) => {
    s.latest[3].status = "in_progress";
  },
  "second matrix attempt": (s) => {
    s.latest[4].run_attempt += 1;
  },
  "wrong matrix source": (s) => {
    s.latest[4].head_repository.full_name = "third-party/fork";
  },
  "changed evidence attempt": (s) => {
    s.runs.candidate.run_attempt += 1;
  },
  "invalid acceptance actor": (s) => {
    s.record.recordedBy = "different";
  },
  "bad installed hash": (s) => {
    s.evidence.installers["windows-arm64"].sha256 = "0".repeat(64);
  },
  "mismatched matrix": (s) => {
    s.readUpgrade = (key, target) => ({
      ...fixtureUpgradeProof(s.record, key, target),
      candidateInstallerSha256: "0".repeat(64),
    });
  },
};

test("missing, failed, stale and unrelated proofs cannot pass preflight", async (t) => {
  for (const [reason, change] of Object.entries(changedEvidence)) {
    await t.test(reason, async () => {
      const state = data();
      change(state);
      await assert.rejects(inspect(state));
    });
  }
});

// Execute the actual no-checkout writer with a recording transport. The context
// has no ambient network, process credentials, filesystem or command runner.
async function exerciseWriter({
  change,
  override,
  postStatus = 201,
  wrongReadback = false,
  timeout = false,
  delivery = "signed",
} = {}) {
  const state = data();
  const proof = await inspect(state, delivery);
  change?.(state);
  const source = tagJob.split("node --input-type=module <<'JS'\n")[1].split("\n          JS")[0];
  const writes = [];
  const ref = "refs/tags/" + proof.tag;
  const refData = { ref, object: { type: "commit", sha: commit } };
  const context = {
    AbortSignal,
    process: {
      env: {
        ...env,
        SNAPSHOT: JSON.stringify(proof),
        RELEASE_DELIVERY: delivery,
        AUTHORIZATION: proof.tag + "@" + commit,
        BOT_ID: "123",
        APP_SLUG: "dedicated",
        READ_TOKEN: "read-only",
        APP_TOKEN: "one-installation",
        ...override,
      },
    },
    async fetch(url, options) {
      assert.equal(options.redirect, "error");
      if (options.method) {
        writes.push([url, options.method, JSON.parse(options.body), options.headers.authorization]);
        if (timeout) throw new Error("unknown outcome");
        return { status: postStatus, json: () => refData };
      }
      assert.equal(options.headers.authorization, "Bearer read-only");
      if (url === "https://api.github.com/users/dedicated%5Bbot%5D") {
        return { ok: true, json: () => ({ type: "Bot", id: 123 }) };
      }
      assert.ok(url.startsWith(api));
      if (url === api + "git/ref/tags/" + proof.tag) {
        return {
          ok: true,
          json: () => (wrongReadback ? { ref, object: { type: "commit", sha: different } } : refData),
        };
      }
      return { ok: true, json: () => state.get(url.slice(api.length)) };
    },
  };
  try {
    await runInNewContext("(async () => {\n" + source + "\n})()", context);
    return { writes };
  } catch (error) {
    return { writes, error };
  }
}

test("only one exact ref creation is requested and the returned SHA is checked", async () => {
  const { error, writes } = await exerciseWriter();
  assert.ifError(error);
  assert.deepEqual(writes, [
    [api + "git/refs", "POST", { ref: "refs/tags/v1.0.0", sha: commit }, "Bearer one-installation"],
  ]);
});

test("publication rechecks the tag-triggered proof separately from main and the approved attempt", async () => {
  const state = data();
  const proof = await inspect(state, "unsigned-manual");
  const releaseProof = "verification-1-0-release-proof.yml";
  const tagProof = { ...state.last(releaseProof), event: "push", head_branch: "1.0.0", id: 700 };
  const ref = { ref: "refs/tags/1.0.0", object: { type: "commit", sha: commit } };
  const get = (resource) => {
    if (resource === "git/ref/tags/1.0.0") return ref;
    if (resource.includes("branch=1.0.0")) return { workflow_runs: [state.last(releaseProof), tagProof] };
    return state.get(resource);
  };
  await confirmManualPublication(proof, get);
  for (const [target, field, value] of [
    [ref.object, "sha", different],
    [ref.object, "type", "tag"],
    [tagProof, "event", "workflow_dispatch"],
    [tagProof, "status", "in_progress"],
    [tagProof, "conclusion", "failure"],
    [state.checks[0], "conclusion", "skipped"],
    [state.last(releaseProof), "run_attempt", 2],
    [state.branch.commit, "sha", different],
  ]) {
    const prior = target[field];
    target[field] = value;
    await assert.rejects(confirmManualPublication(proof, get));
    target[field] = prior;
  }
  state.refs.push({ ref: "refs/tags/v1.0.0" });
  await assert.rejects(confirmManualPublication(proof, get));
});

test("manual approval can create only the bare tag and cannot authorize the signed path", async () => {
  const delivery = "unsigned-manual";
  const { error, writes } = await exerciseWriter({ delivery });
  assert.ifError(error);
  assert.deepEqual(writes, [
    [api + "git/refs", "POST", { ref: "refs/tags/1.0.0", sha: commit }, "Bearer one-installation"],
  ]);
  for (const options of [
    { delivery, override: { AUTHORIZATION: "v1.0.0@" + commit } },
    { delivery, override: { RELEASE_DELIVERY: "signed", AUTHORIZATION: "v1.0.0@" + commit } },
    { delivery, change: changedEvidence["existing tag"] },
    { delivery, change: changedEvidence["unprefixed stable name"] },
    { override: { AUTHORIZATION: "1.0.0@" + commit } },
    { override: { RELEASE_DELIVERY: "unknown" } },
  ]) {
    const blocked = await exerciseWriter(options);
    assert.ok(blocked.error);
    assert.equal(blocked.writes.length, 0);
  }
});

test("the App cannot act on stale approval, a new requirement or changed proof", async () => {
  for (const override of [
    { AUTHORIZATION: "" },
    { AUTHORIZATION: "v1.0.0@" + different },
    { BOT_ID: "456" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { APP_TOKEN: "" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_SHA: different },
    { SNAPSHOT: "{}" },
  ]) {
    const result = await exerciseWriter({ override });
    assert.ok(result.error);
    assert.equal(result.writes.length, 0);
  }
  for (const [reason, change] of Object.entries({
    ...changedEvidence,
    "new rule": (s) => {
      s.rules[0].parameters.required_status_checks.push({ context: "new gate" });
    },
    "proof superseded": (s) => {
      s.latest[0] = { ...s.latest[0], id: 998 };
    },
  })) {
    // These are local artifact tests. The writer checks their immutable source run IDs and attempts.
    if (["invalid acceptance actor", "bad installed hash", "mismatched matrix"].includes(reason)) continue;
    const result = await exerciseWriter({ change });
    assert.ok(result.error, reason);
    assert.equal(result.writes.length, 0, reason);
  }
});

test("conflict, timeout and wrong readback stop without updating, deleting or retrying", async () => {
  for (const options of [{ postStatus: 422 }, { timeout: true }, { wrongReadback: true }]) {
    const result = await exerciseWriter(options);
    assert.ok(result.error);
    assert.equal(result.writes.length, 1);
  }
});
