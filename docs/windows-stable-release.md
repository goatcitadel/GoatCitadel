# Windows 1.0 stable release

**Keep the stable tag freeze in place during setup.** This workflow is limited to `goatcitadel/GoatCitadel`, `v1.0.0` and the protected `main` tip. A local tag, a preview and a previous candidate cannot authorize it. The manual controller defaults to a read-only check. Installing the workflow does not enable the App, grant cloud access, create a tag or publish assets.

## Controls to verify before activation

| Scope | Configuration |
| --- | --- |
| Repository | Require protected `main`, review of workflow and release script changes, immutable GitHub Releases, and locked creation, update and deletion of `v*` and bare `1.0.0` tags. |
| Repository variables | `GOATCITADEL_RELEASE_BOT_ID` is the numeric GitHub user ID of the dedicated App's `[bot]` account. `WINDOWS_MSIX_PUBLISHER` is the exact signing certificate subject, including the order of fields. The host, MSIX and signature verifier use that subject. |
| `release-controller` | Permit only the `main` branch. Set environment variable `GOATCITADEL_RELEASE_APP_CLIENT_ID` and environment secret `GOATCITADEL_RELEASE_APP_PRIVATE_KEY`. Leave `GOATCITADEL_RELEASE_TAG_AUTHORIZATION` unset. |
| `release` | Permit only release tags under `v*`. Configure the signer variables below. Leave `GOATCITADEL_RELEASE_TRUST_READY` and `GOATCITADEL_RELEASE_PUBLISH_APPROVAL` unset. |

Require independent review in **both** environments. Prevent self-review, disable administrator bypass and replace any temporary owner-only reviewer with independent reviewers. A single listed reviewer can approve a deployment. Keep the App key and all authorization variables out of repository and organization secrets or variables. Verify that there are no inherited values. The two repository variables above are public identifiers.

Use a dedicated GitHub App installed on this repository alone with Contents read and write. The controller mints a short-lived installation token for this repository only. Its write job runs without checkout or downloaded code. GitHub's [workflow trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow) require a token that can start the tag workflow. The controller's ordinary workflow token is read-only.

## Windows signing

Use a validated Microsoft Artifact Signing **Public Trust** certificate profile. Grant the federated signing principal only the [Artifact Signing Certificate Profile Signer role](https://learn.microsoft.com/en-us/azure/artifact-signing/tutorial-assign-roles) at that profile. Configure these `release` environment variables.

- `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` identify the federated principal and subscription.
- `AZURE_SIGNING_ENDPOINT` is the account's regional HTTPS endpoint. `AZURE_SIGNING_ACCOUNT` and `AZURE_SIGNING_PROFILE` select the account and profile.
- `WINDOWS_SIGNING_PROFILE_EKU` is the complete [durable profile EKU](https://learn.microsoft.com/en-us/azure/artifact-signing/concept-certificate-management) from that profile's certificate. The common code signing and Public Trust EKUs alone cannot identify a profile.

Use GitHub's issuer `https://token.actions.githubusercontent.com` and audience `api://AzureADTokenExchange`. Bind the trust to the exact [OIDC claims](https://docs.github.com/en/actions/reference/security/oidc) for the protected `release` environment, repository ID `1169096639` and reusable job `goatcitadel/GoatCitadel/.github/workflows/windows-release-sign.yml@refs/tags/v1.0.0`. Check the actual subject format including immutable IDs. For example, where supported, use an [Entra flexible federated credential](https://learn.microsoft.com/en-us/entra/workload-id/workload-identities-flexible-federated-identity-credentials) with equality checks on `sub`, `repository_id` and `job_workflow_ref` together. If this restriction cannot be enforced, keep signing disabled. An environment-only grant could also authorize a Sigstore job. Never upload a PFX or Azure client secret.

## Release procedure after separate authorization

1. Rebuild and test the exact reviewed commit on protected `main`. Run full release proof, both unsigned native candidates, installed live acceptance, the complete Windows upgrade matrix and a fresh acceptance record. Keep the source runs and artifacts available. In `release-controller.yml` enter the full commit as `candidate_commit`, with `create_tag=false`. Inspect the summary, checks, run attempts and installer hashes. A failed, stale or missing check blocks the request.
2. Only after external controls are independently verified and tag creation is expressly authorized, set `GOATCITADEL_RELEASE_TRUST_READY=true` in `release`. Permit just the dedicated App to create **only** `v1.0.0`. Install an exact-name creation rule before excluding that one name from the broad creation freeze. Leave all other names, updates and deletions locked. Never give the App a blanket ruleset exception.
3. Set `GOATCITADEL_RELEASE_TAG_AUTHORIZATION` to `v1.0.0@<40-character-commit>` for this request. Start a new controller run with `create_tag=true`. Review the evidence before approving `release-controller`. It rechecks the protected tip, evidence attempts, required checks and tag absence, then makes one create-only request. Clear authorization and restore the full creation freeze immediately after the attempt. For an ambiguous result, inspect GitHub first. Never force, move or delete a tag to retry.
4. The controller-created tag starts `release-installers.yml`. Review each protected job. The isolated [Windows signer](https://github.com/Azure/artifact-signing-action) signs the host and MSIX first, then the installer. Both stages verify timestamps and signing identity. Certificate rotation within one target stops the run. Native x64 and ARM64 lifecycle smoke, SBOM validation and signed release proof must all pass. See the [reproduction and verification recipe](reproducible-release.md).
5. Keep publication on hold. Inspect the `signed-release-v1.0.0` Actions artifact and the finalizer summary. From its extracted root on Linux, reproduce the digest with `find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum --binary | sha256sum`. It covers 23 staged files, including the 16 certificate inventory entries. The publisher attaches 13 public assets. Each installer and MSIX has a [Cosign v3 verification bundle](https://github.com/sigstore/cosign/blob/v3.0.6/cmd/cosign/cli/options/signblob.go). The release evidence ZIP carries both identity packages and manifests. Each verified distribution ZIP carries its installer and the signed release certificate alongside it.
6. Only with explicit publication approval, set `GOATCITADEL_RELEASE_PUBLISH_APPROVAL` in `release` to the exact `v1.0.0@<commit>:<digest>` from the reviewed run before approving the waiting publisher. The job checks the downloaded files again and refuses existing releases or drafts. Clear the approval afterward, verify immutable publication and remove readiness when the release window closes. Stop on any discrepancy. An older signed output cannot authorize changed bytes.

Manual installer runs have no route to signing or publication. `experimental-packaging.yml` is a separate manual smoke workflow for macOS and Linux. Its outputs are excluded from the stable inventory.
