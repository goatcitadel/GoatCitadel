# Reproducible Release

This document defines Windows 1.0 verification and release proof. The unsigned manual release and the signed installer release have separate tags and approval paths. See the [controller runbook](windows-stable-release.md) before preparing either.

## Scope

The signed stable inventory in `.github/workflows/release-installers.yml` covers `windows-x64` and `windows-arm64`. Each target has an EXE installer, a sparse MSIX identity package, checksums, Sigstore bundles and two manifests. The release also carries the SBOM, proof packages, signed release certificate and verification material.

Manual installer runs produce unsigned Windows smoke or installed acceptance evidence. `.github/workflows/experimental-packaging.yml` runs Linux x64 archive smoke and ad-hoc macOS arm64 DMG smoke separately on request. Both workflows keep manual results as Actions artifacts. These results confer no publication or signing authority.

## Manual Windows Stable rehearsal

Run `release-controller.yml` on protected `main` with the full candidate SHA, `delivery=unsigned-manual` and `create_tag=false`. Extract the resulting `unsigned-distribution-1` artifact into an empty directory. Run `sha256sum --check --strict SHA256SUMS` and compare `sha256sum SHA256SUMS` with the controller summary. Check the two EXE digests against the acceptance record and the twelve native upgrade results. Verify the [manual installation instructions](windows-unsigned.md) and the SBOM. Each new package needs its own digest approval. Neither a signature nor an automatic update feed is produced.

## Unsigned Windows Preview lane

`.github/workflows/desktop-preview.yml` automatically publishes clearly labeled unsigned Windows Preview prereleases after successful exact-commit fast verification, desktop checks, and x64/ARM64 installer smoke tests. It uses unique versioned tags, stages all installers/checksums/update metadata in a draft, and publishes only after every asset is present. This separate lane does not use release signing credentials or count as signed public-trust evidence. See [Windows daily installation and updates](desktop-updates.md) for discovery, manual downloads, and profile migration.

## Signed release trust gate

The [Windows stable runbook](windows-stable-release.md) specifies the external controls and separate approval steps. Keep stable tags locked while preparing the release.

- Only the dedicated controller may request a new `v1.0.0` tag at the verified tip of protected `main`. Tag updates and deletion stay locked.
- Protect `release-controller` and `release` with independent reviewers, prevent self-review and disable administrative bypass. Enable immutable GitHub Releases.
- Scope the Azure signing identity to the reusable Windows signer and its protected environment. Leave `GOATCITADEL_RELEASE_TRUST_READY` unset until the controls have been independently verified.
- Require separate approval of the exact signed output digest before publishing. A manual installer run cannot sign or publish.

## Locked Inputs

The release lane treats these files as the minimum rebuild inputs:

- `package.json`
- `pnpm-lock.yaml`
- `pnpm-workspace.yaml`
- `Dockerfile`
- `.github/workflows/release-installers.yml`
- `.github/workflows/windows-release-sign.yml`
- `.github/workflows/release-controller.yml`
- `.github/workflows/release-candidate-acceptance.yml`
- `scripts/packaging/*`
- `scripts/release/*`

## Toolchain

- Node `22.x` in GitHub Actions, pinned to `22.23.4` for the release producer
- pnpm `10.31.0`
- .NET SDK `10.0.300` for the WinUI 3 / Windows App SDK host
- Rust `1.94.0` while the Tauri desktop rollback host remains in `verify:desktop`
- Inno Setup `6.7.3` from the immutable upstream GitHub release, admitted only after SHA-256 `9c73c3bae7ed48d44112a0f48e66742c00090bdb5bef71d9d3c056c66e97b732` matches
- `@cyclonedx/cdxgen` `12.7.1` from the root frozen lockfile, invoked through its immutable local bin path with `NODE_PATH` removed
- Microsoft Artifact Signing Public Trust profile, GitHub OIDC and a pinned publisher and profile EKU
- `WINDOWS_MSIX_PUBLISHER` repository variable matching the exact Windows certificate subject in both the WinUI executable and sparse MSIX manifests
- `zip` for the final proof bundle assembly
- `cosign` keyless signing in the release job

## Material CI Command Templates

The workflow file remains the executable authority. The templates below cover the material build, signing, proof, and finalization commands recorded in release provenance; they are not a transcript of every staging assertion or cleanup command.

```text
pnpm install --frozen-lockfile
pnpm package:windows-host --target <windows-target>
pnpm package:windows-msix --allow-unsigned
Azure/artifact-signing-action@c7ab2a863ab5f9a846ddb8265964877ef296ee82 (OIDC, SHA256, RFC3161 http://timestamp.acs.microsoft.com) GoatCitadel-Mission-Control-Windows.exe GoatCitadel-Mission-Control-Windows-Identity.msix
signtool verify /pa /all /tw GoatCitadel-Mission-Control-Windows.exe
signtool verify /pa /all /tw GoatCitadel-Mission-Control-Windows-Identity.msix
pnpm package:bundle --target <windows-target>
pnpm package:windows --target <windows-target>
Azure/artifact-signing-action@c7ab2a863ab5f9a846ddb8265964877ef296ee82 (OIDC, SHA256, RFC3161 http://timestamp.acs.microsoft.com) GoatCitadel-Setup-<windows-target>.exe
signtool verify /pa /all /tw GoatCitadel-Setup-<windows-target>.exe
node scripts/release/release-acceptance-cli.mjs scope --tag <tag>
node scripts/release/release-acceptance-cli.mjs select-record-run --repository <owner/repo> --commit <commit-sha>
node scripts/release/release-acceptance-cli.mjs evidence-runs --record artifacts/release/acceptance-record/release-candidate-acceptance.json
node scripts/release/release-acceptance-cli.mjs download-evidence --repository <owner/repo> --candidate-run <candidate-run-id> --live-run <live-run-id> --dir <evidence-dir>
node scripts/release/release-acceptance-cli.mjs verify --repository <owner/repo> --commit <commit-sha> --tag <tag> --record artifacts/release/acceptance-record/release-candidate-acceptance.json --evidence-dir <evidence-dir> --record-actor <acceptance-run-actor>
FETCH_LICENSE=false CDXGEN_FETCH_PKG_METADATA=false env -u NODE_PATH node node_modules/@cyclonedx/cdxgen/bin/cdxgen.js . --type js --spec-version 1.6 --no-install-deps --fail-on-error --no-babel --no-recurse --validate --output <sbom-path>
env -u NODE_PATH node scripts/release/validate-pnpm-sbom.mjs --repo-root <repo-root> --sbom-file <sbom-path>
cosign sign-blob --yes --bundle <fixed-release-asset>.sigstore.json <fixed-release-asset>
cosign verify-blob --bundle <fixed-release-asset>.sigstore.json --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity <workflow-ref> --certificate-github-workflow-name "Release Installers and Bundles" --certificate-github-workflow-ref <tag-ref> --certificate-github-workflow-repository goatcitadel/GoatCitadel --certificate-github-workflow-sha <commit-sha> --certificate-github-workflow-trigger push <fixed-release-asset>
node scripts/release/assemble-release-package.mjs --version <version> --tag <tag> --artifacts-dir <artifact-dir> --sbom-file <sbom-path>
node scripts/release/wait-for-release-proof.mjs --repository <owner/repo> --commit <commit-sha> --timeout-ms 14400000
node scripts/release/wait-for-release-proof.mjs --repository <owner/repo> --commit <commit-sha> --workflow verification-fast.yml --timeout-ms 7200000
node scripts/release/wait-for-release-proof.mjs --repository <owner/repo> --commit <commit-sha> --workflow security-trivy.yml --timeout-ms 7200000
node scripts/release/hostile-sandbox-proof-artifact.mjs select-run --repository <owner/repo> --commit <commit-sha>
node scripts/release/hostile-sandbox-proof-artifact.mjs locate --dir artifacts/release/hostile-sandbox-proof --commit <commit-sha> --run-id <proof-run-id> --run-attempt <proof-run-attempt>
node scripts/release/write-release-certificate.mjs --version <version> --tag <tag> --artifacts-dir <artifact-dir> --runtime-manifest windows-x64=<artifact-dir>/windows-x64-release-assets/app/release-manifest.json --runtime-manifest windows-arm64=<artifact-dir>/windows-arm64-release-assets/app/release-manifest.json --proof-zip <zip-path> --out-file <certificate-path> --require-success --hostile-sandbox-proof <proof-file> --acceptance-record artifacts/release/acceptance-record/release-candidate-acceptance.json
cosign sign-blob --yes --bundle artifacts/release/release-certificate.sigstore.json artifacts/release/release-certificate.json
cosign verify-blob --bundle artifacts/release/release-certificate.sigstore.json --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity <workflow-ref> --certificate-github-workflow-name "Release Installers and Bundles" --certificate-github-workflow-ref <tag-ref> --certificate-github-workflow-repository goatcitadel/GoatCitadel --certificate-github-workflow-sha <commit-sha> --certificate-github-workflow-trigger push artifacts/release/release-certificate.json
node scripts/release/assemble-runtime-release-evidence.mjs --certificate artifacts/release/release-certificate.json --attestation artifacts/release/release-certificate.sigstore.json --artifacts-dir release-artifacts --proof-zip <release-proof-zip> --output-dir artifacts/release/runtime-evidence --archive-dir artifacts/release/package --installer windows-x64=release-artifacts/windows-x64-release-assets/GoatCitadel-Setup-windows-x64.exe --installer windows-arm64=release-artifacts/windows-arm64-release-assets/GoatCitadel-Setup-windows-arm64.exe
```

## Environment Notes

- Each Windows build, assembly and installer smoke runs on its native architecture. The isolated signing jobs use x64 runners for both architectures.
- Both signing stages verify Authenticode trust, timestamps, publisher and the profile EKU. Reject certificate rotation within an installer and its components.
- Ubuntu jobs verify the exact-commit evidence, produce the SBOM and apply keyless Sigstore signatures. The protected publisher rechecks the approved output digest and the live tag.
- The embedded Node archive is verified against a pinned `--node-sha256` value or the upstream Node `SHASUMS256.txt` entry before it is copied into the bundle.
- The final release package is assembled on Ubuntu after the per-platform artifacts are downloaded.
- The SBOM generator sets `FETCH_LICENSE=false` and `CDXGEN_FETCH_PKG_METADATA=false` and uses `--no-recurse` intentionally: cdxgen reads the root pnpm v9 lockfile, which resolves every workspace importer, without traversing the source tree or fetching mutable registry metadata. The fail-closed validator requires exact identity parity between every canonical `packages` entry and the CycloneDX components, every lock importer and the root/workspace metadata, and every expected component/importer reference and dependency record. It also requires the exact edge set emitted by pinned cdxgen `12.7.1`: root-to-workspace edges, non-alias root runtime edges, non-alias workspace runtime/dev/peer edges, and the canonical union of required `snapshots[*].dependencies` across peer-expanded variants. Optional and platform-specific lock packages are never excluded from the component/ref inventory, but cdxgen does not emit `optionalDependencies` edges. Direct importer aliases to a differently named package identity also remain in the inventory but have no direct importer edge; snapshot aliases are resolved and required. Those two omissions are counted in validation output rather than presented as complete optional/alias graph coverage.
- GitHub Actions context values are copied into `provenance/build-metadata.json`, `provenance/slsa-attestation.json`, and the separate `release-certificate.json`.

## Verification

To validate a published release:

1. Download the release proof ZIP, `release-certificate.json`, `release-certificate.sigstore.json`, and the installer plus its checksum and `.sigstore.json` bundle.
2. Authenticate `release-certificate.json` with the certificate `cosign verify-blob --bundle` template above. Set `<workflow-ref>` to the full fixed identity `https://github.com/goatcitadel/GoatCitadel/.github/workflows/release-installers.yml@refs/tags/<tag>`, set `<tag-ref>` to `refs/tags/<tag>`, and set `<commit-sha>` to the exact published commit SHA; require the fixed workflow name, repository, exact tag ref, exact SHA, and `push` trigger claims to match.
3. Inspect the authenticated `release-certificate.json` and require every required lane to be `success` with an empty `acceptedFailures` array before treating the signed public installer build as public-trust ready. From 1.0 on, also require `releaseCandidateAcceptance.status` to be `recorded`; its `record` names the unsigned candidate EXE digests and the runs that accepted them. Direct lane evidence and umbrella release-proof evidence are recorded separately; an exact-SHA direct lane failure is blocking even if the umbrella proof is green.
4. Verify the installer checksum with the adjacent `.sha256` file.
5. Verify the installer with the artifact `cosign verify-blob --bundle` template above, using the same exact workflow identity, name, tag ref, repository, SHA, and `push` trigger claims.
6. Inspect `provenance/build-metadata.json` for the exact tag, commit, workflow run, material command templates, and toolchain versions.
7. Inspect `SBOM/*.cyclonedx.json` for the dependency inventory used for the release.

## Local Rebuild

Local rebuilds are expected to reproduce the same installer contents when run from the same commit with the same lockfile and packaging scripts. Platform-specific packaging metadata may still differ if the host toolchain differs from the GitHub Actions runners.

Use the proof bundle as the reference output for comparison rather than trusting unstamped local artifacts.
