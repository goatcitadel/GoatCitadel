# Investigating intermittent checks

The **CI Reliability** workflow posts an advisory summary on pushes to `main` and manual runs on `main`. It reviews the latest 100 completed GitHub Actions runs across the repository. Its read-only token can inspect Actions history. It does not run on pull requests, retry jobs, edit the ledger or alter check results. Code Quality runs the offline regression tests on pull requests.

With an authenticated GitHub CLI in this checkout, run any of these commands.

```sh
pnpm ci:reliability
pnpm ci:reliability --limit 300
pnpm ci:reliability --run 50941385094 --run 49318866142
node scripts/ci-reliability.mjs --run 49215113540 --json
```

## Reading the report

- Follow the **original failure** link. Compare the revision, runner and failed step with any **later job pass**. A later pass requires a unique job of the same name in the same run and revision. It cannot establish that the exact test ran again or explain why it passed.
- **Distinct runs** counts a signature once per run, even after multiple retries. Vitest signatures use the file, normalized test name and failure category so shard changes do not break the match. A repeated signature is a lead for investigation. Check whether the cause is a product regression, a fixture race, a consistent budget failure or an infrastructure issue.
- Durations are labeled as test, scenario or job time. Ambiguous test timings are omitted. JSON includes full revisions, attempt numbers, job and artifact IDs, runner labels, durations and any recovery. The summary shows up to 150 findings. Test titles and log excerpts stay out of the report.
- The recent window accepts 1–500 completed runs. The report inspects jobs for failed, timed-out and rerun workflows. It omits a duplicate aggregate failure when the upstream job is visible. Fast, Release Proof and UX Budgets have dedicated artifact mappings. Other workflows show job and step metadata. When structured findings are unavailable, the reader checks up to 4 MiB of the original job log for failure categories, including package access and registry throttling. A log category alone cannot identify a test.
- GitHub can retain multiple archives with the same name. The reader requires one matching upload inside the job window, with the same run and revision and a verified SHA-256 digest. It reads only manifests, reviews, visual baseline coverage and diagnostic logs in memory. Limits are 25 MiB per archive, 4 MiB per evidence file and 16 MiB across up to 256 evidence files per archive. Missing or ambiguous artifacts, malformed data and gaps in attempt history remain visible. Counts reflect available evidence.

## Release Proof tripwire

`pnpm verify:ci:signature-tripwire` checks the latest completed Release Proof. Use `node scripts/ci-signature-tripwire.mjs --run 50112828549 --json` for a particular run. A recovered failure still requires triage. The tripwire exits nonzero on new signatures or missing evidence.

Only a reviewed entry with a specific lane, scenario, matching text, classification and disposition can identify a known failure in [the ledger](known-chronic-signatures.json). Wildcards and unclassified drafts cannot match. The optional local `--update-ledger` command drafts entries for inspection. It never approves a classification. No ledger entry changes a verification result.
