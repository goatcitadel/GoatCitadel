# Windows 1.0 stable release

**Keep the stable tag freeze in place during setup.** Only `goatcitadel/GoatCitadel` at the protected `main` tip is eligible. Choose either unsigned Windows with manual updates (`1.0.0`) or signed Windows (`v1.0.0`). The default check is read-only. A successful rehearsal does not activate an App, grant signing access, create a tag or authorize publication.

## Controls to verify before activation

| Scope | Configuration |
| --- | --- |
| Repository | Require protected `main`, review of workflow and release script changes, immutable GitHub Releases, and locked creation, update and deletion of `v*` and bare `1.0.0` tags. |
| Repository variables | `GOATCITADEL_RELEASE_BOT_ID` is the numeric GitHub user ID of the dedicated App's `[bot]` account. For signed releases only, `WINDOWS_MSIX_PUBLISHER` is the exact signing certificate subject, including the order of fields. The host, MSIX and signature verifier use that subject. |
| `release-controller` | Permit only the `main` branch. Set environment variable `GOATCITADEL_RELEASE_APP_CLIENT_ID` and environment secret `GOATCITADEL_RELEASE_APP_PRIVATE_KEY`. Leave `GOATCITADEL_RELEASE_TAG_AUTHORIZATION` unset. |
| `unsigned-release` | Permit only the `main` branch. Leave `GOATCITADEL_MANUAL_STABLE_APPROVAL` unset. Keep repository variable `GOATCITADEL_MANUAL_STABLE_ENABLED` unset outside an approved manual release. |
| `release` | For signing only. Permit only release tags under `v*`. Configure the signer variables below. Leave `GOATCITADEL_RELEASE_TRUST_READY` and `GOATCITADEL_RELEASE_PUBLISH_APPROVAL` unset. |

Before creating a manual tag, configure repository secret `UNSIGNED_POLICY_READ_TOKEN` with read-only access to the repository protection settings. The controller checks policy before creating the tag and again before publishing. The dry run does not verify this credential. An owner-only reviewer list cannot provide independent review for an owner dispatch. Add an independent reviewer before activation.

Require independent review in the controller and the selected publisher environment. Prevent self-review, disable administrator bypass and replace any temporary owner-only reviewer with independent reviewers. A single listed reviewer can approve a deployment. Keep the App key and all authorization variables out of repository and organization secrets or variables. Verify that there are no inherited values. The bot ID and publisher name are public identifiers.

Use a dedicated GitHub App installed on this repository alone with Contents read and write. The controller mints a short-lived installation token for this repository only. The tag writer runs without checkout or downloaded code. GitHub's [workflow trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow) require a token that can start the tag workflow. The preflight, packaging and tag jobs use read-only workflow tokens. Only the separately approved manual publisher receives a workflow token with Contents write access.

## Unsigned Windows 1.0 with manual updates

The manual release uses the accepted EXE bytes for x64 and ARM64. Windows cannot verify their publisher. Keep Windows protections enabled. There is no signing step, desktop install feed, release certificate, MSIX download or automatic fallback from the signed path. The signed workflow still uses `v1.0.0`. A tag for either path blocks the other.

1. Keep both tag locks active. Finish the [candidate checklist](windows-1.0-candidate.md), including manual acceptance. Dispatch `release-controller.yml` on protected `main` with the full `candidate_commit`, `delivery=unsigned-manual`, `create_tag=false` and an empty `resume_from_run`. The controller checks the newest main run for each required workflow, the acceptance record, recorded attempts and all twelve upgrades. The `release-proof-result` check must belong to the selected main proof run’s check suite. A newer RC tag run cannot replace main evidence. A failed or pending main run blocks the check.
2. Review the package artifact and controller summary. Expect exactly two installers, two matching SHA-256 sidecars, `goatcitadel-v1.0.0.cyclonedx.json`, `INSTALL.md`, `windows-unsigned.json` and `SHA256SUMS`. Run `sha256sum --check --strict SHA256SUMS` from the extracted root. The publication digest is the SHA-256 of `SHA256SUMS` itself. The seven entries bind the exact distributed files. Verify the [manual guide](windows-unsigned.md) and match both installers to acceptance. The record's logical `v1.0.0` comparison value creates no tag.
3. Stop here until an independent reviewer, the App and both protected environments are ready and the owner explicitly authorizes Stable. Verify the [repository policy](windows-1.0-candidate.md#repository-controls), including `SOLO_MAINTAINER_TEAM_ID`, immutable releases and read access for the policy check. If needed, supply a read-only `UNSIGNED_POLICY_READ_TOKEN` in `unsigned-release`. The preview publication flag does not authorize Stable.
4. For the approved window only, permit the dedicated App to create **only** the bare `1.0.0` tag. Keep updates and deletions locked and retain the entire `v*` freeze. Set repository variable `GOATCITADEL_MANUAL_STABLE_ENABLED=true` and controller environment variable `GOATCITADEL_RELEASE_TAG_AUTHORIZATION=1.0.0@<commit>`. Start a fresh run with `delivery=unsigned-manual` and `create_tag=true`. Review the new package and exact commit before approving `release-controller`. Restore the full creation lock and clear tag authorization immediately after the attempt. Stop and inspect GitHub on any ambiguity. Never move, replace or delete a tag to retry.
5. Wait for the tag's own full release proof. For separate publication approval, independently verify **this run's** artifact, including the regenerated SBOM. Set `GOATCITADEL_MANUAL_STABLE_APPROVAL` in `unsigned-release` to `1.0.0@<commit>:<digest>` for those exact bytes before approving the waiting job. A changed attempt, failed check, moved main, missing tag or existing draft blocks publication. The job verifies the draft, publishes it as the latest non-prerelease, then verifies immutability and downloads all eight files again. Clear the approval and enable flag. Stop for investigation on any failure. A failed final readback may follow a successful publication.

### If publication is interrupted

Keep the tag locked. First check GitHub for a release or draft under either spelling of 1.0.0. If a draft exists, stop and reconcile its ID and contents. The controller never replaces a draft. If publication happened, use the read-only check below.

If only the bare tag exists, an authorized operator may start a fresh `unsigned-manual` run on the same protected commit. Keep `create_tag=false` and supply the interrupted controller’s numeric ID as `resume_from_run`. This is an explicit request for publication. The original first attempt must show successful manual staging and tag creation, followed by interruption or failure. A different commit, conflicting signed tag or incomplete authorization history stops recovery. Keep the App exception closed and leave tag authorization unset.

Review all evidence and the freshly staged digest. Commit and installer hashes must still match. Authorize this one recovery in `unsigned-release` with `GOATCITADEL_MANUAL_STABLE_ENABLED=true` at repository scope and environment approval `1.0.0@<commit>:<digest>:resume-<original-run-id>-<new-run-id>`. Clear both after the attempt. This path never mints an App token. A normal approval cannot be reused for recovery.

For an already public release, obtain the exact approved package from the publisher’s staging artifact. In its extracted directory, set `DIGEST` to the independently recorded SHA-256 of `SHA256SUMS` and `COMMIT` to the approved full commit. Run this read-only check in Bash with the GitHub CLI. It works even after `main` moves.

```bash
set -euo pipefail
repo=goatcitadel/GoatCitadel
[[ "$DIGEST" =~ ^[0-9a-f]{64}$ && "$COMMIT" =~ ^[0-9a-f]{40}$ ]]
[[ "$(gh api "repos/$repo/git/ref/tags/1.0.0" --jq '.object.sha')" == "$COMMIT" ]]
gh api "repos/$repo/releases/tags/1.0.0" | jq -e '.immutable and (.draft == false) and (.prerelease == false) and (.assets | length == 8)'
[[ "$(sha256sum SHA256SUMS)" == "$DIGEST  SHA256SUMS" ]]
sha256sum --check --strict SHA256SUMS
public=$(mktemp -d)
gh release download 1.0.0 --repo "$repo" --dir "$public"
diff --recursive --no-dereference . "$public"
```

Keep the downloaded files and command results with the incident record. If anything differs, stop promotion and investigate the public bytes.

## Optional signed release only

### Windows signing

Use a validated Microsoft Artifact Signing **Public Trust** certificate profile. Grant the federated signing principal only the [Artifact Signing Certificate Profile Signer role](https://learn.microsoft.com/en-us/azure/artifact-signing/tutorial-assign-roles) at that profile. Configure these `release` environment variables.

- `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` identify the federated principal and subscription.
- `AZURE_SIGNING_ENDPOINT` is the account's regional HTTPS endpoint. `AZURE_SIGNING_ACCOUNT` and `AZURE_SIGNING_PROFILE` select the account and profile.
- `WINDOWS_SIGNING_PROFILE_EKU` is the complete [durable profile EKU](https://learn.microsoft.com/en-us/azure/artifact-signing/concept-certificate-management) from that profile's certificate. The common code signing and Public Trust EKUs alone cannot identify a profile.

Use GitHub's issuer `https://token.actions.githubusercontent.com` and audience `api://AzureADTokenExchange`. Bind the trust to the exact [OIDC claims](https://docs.github.com/en/actions/reference/security/oidc) for the protected `release` environment, repository ID `1169096639` and reusable job `goatcitadel/GoatCitadel/.github/workflows/windows-release-sign.yml@refs/tags/v1.0.0`. Check the actual subject format including immutable IDs. For example, where supported, use an [Entra flexible federated credential](https://learn.microsoft.com/en-us/entra/workload-id/workload-identities-flexible-federated-identity-credentials) with equality checks on `sub`, `repository_id` and `job_workflow_ref` together. If this restriction cannot be enforced, keep signing disabled. An environment-only grant could also authorize a Sigstore job. Never upload a PFX or Azure client secret.

### Signed release procedure after separate authorization

1. Rebuild and test the exact reviewed commit on protected `main`. Run full release proof, both unsigned native candidates, installed live acceptance, the complete Windows upgrade matrix and a fresh acceptance record. Keep the source runs and artifacts available. In `release-controller.yml` enter the full commit as `candidate_commit`, with `delivery=signed` and `create_tag=false`. Inspect the summary, checks, run attempts and installer hashes. A failed, stale or missing check blocks the request.
2. Only after external controls are independently verified and tag creation is expressly authorized, set `GOATCITADEL_RELEASE_TRUST_READY=true` in `release`. Permit just the dedicated App to create **only** `v1.0.0`. Install an exact-name creation rule before excluding that one name from the broad creation freeze. Leave all other names, updates and deletions locked. Never give the App a blanket ruleset exception.
3. Set `GOATCITADEL_RELEASE_TAG_AUTHORIZATION` to `v1.0.0@<40-character-commit>` for this request. Start a new controller run with `create_tag=true`. Review the evidence before approving `release-controller`. It rechecks the protected tip, evidence attempts, required checks and tag absence, then makes one create-only request. Clear authorization and restore the full creation freeze immediately after the attempt. For an ambiguous result, inspect GitHub first. Never force, move or delete a tag to retry.
4. The controller-created tag starts `release-installers.yml`. Review each protected job. The isolated [Windows signer](https://github.com/Azure/artifact-signing-action) signs the host and MSIX first, then the installer. Both stages verify timestamps and signing identity. Certificate rotation within one target stops the run. Native x64 and ARM64 lifecycle smoke, SBOM validation and signed release proof must all pass. See the [reproduction and verification recipe](reproducible-release.md).
5. Keep publication on hold. Inspect the `signed-release-v1.0.0` Actions artifact and the finalizer summary. From its extracted root on Linux, reproduce the digest with `find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum --binary | sha256sum`. It covers 23 staged files, including the 16 certificate inventory entries. The publisher attaches 13 public assets. Each installer and MSIX has a [Cosign v3 verification bundle](https://github.com/sigstore/cosign/blob/v3.0.6/cmd/cosign/cli/options/signblob.go). The release evidence ZIP carries both identity packages and manifests. Each verified distribution ZIP carries its installer and the signed release certificate alongside it.
6. Only with explicit publication approval, set `GOATCITADEL_RELEASE_PUBLISH_APPROVAL` in `release` to the exact `v1.0.0@<commit>:<digest>` from the reviewed run before approving the waiting publisher. The job checks the downloaded files again and refuses existing releases or drafts. Clear the approval afterward, verify immutable publication and remove readiness when the release window closes. Stop on any discrepancy. An older signed output cannot authorize changed bytes.

Manual installer runs have no route to signing or publication. `experimental-packaging.yml` is a separate manual smoke workflow for macOS and Linux. Its outputs are excluded from the stable inventory.
