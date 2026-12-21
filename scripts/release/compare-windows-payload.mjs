import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { validateReleaseManifest } from "../packaging/lib/package-renderers.mjs";
import { requirePackagingTarget } from "../packaging/lib/packaging-targets.mjs";

export function compareWindowsPayload(candidate, assembled, target, commit) {
  assert.match(target, /^windows-(x64|arm64)$/u);
  assert.match(commit, /^[a-f0-9]{40}$/u);
  const options = {
    targetInfo: requirePackagingTarget(target), expectedVersion: "1.0.0", expectedCommit: commit, requireCleanSource: true,
  };
  const before = validateReleaseManifest(candidate, options).files;
  const after = validateReleaseManifest(assembled, options).files;
  // The signed host and identity package are verified separately in windows-assemble.
  // desktop-manifest.json includes the host build timestamp.
  const host = "app/desktop/GoatCitadel-Mission-Control-Windows.exe";
  const metadata = "app/desktop/desktop-manifest.json";
  const identity = ["app/identity/GoatCitadel-Mission-Control-Windows-Identity.msix", "app/identity/identity-manifest.json"];
  for (const path of [host, metadata]) {
    assert.ok(before.some(file => file.path === path) && after.some(file => file.path === path), "Missing " + path);
  }
  for (const path of identity) {
    assert.ok(!before.some(file => file.path === path) && after.some(file => file.path === path), "Unexpected identity layout for " + path);
  }
  const unchanged = files => files.filter(file => ![host, metadata, ...identity].includes(file.path));
  assert.deepEqual(unchanged(after), unchanged(before), "Signed bundle payload differs from the accepted candidate");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [before, after, target, commit] = process.argv.slice(2);
  compareWindowsPayload(JSON.parse(readFileSync(before)), JSON.parse(readFileSync(after)), target, commit);
}
