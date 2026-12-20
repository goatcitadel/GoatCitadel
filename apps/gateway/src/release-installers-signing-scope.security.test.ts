import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// CODEX_FINDING #7 and #10. Only a protected job with fixed inputs can obtain
// the Windows OIDC identity. Both calls use the workflow at the caller's SHA.
const read = (name: string) =>
  readFileSync(new URL(`../../../.github/workflows/${name}.yml`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const workflow = read("release-installers");
const signer = read("windows-release-sign");

function job(name: string) {
  const block = workflow.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[a-z][a-z-]+:\n/u)[0];
  if (!block) throw new Error("Missing job " + name);
  return block;
}

describe("Windows release signing authority", () => {
  it("binds both signers to the verified tag and their upstream producer", () => {
    const gate = job("release-acceptance");
    expect(gate).toContain("GITHUB_REF_PROTECTED");
    expect(gate).toContain("GOATCITADEL_RELEASE_BOT_ID");
    expect(gate).toContain('"$GITHUB_ACTOR_ID" == "$CONTROLLER_BOT_ID"');
    expect(gate).toContain('test "$NEW_TAG" = "true"');
    expect(gate).toContain('test "$PUSH_COMMIT" = "$GITHUB_SHA"');
    expect(gate).toContain('[[ "$RELEASE_TAG" == "v1.0.0" ]]');
    for (const [stage, producer] of [
      ["component", "windows-build-inputs"],
      ["installer", "windows-assemble"],
    ] as const) {
      const call = job("windows-" + stage + "-sign");
      expect(call).toContain("needs:\n      - release-acceptance\n      - " + producer);
      expect(call).toContain("github.event_name == 'push'");
      expect(call).toContain("id-token: write");
      expect(call).toContain("uses: ./.github/workflows/windows-release-sign.yml");
      expect(call).toContain("stage: " + stage);
      expect(call).not.toMatch(/steps:|secrets:|contents: write|workflow_dispatch/u);
      expect(job(producer)).toContain(".exe.sha256");
    }
  });

  it("keeps cloud credentials and code execution away from one another", () => {
    expect(workflow + signer).not.toMatch(/WINDOWS_SIGN_CERT|MACOS_DEVELOPER_ID|APPLE_APP_SPECIFIC|\.pfx\b/u);
    expect(signer).toContain("on:\n  workflow_call:");
    expect(signer).toContain("github.event_name == 'push'");
    expect(signer).toContain("github.ref == 'refs/tags/v1.0.0'");
    expect(signer).toContain("GITHUB_WORKFLOW_REF");
    expect(signer).toContain("environment: release\n");
    expect(signer).toContain("id-token: write");
    expect(signer).not.toMatch(
      /workflow_dispatch|secrets\.|actions\/checkout|scripts\/|contents: write|pnpm|choco|rustup/u,
    );
    for (const name of ["windows-build-inputs", "windows-assemble", "windows", "windows-installed-live"]) {
      expect(job(name)).not.toMatch(/azure\/|secrets\.|id-token: write|contents: write|environment:/u);
    }
    expect(signer).toContain("runs-on: windows-2025");
    expect(signer).toContain("target: [windows-x64, windows-arm64]");
    for (const name of ["windows-build-inputs", "windows-assemble", "windows"]) {
      expect(job(name)).toContain("windows-11-arm");
    }
  });

  it("checks the exact inventory and live commit before using the cloud signer", () => {
    const steps = [
      "vars.GOATCITADEL_RELEASE_TRUST_READY",
      'test "$RELEASE_TRUST_READY" = "true"',
      "Invalid manifest directory.",
      "Compare-Object $expected $actual -CaseSensitive",
      "$file.Attributes -band [IO.FileAttributes]::ReparsePoint",
      "EXE digest mismatch.",
      "Wrong Windows host architecture.",
      "$manifest.sha256 -cne $hash",
      "$runtime.target -cne $env:TARGET",
      "git ls-remote --exit-code",
      "PEELED_SHA=",
      '"$LIVE_SHA" == "$GITHUB_SHA"',
      "uses: azure/login@",
      "uses: azure/artifact-signing-action@",
      "signtool verify /pa /all /tw",
      "actions/upload-artifact@",
    ];
    let previous = -1;
    for (const marker of steps) {
      const index = signer.indexOf(marker);
      expect(index, marker).toBeGreaterThan(previous);
      previous = index;
    }
    expect(signer).toContain("files: ${{ steps.admit.outputs.files }}");
    expect(signer).not.toMatch(/files-folder:|files-catalog:|\*\.(?:exe|msix)/u);
  });

  it("checks the timestamp, expected publisher, profile and same signing leaf", () => {
    expect(signer).toContain("timestamp-rfc3161: http://timestamp.acs.microsoft.com");
    expect(signer).toContain("timestamp-digest: SHA256");
    expect(signer).toContain("file-digest: SHA256");
    expect(signer).toContain("Windows Kits\\10\\bin");
    expect(signer).not.toMatch(/Get-Command signtool|& signtool\b/u);
    expect(signer).toContain("!$signature.TimeStamperCertificate");
    expect(signer).toContain("$certificate.Subject -cne $env:PUBLISHER");
    expect(signer).toContain("cache-dependencies: false");
    expect(signer).toContain("'1.3.6.1.4.1.311.97.1.0' -cnotin $ekus");
    expect(signer).toContain("'1.3.6.1.5.5.7.3.3' -cnotin $ekus");
    expect(signer).toContain("$env:PROFILE_EKU -cnotin $ekus");
    expect(signer).toContain("$leaf -cne $certificate.Thumbprint");
  });
});
