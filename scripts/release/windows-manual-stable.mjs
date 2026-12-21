// Used only by the protected unsigned-release job. No tag creation, signing or updater feed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { confirmManualPublication } from "./release-controller.mjs";

const repo = "goatcitadel/GoatCitadel";
const tag = "1.0.0";
const title = "GoatCitadel 1.0.0 for Windows (unsigned, manual updates)";
const platforms = ["windows-x64", "windows-arm64"];
const setup = (target) => `GoatCitadel-Setup-${target}.exe`;
const files = [
  "INSTALL.md",
  "SHA256SUMS",
  "goatcitadel-v1.0.0.cyclonedx.json",
  "windows-unsigned.json",
  ...platforms.flatMap((target) => [setup(target), setup(target) + ".sha256"]),
].sort();

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function verifyManualPackage(directory, digest, proof) {
  assert.equal(proof.tag, tag);
  assert.match(proof.commit, /^[a-f0-9]{40}$/u);
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.ok(lstatSync(directory).isDirectory());
  assert.deepEqual(readdirSync(directory).sort(), files, "Require exactly the eight manual release files.");
  const read = (name) => readFileSync(join(directory, name), "utf8");
  const hashes = new Map();
  for (const name of files) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0, name);
    hashes.set(name, await sha256(path));
  }
  assert.equal(hashes.get("SHA256SUMS"), digest, "Unapproved SHA256SUMS.");
  const lines = [...hashes].filter(([name]) => name !== "SHA256SUMS").map(([name, hash]) => hash + "  " + name);
  assert.deepEqual(read("SHA256SUMS").split("\n").sort(), ["", ...lines].sort());
  const manifest = JSON.parse(read("windows-unsigned.json"));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.tag, tag);
  assert.equal(manifest.version, tag);
  assert.equal(manifest.commit, proof.commit);
  assert.equal(manifest.publisherSigned, false);
  assert.equal(manifest.channel, "stable");
  assert.equal(manifest.updateMode, "manual");
  assert.deepEqual(manifest.installers, proof.installers);
  const matrix = proof.runs.find((run) => run.file === "windows-unsigned-upgrades.yml" && run.latest);
  assert.equal(matrix.attempt, 1);
  assert.equal(manifest.upgradeRun, String(matrix.id));
  assert.equal(manifest.upgradeAttempt, "1");
  for (const target of platforms) {
    const name = setup(target);
    assert.equal(proof.installers[target].fileName, name);
    assert.equal(hashes.get(name), proof.installers[target].sha256);
    assert.equal(read(name + ".sha256"), hashes.get(name) + " *" + name + "\n");
  }
  return hashes;
}

export async function publishManual(env, gh, directory, recheck = confirmManualPublication) {
  const { GITHUB_SHA: commit, DIGEST: digest } = env;
  assert.equal(env.GITHUB_REPOSITORY, repo);
  assert.equal(env.GITHUB_REPOSITORY_ID, "1169096639");
  assert.equal(env.GITHUB_WORKFLOW_REF, repo + "/.github/workflows/release-controller.yml@refs/heads/main");
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.equal(env.GITHUB_REF_PROTECTED, "true");
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
  const proof = JSON.parse(env.SNAPSHOT);
  const resume = env.RESUME_FROM_RUN ?? "";
  assert.equal(resume, String(proof.resumeRun ?? ""), "Recovery scope mismatch.");
  if (resume) {
    assert.match(resume, /^[1-9][0-9]*$/u);
    assert.match(env.GITHUB_RUN_ID, /^[1-9][0-9]*$/u);
  }
  const authority = tag + "@" + commit + ":" + digest + (resume ? ":resume-" + resume + "-" + env.GITHUB_RUN_ID : "");
  assert.equal(env.APPROVAL, authority, "Missing exact manual publication approval.");
  assert.equal(proof.commit, commit);
  const hashes = await verifyManualPackage(directory, digest, proof);
  const get = (path, ...args) => JSON.parse(gh("api", "repos/" + repo + "/" + path, ...args));
  const releases = () =>
    get("releases?per_page=100", "--paginate", "--slurp")
      .flat()
      .filter((item) => item.tag_name === tag || item.tag_name === "v" + tag);
  const checkRelease = (release, draft) => {
    assert.ok(Number.isSafeInteger(release.id) && release.id > 0);
    assert.equal(release.tag_name, tag);
    assert.equal(release.name, title);
    assert.equal(release.draft, draft);
    assert.equal(release.prerelease, false);
    assert.equal(release.body.trim(), readFileSync(join(directory, "INSTALL.md"), "utf8").trim());
    assert.deepEqual(release.assets.map((asset) => asset.name).sort(), files);
    for (const asset of release.assets) {
      assert.equal(asset.state, "uploaded");
      assert.equal(asset.digest, "sha256:" + hashes.get(asset.name));
    }
  };

  await recheck(proof, get);
  assert.equal(releases().length, 0, "An existing draft or release requires manual reconciliation.");
  gh(
    "release",
    "create",
    tag,
    "--verify-tag",
    "--target",
    commit,
    "--draft",
    "--title",
    title,
    "--notes-file",
    join(directory, "INSTALL.md"),
    ...files.map((file) => join(directory, file)),
  );
  const drafts = releases();
  assert.equal(drafts.length, 1);
  const draft = drafts[0];
  checkRelease(draft, true);
  await recheck(proof, get);
  checkRelease(get("releases/" + draft.id), true);
  // Publish only the draft just verified, by ID. Never retry, replace assets or retarget a tag.
  gh(
    "api",
    "--method",
    "PATCH",
    "repos/" + repo + "/releases/" + draft.id,
    "-F",
    "draft=false",
    "-F",
    "prerelease=false",
    "-f",
    "make_latest=true",
  );
  const published = get("releases/tags/" + tag);
  assert.equal(published.id, draft.id);
  assert.equal(published.immutable, true);
  checkRelease(published, false);
  // Finish reading the public bytes even if main advances immediately after promotion.
  const downloaded = join(env.RUNNER_TEMP, "manual-stable-readback");
  gh("release", "download", tag, "--dir", downloaded);
  await verifyManualPackage(downloaded, digest, proof);
  assert.equal(get("releases/latest").id, draft.id);
  await recheck(proof, get);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const gh = (...args) =>
    execFileSync("gh", args, {
      encoding: "utf8",
      env: { ...process.env, GH_REPO: repo },
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
  await publishManual(process.env, gh, "public-windows");
  console.log("Verified the immutable Windows 1.0.0 release and all eight manual download files.");
}
