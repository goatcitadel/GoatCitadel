import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publishManual, verifyManualPackage } from "./windows-manual-stable.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const repo = "goatcitadel/GoatCitadel";
const tag = "1.0.0";
const commit = "a".repeat(40);
const api = "repos/" + repo + "/releases";

function fixture(t, modify = () => {}) {
  const directory = mkdtempSync(join(tmpdir(), "manual-release-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const installers = {};
  const files = { "INSTALL.md": "Unsigned. Verify before installing.\n", "goatcitadel-v1.0.0.cyclonedx.json": "{}" };
  for (const platform of ["windows-x64", "windows-arm64"]) {
    const fileName = "GoatCitadel-Setup-" + platform + ".exe";
    files[fileName] = "test-" + platform;
    const sha256 = hash(files[fileName]);
    files[fileName + ".sha256"] = sha256 + " *" + fileName + "\n";
    installers[platform] = { fileName, sha256 };
  }
  const runs = [{ file: "windows-unsigned-upgrades.yml", latest: true, id: 12, attempt: 1 }];
  const proof = { commit, tag, installers, runs };
  const manifest = {
    schemaVersion: 1,
    tag,
    version: tag,
    commit,
    publisherSigned: false,
    channel: "stable",
    updateMode: "manual",
    installers,
    upgradeRun: "12",
    upgradeAttempt: "1",
  };
  modify(files, manifest);
  files["windows-unsigned.json"] = JSON.stringify(manifest);
  files.SHA256SUMS = Object.entries(files)
    .map(([name, data]) => hash(data) + "  " + name + "\n")
    .join("");
  for (const [name, data] of Object.entries(files)) writeFileSync(join(directory, name), data);
  const digest = hash(files.SHA256SUMS);
  const temp = mkdtempSync(join(tmpdir(), "manual-readback-fixture-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = {
    GITHUB_REPOSITORY: repo,
    GITHUB_REPOSITORY_ID: "1169096639",
    GITHUB_SHA: commit,
    RUNNER_TEMP: temp,
    GITHUB_WORKFLOW_REF: repo + "/.github/workflows/release-controller.yml@refs/heads/main",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_RUN_ATTEMPT: "1",
    SNAPSHOT: JSON.stringify(proof),
    DIGEST: digest,
    APPROVAL: tag + "@" + commit + ":" + digest,
  };
  // No network or gh executable. Record every write and refuse any unrecognized operation.
  const writes = [];
  const state = { releases: [], checks: 0 };
  const gh = (...args) => {
    const [action, verb, name] = args;
    const [release] = state.releases;
    if (action === "api" && verb === api + "?per_page=100") return JSON.stringify([state.releases]);
    if (action === "api" && [api + "/81", api + "/tags/1.0.0", api + "/latest"].includes(verb))
      return JSON.stringify(release);
    if (action === "release" && verb === "create") {
      assert.equal(name, tag);
      assert.ok(args.includes("--draft") && args.includes("--verify-tag"));
      assert.equal(args[args.indexOf("--target") + 1], commit);
      assert.ok(!args.includes("--prerelease"));
      assert.deepEqual(
        args.slice(-8).sort(),
        Object.keys(files)
          .map((file) => join(directory, file))
          .sort(),
      );
      writes.push("draft");
      state.releases.push({
        id: 81,
        tag_name: tag,
        name: args[args.indexOf("--title") + 1],
        draft: true,
        prerelease: false,
        body: readFileSync(args[args.indexOf("--notes-file") + 1], "utf8"),
        assets: Object.entries(files).map(([name, data]) => ({
          name,
          state: "uploaded",
          digest: "sha256:" + hash(data),
        })),
      });
      return;
    }
    if (action === "api" && verb === "--method") {
      assert.deepEqual(args.slice(2), [
        "PATCH",
        api + "/81",
        "-F",
        "draft=false",
        "-F",
        "prerelease=false",
        "-f",
        "make_latest=true",
      ]);
      writes.push("publish");
      release.draft = false;
      release.immutable = true;
      return;
    }
    if (action === "release" && verb === "download" && name === tag) {
      state.downloaded = true;
      cpSync(directory, args.at(-1), { recursive: true });
      if (state.corruptDownload) writeFileSync(join(args.at(-1), "INSTALL.md"), "changed");
      return;
    }
    assert.fail("Unexpected request " + args.join(" "));
  };
  const run = (overrides = {}, each = () => {}) =>
    publishManual({ ...env, ...overrides }, gh, directory, () => {
      state.checks += 1;
      each(state);
    });
  return { run, state, env, writes, directory, digest, proof };
}

test("manual publication binds the eight approved files to a new draft and verifies immutable readback", async (t) => {
  const { run, writes, state } = fixture(t);
  await run();
  assert.deepEqual(writes, ["draft", "publish"]);
  assert.equal(state.checks, 3);
});

test("authorization, current source and tag guards fail before any release write", async (t) => {
  const { run, writes, state } = fixture(t);
  for (const change of [
    { APPROVAL: "" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { DIGEST: "0".repeat(64) },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_WORKFLOW_REF: "other" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REPOSITORY_ID: "123" },
    { GITHUB_REF: "refs/tags/1.0.0" },
    { GITHUB_SHA: "b".repeat(40) },
  ])
    await assert.rejects(run(change));
  await assert.rejects(
    run({}, () => {
      throw new Error("moved tag");
    }),
  );
  for (const tag_name of [tag, "v" + tag]) {
    state.releases = [{ tag_name, draft: true }];
    await assert.rejects(run(), /existing draft/u);
  }
  assert.deepEqual(writes, []);
});

test("rejects repacked installers, update feeds and false trust claims even under a new checksum", async (t) => {
  for (const change of [
    (files) => {
      files["desktop-update.json"] = "{}";
    },
    (files) => {
      files["GoatCitadel-Setup-windows-arm64.exe"] = "other";
    },
    (files) => {
      files["GoatCitadel-Setup-windows-x64.exe.sha256"] = "bad checksum";
    },
    (_, manifest) => {
      manifest.publisherSigned = true;
    },
    (_, manifest) => {
      manifest.updateMode = "auto";
    },
    (_, manifest) => {
      manifest.upgradeRun = "13";
    },
    (_, manifest) => {
      manifest.tag = "v1.0.0";
    },
  ]) {
    const { directory, digest, proof } = fixture(t, change);
    await assert.rejects(verifyManualPackage(directory, digest, proof));
  }
});

test("a changed draft, missing approval evidence or moved main stops before publication without retry", async (t) => {
  for (const change of [
    (draft) => {
      draft.assets[0].digest = "sha256:" + "b".repeat(64);
    },
    (draft) => {
      draft.prerelease = true;
    },
    (draft) => {
      draft.body = "different";
    },
    () => {
      throw new Error("main moved");
    },
  ]) {
    const { run, writes } = fixture(t);
    await assert.rejects(
      run({}, ({ releases, checks }) => {
        if (checks === 2) change(releases[0]);
      }),
    );
    assert.deepEqual(writes, ["draft"]);
  }
});

test("a post-publication change of main cannot prevent verification of public downloads", async (t) => {
  const { run, state, writes } = fixture(t);
  await assert.rejects(
    run({}, ({ checks }) => {
      if (checks === 3) throw new Error("main moved");
    }),
    /main moved/u,
  );
  assert.equal(state.downloaded, true);
  assert.deepEqual(writes, ["draft", "publish"]);
});

test("recovery approval must explicitly bind both the interrupted and new controller run", async (t) => {
  const { run, writes, env, proof } = fixture(t);
  const resume = {
    RESUME_FROM_RUN: "900",
    GITHUB_RUN_ID: "901",
    SNAPSHOT: JSON.stringify({ ...proof, resumeRun: 900 }),
  };
  await assert.rejects(run(resume), /approval/u);
  await assert.rejects(run({ ...resume, RESUME_FROM_RUN: "902" }), /scope/u);
  await assert.rejects(run({ ...resume, APPROVAL: env.APPROVAL + ":resume-900-899" }), /approval/u);
  assert.deepEqual(writes, []);
  await run({ ...resume, APPROVAL: env.APPROVAL + ":resume-900-901" });
  assert.deepEqual(writes, ["draft", "publish"]);
});

test("changed bytes on final download surface an error without a second publication", async (t) => {
  const { run, state, writes } = fixture(t);
  state.corruptDownload = true;
  await assert.rejects(run());
  assert.deepEqual(writes, ["draft", "publish"]);
});
