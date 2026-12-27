# Compound Engineering Capabilities

GoatCitadel implements four compound-engineering capabilities natively. They reuse Gateway-owned state, Prompt Pack benchmarks, Assembly, durable Chat delegation, approvals, Code Mode, and Library Knowledge. No external plugin runtime or alternate Chat/Cowork/Code surface is introduced.

All four features are on by default and independently controlled; an operator can turn each off. They became default-on on 2026-11-20 with every other shipped feature switch, before the enablement proof described below was recorded:

| Capability | Feature flag | Canonical owner |
|---|---|---|
| Prompt retune campaigns | `promptRetuneCampaignV1Enabled` | Prompt Pack service and benchmark runner |
| Structured review findings | `structuredReviewV2Enabled` | Project code review service, review readiness service and Assembly |
| Delegated filesystem scope expansion | `delegationScopeExpansionV1Enabled` | Delegation step state, policy engine, durable approvals |
| Engineering learnings | `engineeringLearningsV1Enabled` | Engineering learning service and Library Knowledge |

## Prompt retune campaigns

Campaigns freeze the Prompt Pack content hash, selected tests, provider/model matrix, execution style, scoring-policy hashes, repetition count, benchmark-run budget, and success bar. The A/A pass runs the existing benchmark executor two through ten times and records the largest pairwise variation for each metric as its noise floor. Candidate improvement must strictly exceed that floor and satisfy the frozen absolute and non-regression quality gates.

Every hypothesis, content hash, benchmark run, metric result, and rejected or inconclusive disposition is retained. The runtime never edits or promotes prompt content. Replay regression now prefers an exact `baselineBenchmarkRunId`; the temporary `baselineRef` compatibility input accepts only validated ISO timestamps, and clients may not send both.

## Structured review

### Code review of a project

**Code review** on a project's page in Chat has one to six models review the uncommitted changes in the project's folder. The first model reads the changes and reports problems. Each later one checks what the models before it found and adds what they missed. A finding that a later model rules out moves to the handled ones with that model's reason, and the person can bring it back.

What the models read:

- The changes since the last commit, including new files that Git doesn't ignore. When the project's folder is part of a larger repository, only the files below the project's folder.
- Not read, and listed by name instead: files whose names usually mean secrets (such as `.env` and `prod.env`, `credentials.json`, `terraform.tfvars` and private keys), files that aren't text, links, other repositories inside the folder, files with a merge conflict, and files with more than 4 MB of changes.
- In the files that are read, secrets that GoatCitadel recognizes are replaced with `[REDACTED]`. It can't recognize every one, so a password in a file with an ordinary name can reach the models.
- When the changes are longer than the smallest chosen model can read, the longest files are left out. The review's page names every changed file that the models didn't read. More than 2,000 changed files can't be reviewed at once.
- Models get no tools. The changes are untrusted, and the prompt marks them as data. That lowers the risk that text in a file steers a model; it can't rule it out.

The Gateway finds the folder from the saved project, inside the folders GoatCitadel may use, and never takes a path from the client. It runs no command that the repository defines (hooks, external diff and text conversion, filters, file system monitors), fetches nothing and never asks for a password.

A review runs as an Assembly run whose record names the project and the models. The changes are only held in memory, except for the lines that a finding quotes (at most 24), which are saved with that finding. One model call may take up to 30 minutes. A review that is stopped, or that GoatCitadel's own stop interrupts, keeps what its finished models found. Turning **Code reviews** off or deleting the project stops a running review too. The project's page lists its 50 newest reviews.

One review of a project runs at a time. When several Gateways use the same database, that counts for all of them together, and each can stop a review that another one runs. What a model answers after the stop isn't saved. A model call that is under way in another Gateway ends within about 20 seconds.

There is no built-in limit on money or tokens. A spending limit of any amount is optional: before each model starts, GoatCitadel estimates from list prices what the rest of the limit can pay for. The limit isn't exact:

- It is an estimate. A call that fails for a passing reason is sent up to three times without another check, so a review can end above the limit.
- An answer from a ChatGPT or Claude Code subscription can't be cut short, so one such model can go well over the limit.
- A call that ends without saying what it used counts at the most it can have cost. Later models may then not be asked, and the review says why.
- A model without a known price counts as $0.

The installation's daily spending limit applies too.

What the person can do with a finding:

- **Fix it** makes a conversation in the project with the request ready in the message box. Nothing is sent, spent or edited until the person sends it. The unsent text is kept only in the browser or app where it was made; **Prepare the request again** puts it in the same conversation's message box elsewhere, or after it was cleared. Code Mode never works on a project's finding.
- **Make a task** adds a task to the project's workspace, and **Not a problem** puts the finding aside.
- **Close finding** ends a finding whose fix was asked for. That is the person's own decision: a later review can show whether the problem is gone, but a review reads only uncommitted changes, so none can follow a fix that is already committed. GoatCitadel links the later review, or says that no review confirmed the fix. It says when files were saved after the request, and never that it verified the fix.

The routes are under `/api/v1/review/projects/:projectId` and are for operators only.

### Review of GoatCitadel's own source

A review started without a project (`POST /api/v1/review/runs`) reads the folder that GoatCitadel runs from, so it needs a Git checkout of the source and fails in an installed app. No screen starts one.

Review runs freeze the reviewed SHA, diff hash, and changed-file inventory. General correctness and test coverage always run; security, storage, UI/accessibility, agentic runtime, and Ops/release lenses are selected from the inventory. Assembly supplies the existing critique orchestration and model receipts.

Findings are read-only evidence records. High-confidence and P0/P1 findings must meet evidence rules. Advisory findings cannot request a fix. A fix request creates an approval-gated Code Mode run, and closure requires verification evidence plus a completed follow-up review. The legacy finding import endpoint remains an additive adapter and may mirror accepted findings to Tasks.

## Delegated filesystem scope expansion

Eligible delegated code workers receive the internal `submit_work_result` tool. It records a typed result but grants no authority. A scope request leaves the delegation step active at the durable approval wait and creates a `delegation_scope_expansion` approval bound to the run, step, child dispatch generation, and current scope hash.

Approval expands only the canonicalized workspace-relative paths and resumes the same durable run. Rejection, expiry, or stale authority blocks the step. Traversal, broad roots, globs, duplicates, absolute paths, junction/symlink escape, write-jail violations, and out-of-scope resulting diffs fail closed. This capability does not expand tool, network, connector, or data permissions and does not claim hostile-code sandboxing.

## Engineering learnings

Engineering learnings are first-class records, not personal Notes and not implicit `MemoryLifecycleService` writes. Eligible verified Code Mode work can create at most one proposal per source run. Proposals remain unavailable to context retrieval until an approval applies activation, update, consolidation, replacement, rejection, or archival.

Active reads are workspace/project/path scoped, recheck source file hashes and commit reachability, and include visible source-run and verification citations. Missing or changed source evidence marks a record stale and removes it from automatic context until reviewed.

## Proof lanes

- `pnpm verify:prompt-retune`
- `pnpm verify:engineering-learnings`
- `pnpm verify:storage:migration-parity`
- `pnpm verify:runtime:truth`
- `pnpm verify:agentic:contracts`
- `pnpm verify:agentic:governance`
- `pnpm verify:agentic:proof`
- `pnpm verify:surface:regression`
- `pnpm verify:visual:regression`
- `pnpm docs:check`

Default enablement was meant to require both SQLite/PostgreSQL parity and packaged Mission Control proof; source typecheck or focused unit tests alone are not an enablement decision. That proof is not recorded for these four features yet, so they stay outside the `1.0` claim (see [the 1.0 contract](1_0_CONTRACT.md)) even though they ship switched on.
