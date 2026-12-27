# Runtime Repair Sweep

Last updated: 2026-11-29

Status: **experimental.** The source on main includes the detect-only sweep ([Phase 0 as Built](#phase-0-as-built)), its first automatic repair ([Phase 1 as Built](#phase-1-as-built)), the link from findings to the Inbox's own recovery control ([Phase 3 as Built](#phase-3-as-built)) and the desktop app's restarts on System › Repairs ([Phase 4 as Built](#phase-4-as-built)). Installed-app validation remains open. The earlier design sections capture proposed behavior. The as-built sections describe the implementation.

## Purpose

GoatCitadel already recovers from many failures on its own, but each recovery lives inside one owner and runs only when that owner happens to look. Nothing watches *across* owners for work that has fallen between them: a run waiting on an approval that no longer exists, an approval that was answered but whose run never woke, a dead-lettered run whose cause was a five-minute provider outage, or a Gateway that has stopped answering at all.

The Runtime Repair Sweep is a Gateway background job that reports stuck states and can retry eligible dead-lettered runs through the durable owner. A separate watchdog is proposed for restarting an unresponsive Gateway.

## Relationship to Existing Repair Work

This design extends, and must not compete with, [Governed Self-Configuration and Self-Repair](./GOVERNED_SELF_CONFIGURATION_AND_REPAIR.md).

| | Governed self-configuration | Runtime Repair Sweep |
|---|---|---|
| Trigger | A typed blocker on a Chat turn, or an operator request | A periodic sweep that finds stuck runtime state nobody is looking at |
| Typical problem | Missing credential, invalid config, missing managed dependency | Orphaned waits, unresumed runs, transient dead letters, invisible approvals |
| Mutation owner | `GovernedRemediationCoordinator` with allowlisted recipes | The existing owner's own API (durable runs, approvals, channel delivery); anything beyond that is handed to the coordinator |

The sweep **detects and routes**. It never becomes a second repair engine. Any fix that changes configuration, a service, a dependency, or a credential is created as a remediation through the coordinator and its Change Plan, never applied by the sweep directly.

The existing `doctor` (`apps/gateway/src/doctor/`) is an operator-run CLI/TUI install check. The sweep is a different thing and should not reuse the name in operator copy.

## What Already Exists

| Mechanism | Owner | What it covers |
|---|---|---|
| Answer recovery ladder | `chat-agent-answer-recovery.ts` | Empty, reasoning-only, or limit-hit turns re-ask the model for a visible answer |
| Tool-call repair | `chat-agent-tool-call-repair.ts` | Malformed or misnamed tool calls |
| Global circuit breaker | `chat-tool-loop.ts`, `chat-agent-budget.ts` | Stops a turn after repeated tool failures |
| Lease reclaim | `durable-run-service.ts` | Runs whose worker died are reclaimed; after `DURABLE_LEASE_RECLAIM_LIMIT` (8) reclaims they are finalized instead of requeued |
| Recovery state projection | `deriveDurableRunOperationalState` | Labels runs `reclaimable`, `reclaiming`, `retry_budget_exhausted`, `dead_lettered`, `incomplete_worker_exit` |
| Operator recovery routes | `routes/durable.ts` | `POST /api/v1/durable/runs/:runId/resume`, `POST /api/v1/durable/dead-letters/:entryId/recover` (operator-only, manual) |
| Approval expiry | `approval-lifecycle-service.ts`, `approval-resolution-effects-service.ts` | Pending approvals past expiry are reconciled about every second by `system:approval-expiry` |
| Channel delivery approval parking | `channel-delivery-approval-recovery.ts` | Deliveries pause for an approval and resume through the part/attempt fence |
| Background scheduler | `background-scheduler.ts` | Non-overlapping, failure-isolated, shutdown-aware recurring jobs |
| Docker restart | `docker-compose.yaml` | `restart: unless-stopped` on the Gateway and Postgres services |

What is missing:

- nothing correlates state across owners (approvals ↔ durable waits ↔ sessions ↔ channel deliveries);
- dead letters and exhausted runs are only recovered when an operator finds them and calls the route by hand;
- recovery activity has no single operator-visible record ("what did GoatCitadel fix for itself this week?");
- the native Windows host launches the Gateway but does not appear to restart it after a crash (confirm in `LauncherService.cs` / `RuntimeStatusService.cs` before building).

## Three Tiers

1. **In-turn recovery** (exists). Fixes inside a single Chat turn. Unchanged by this design.
2. **Runtime Repair Sweep** (new, inside the Gateway). Finds and fixes stuck state across owners while the Gateway is healthy.
3. **Outside watchdog** (proposed for native Windows). A supervisor outside the Gateway would restart an owned process after repeated readiness failures. Docker Compose already handles container exits.

## Sweep Model

The sweep runs as one more `startBackgroundInterval` job in `GatewayService`, inside `tryRunWithSharedHostWork` so it respects shared-host admission. Each tick runs a fixed list of **detectors**. A detector reads owner state and emits **findings**. A finding is matched to at most one **recipe**.

### Finding

A durable, secret-free record:

- `findingId`, `detectorId`, `detectorVersion`;
- `subject`: typed references only (`runId`, `approvalId`, `sessionId`, `deliveryId`, `workspaceId`), never payloads;
- `fingerprint`: detector ID plus subject IDs, so the same problem seen on every tick is one finding, not many;
- `firstSeenAt`, `lastSeenAt`, `seenCount`;
- `state`: `observed | repairing | repaired | proposed | manual_required | suppressed | cleared`;
- `recipeId`, `recipeVersion`, attempt count, and the last sanitized outcome.

A finding clears when a complete detector read confirms the condition is gone.

### Recipe

Each recipe is code written ahead of time, never model-authored:

1. **Precondition**: re-read the owner's live state at apply time and stop if anything changed since detection (status, revision, lease owner, approval resolution).
2. **Action**: one call to the owner's existing API. The sweep holds no write path of its own into storage.
3. **Verify**: re-read owner state and confirm the intended transition happened.
4. **Budget**: maximum attempts per subject, cool-down between attempts, and what to do when the budget runs out (always: stop and report).

If a recipe cannot state all four, the finding is `manual_required`.

## Action Tiers

| Tier | When | Examples | Operator involvement |
|---|---|---|---|
| **A: Automatic** | Idempotent plumbing through an existing owner API that grants no new authority and repeats nothing the operator did not already ask for | Wake a waiting run whose approval is already resolved; resume a dead-lettered run once when its recorded cause is classified transient (rate limit, timeout, provider 5xx) | None. Recorded in the repair log. |
| **B: Proposed** | Anything that changes config, restarts a service, re-sends an external side effect, or retries a run that already used its automatic attempt | Restart an owned service; recover a dead letter whose cause is not transient; re-deliver a channel message | One-click approval in place, details on demand; created as a remediation through `GovernedRemediationCoordinator` |
| **C: Report** | No safe fix exists, or the fix is a human decision | An approval nobody can see; a run finalized after 8 reclaims; a crash loop | Shown in the repair log with the next safe action |

The original Tier A design required durable replay to prevent duplicate external effects. The shipped Phase 1 recipe excludes dedicated delivery and external-effect replay workflows. `isDurableChatTurnRecoverable` decides which Chat turns recover. A turn whose answer, or approval or question wait, was already committed and whose saved trace validates is settled from that trace, without calling the model or any tool again. One committed wait does run again: a turn waiting on delegated work whose children have all settled passes the gate, and recovery resumes the Chat runner (`resumeSettledFanout`), which collects the children's output and calls the model again to write the answer. Otherwise a turn that had started a tool is refused as unrecoverable, unless it was resuming after the user answered a question and every earlier tool step had finished with no outside effect. Any other recovered turn starts again from the user's message and calls the model again, so enabling the recipe requires operator opt-in.

## Candidate Detectors

Phase 0 runs these in detect-only mode. Which ones get recipes depends on what Phase 0 actually finds; none is known to be a live bug today.

| Detector | Condition | Proposed tier |
|---|---|---|
| `approval.resolved-wait-not-woken` | Approval is resolved, but its `approval.wait` durable run is still `waiting` after a grace period | C (was A): only the approval effects owner may wake it; see Phase 1 as Built |
| `approval.wait-orphaned` | An `approval.wait` run references an approval that no longer exists | C (was A): what a missing approval means for the parent run is a person's call |
| `approval.invisible` | A pending approval is linked without a workspace and is not install-wide, so it shows in no Inbox | C at first; later B (surface it install-wide) once the Inbox owner supports it |
| `approval.expiry-lagging` | A pending approval is well past expiry and the 1-second reconcile has not settled it | C: this means the expiry owner is unhealthy; report, do not resolve |
| `durable.dead-letter-transient` | Dead-lettered run whose recorded cause is classified transient | A once per run, then B |
| `durable.reclaim-exhausted` | Run finalized after reaching the reclaim limit | C: crash loop; attach the last errors |
| `durable.waiting-too-long` | Run `waiting` on an event key far past its `timeoutMs` | C, then a recipe per workflow key if a pattern appears |
| `channel.delivery-parked-too-long` | Delivery parked for approval past its window, with the approval already settled | A: resume through the part/attempt fence; B if it would re-send a part |

## Hard Rules

These are not tunable:

- The sweep **never resolves an approval**: not approve, deny, edit, or expire. Expiry stays with `system:approval-expiry`. The sweep may only wake work after a human or the existing expiry owner has resolved it, or report.
- The sweep never changes deny-wins policy, approval requirements, auth, path jails, network allowlists, tool grants, or capability activation.
- The sweep never kills a process it cannot prove it owns.
- The sweep never edits source, installed binaries, or runtime files directly. Source repair stays with governed Code Mode plus review; binary repair stays with the signed updater.
- A model never chooses, writes, or reports the result of a recipe.

## Guardrails

- **Feature flag**: `runtimeRepairSweepV1Enabled`, registered with the other settings flags (`packages/contracts/src/config-schemas.ts`, `change-plan.ts`). Detect-only can run without it; Tier A actions require it.
- **Budgets**: per-subject attempts (default 1 for Tier A), a per-recipe hourly cap, and a global hourly action cap. Reaching a cap stops all automatic actions for the rest of the window and records a single finding saying so.
- **Flap detection**: a subject repaired and then broken again more than twice becomes `manual_required` and is never auto-repaired again.
- **Audit**: every action is recorded with actor `system:repair-sweep`, detector, recipe, subject references, preconditions checked, and the verify result. Nothing secret-bearing.
- **Kill switch**: turning the flag off stops actions on the next tick and lets in-flight recipe calls finish; the next tick takes no new action.
- **Deployment profile**: Tier A enabled for `local_dev` and `trusted_local`; `remote_hardened` is detect-only until reviewed.
- **Tick cost**: bounded queries with limits; a tick that would scan more than its limit records a finding instead of scanning everything.

## Outside Watchdog (Native Windows)

The Windows host is the natural supervisor because it already launches the Gateway and polls runtime status.

- Restart the Gateway when authenticated readiness fails N times in a row (for example 3 checks, 10 seconds apart), using the same launcher path the host uses at startup.
- Back off between restarts (for example 5 s, 30 s, 2 min). After 3 restarts within 10 minutes, stop, show a tray notification with the last startup error, and leave the Gateway down. Never loop.
- Restart only a Gateway the host can prove it owns (process identity and lease), matching the "GoatCitadel-owned service" class in the governed self-configuration doc.
- Record each restart where the Gateway can read it after boot, so the sweep's repair log shows "restarted by the desktop host at 14:02 after 3 failed health checks."

Docker Compose uses `restart: unless-stopped` to restart a container after it exits. A Gateway container can stay running while its readiness checks fail. Readiness-based restart and repair-log integration under Docker are deferred.

## What Cannot Repair Itself

Self-repair changes runtime state, configuration, and data. It never changes shipped code. In a packaged install that includes the Gateway's JavaScript as well as the native host, so every code defect needs a rebuilt release and an update. That ranks the code by how costly its bugs are:

1. **The update path** (`DesktopUpdateService` and its handoff, verifier, and store). Every other shipped defect is fixed through it, so it must keep working even when the Gateway cannot start. It gets the strictest review, the widest test coverage, and no dependency on Gateway health.
2. **Code that runs when nothing else does**: the native Windows host, the launcher, and the watchdog. A defect here can leave the operator with nothing that can recover.
3. **The Gateway and everything else**: still shipped code, but the sweep, the coordinator, and the watchdog can contain its failures until an update lands.

Design consequences:

- The watchdog stays small and simple: health check, bounded restart, give up, notify. It makes no repair decisions. Anything smarter belongs in the Gateway sweep.
- Watchdog thresholds (check count, interval, backoff, give-up window) are read from a settings file with safe built-in defaults, so they can be tuned without a rebuild. An invalid file falls back to the defaults; it never disables the watchdog or makes it more aggressive.
- Recipe behavior that is likely to need tuning, such as budgets, grace periods, and which dead-letter causes count as transient, lives in configuration validated by schema, not in constants.
- New logic in the native host needs a reason it cannot live in the Gateway.

## Operator Surface

Following progressive disclosure:

- **Ops › Repairs** (new section): a short list of what was fixed, proposed, or needs a person, newest first, with plain-language subjects ("A chat reply was stuck waiting for an approval you already gave. It was resumed."). Details on demand.
- **Inbox**: only Tier B proposals, as one-click approvals in place.
- **Chat**: when a finding involves the current session, a small inline status on the affected turn. No new chat messages.
- No raw JSON as the primary view.

## Out of Scope for v1

- **Fixing code when an error appears.** That requires a coding agent working on source. A later phase may turn a recurring Gateway error signature into a proposed governed Code Mode run or a draft issue, always reviewed. Never automatic.
- Delegated child-to-parent repair, which stays blocked on the same follow-on as the governed self-configuration doc.
- Repairs needing secrets; those go through the coordinator's secure-input path.

## Rollout

| Phase | Scope | Exit proof |
|---|---|---|
| 0 | Detect-only sweep, findings in the `runtime_repairs` audit stream, read-only route, Ops › Repairs read-only list | Focused gateway tests per detector and a real-SQLite test; a live check on SQLite and PostgreSQL installs; a week of real findings reviewed by the owner |
| 1 | Tier A recipes for the detectors Phase 0 showed are real, with budgets, flap detection, audit, and the flag | Per-recipe tests including precondition drift and double-tick races; `verify:durable:recovery`; `verify:runtime:truth` |
| 2 | Windows host watchdog plus restart records | `verify:desktop`; a packaged-install kill test showing restart, backoff, and give-up |
| 3 | Tier B proposals. Built for stopped runs as a link to the Inbox's existing "Recover run" control (see Phase 3 as Built); Change Plans through `GovernedRemediationCoordinator` wait for a Tier B repair that has no existing operator control | Sweep, real-SQLite and page tests; rendered check of the link into the Inbox |
| 4 | The Windows watchdog's restarts and give-ups on System › Repairs, read from its restart log (see Phase 4 as Built) | Log reader tests on real files; page tests; rendered check with a seeded log; a packaged-install check after a watchdog restart |

## Phase 0 as Built

Phase 0 differs from the general model above in these deliberate ways:

- **Storage.** Each transition (`finding_observed`, `finding_cleared`) is one record in the `runtime_repairs` audit stream, which works unchanged on SQLite (a JSONL file) and PostgreSQL (`audit_events`, which has no stream-name constraint). Open findings and their `seenCount` live in memory and are rebuilt from the newest 1,000 stream records on the first tick after a restart. The original Phase 1 design proposed a revisioned findings table. The shipped recipe uses the durable run owner's version check and history, as described below.
- **States.** Only `observed` and `cleared` exist. A finding is cleared only when its check read its whole source and no longer reports it. If the source could not be read, or the read hit its limit, the finding stays open: a newest-first slice can push a still-stuck item out of view.
- **Detectors.** Six ship: `approval.resolved-wait-not-woken`, `approval.wait-orphaned`, `approval.no-inbox`, `approval.expiry-lagging`, `durable.dead-letter` (transient or not), and `durable.reclaim-exhausted`. `durable.waiting-too-long` and `channel.delivery-parked-too-long` are deferred: neither has a cheap bounded read today, and an approval wait legitimately lasts until its approval expires.
- **Reads.** Every source is a bounded owner query (500 waiting runs, 200 approval waits, 200 pending approvals, 100 expired-pending approvals, 200 dead letters, 200 most recent runs). A detector whose source hit its limit reports `truncated`.
- **Cadence and lifecycle.** The Gateway maintenance tick (every 60 seconds) calls the sweep, which runs at most every 5 minutes, starting 60 seconds after boot, inside shared-host `cron` admission. The maintenance scheduler already owns start, stop, and shutdown, so the sweep adds two lines to `GatewayService`.
- **No flag.** Phase 0 only reads and records, so it runs without `runtimeRepairSweepV1Enabled`. The flag arrives with the first Tier A recipe.
- **Route.** `GET /api/v1/ops/runtime-repairs` (operator-only, `no-store`) returns the in-memory snapshot of the Gateway process that answers. It has no mutating methods.
- **Page.** System › Repairs lives at `/system/repairs` (release status `experimental`). It belongs to the Health tab, which lists it under Related pages. The page only reads; each finding links to its run (`/work/runs/…`) or approval (`/inbox?approvalId=…`). A run with no recorded workspace, which includes many approval waits, opens Work's "Run workspace unknown" notice rather than the run.
- **Thresholds** are constants in Phase 0 (`RUNTIME_REPAIR_THRESHOLDS`). Moving them into validated configuration is part of Phase 1.

## Phase 1 as Built

Phase 1 adds one Tier A recipe and the guardrails around it. It was built before a week of Phase 0 findings was reviewed, so it covers only the case whose fix already has an operator-facing owner call; the rest stays report-only until real findings show a need.

- **One recipe.** `durable.dead-letter.recover-once` recovers a dead-lettered run whose failure looks temporary, through `DurableOperatorService.recoverDeadLetter`, the same call as the operator's Recover action, with actor `system:repair-sweep`. The recipe passes the run version it checked (`expectedRunVersion`), and the owner refuses a run that changed since, inside its recovery transaction: otherwise a run recovered and dead-lettered again in between (same dead-letter id) could be recovered a second time on a stale decision. The owner also checks the workflow's own recoverability (`isWorkflowRecoverable`; a Chat turn that already emitted output refuses).
- **Eligible workflows.** Only `chat.turn.execute`, `memory.maintenance` and `curator.tick` (`RUNTIME_REPAIR_RECOVERABLE_WORKFLOWS`). The allowlist excludes dedicated external-effect workflows (`connector.delivery`, `hook.delivery`, `external_side_effect.replay`) and orchestration, proactive and approval-wait runs. A Chat turn that had started a tool is not recovered unless its committed trace validates (it is then settled without running again, except a settled delegation wait, which resumes the Chat runner) or it is the no-effect continuation after a user's answer described above. Settings may narrow the allowlist.
- **Approval waits are report-only.** An answered approval wakes its wait run through an approval effect whose worker defers the wake for materialization, delegation scope, native-runtime parents and orchestration parents. A direct wake from the sweep would skip those rules, and the effects owner has no re-drive call, so `approval.resolved-wait-not-woken` became Tier C. `approval.wait-orphaned` became Tier C too: deciding what a missing approval means for a parent run is a person's call. Detector version 2 records the change.
- **Preconditions** at apply time, read between two reads of the run so the failure classified and the version handed to the owner belong to the same run generation: the dead letter is still unresolved, the run is still `dead_lettered`, the failure still reads as temporary, the workflow is eligible, and the run stopped within `maxAgeHours` (default 24). The run's history must hold fewer than `maxPerRun` (default 1) `dead_letter_recovered` events, including operator recoveries. Storage reuses the dead-letter ID when the run fails again, so the age uses the later of the dead letter's creation and the run's last update. If the repaired finding returns, the recipe checks eligibility and the remaining budget again.
- **Evidence first.** `repair_started` is written to the `runtime_repairs` stream before the owner call; if that write fails, nothing happens. `repair_finished` records the outcome (`succeeded`, `failed`, `not_eligible`), the new finding state and what was verified.
- **Verify.** After the call, whether or not it threw, the recipe re-reads the dead letter and the run; it counts as repaired only when the dead letter is resolved and the run left `dead_lettered`.
- **Budgets and flapping.** The per-run budget lives in the owner's own history, so it survives restarts and holds across processes. A recurring failure goes to the operator once the configured per-run budget is exhausted. The rolling hourly cap (`maxPerHour`, default 5) pauses automatic repairs until enough starts age out of the last hour to bring the count below the cap. The sweep records the pause once and rebuilds the count from `repair_started` records after a restart. If that read hits its 1,000-record limit and the oldest record is less than an hour old, the sweep stays paused (`history_unknown`) until that record is an hour old. With one recipe, the per-recipe and global caps are the same.
- **States.** Findings now move through `observed`, `repaired` or `manual_required`, and `cleared`. A repaired finding stays open until a complete detector read confirms that the dead letter is resolved. Repair state is rebuilt from `repair_finished` records after a restart. The `repairing` state is reserved for a later phase.
- **Flag and profile.** `runtimeRepairSweepV1Enabled` (off by default, labelled "Automatic repairs") gates every action and is read on every tick, so switching it off stops new repairs on the next tick. Under `remote_hardened` the sweep stays detect-only whatever the flag says. Detection keeps running without the flag.
- **Settings.** Thresholds and budgets moved from constants to `assistant.runtimeRepair` in the config file: `resolvedWaitGraceMinutes`, `orphanedWaitGraceMinutes`, `noInboxGraceMinutes`, `expiryLagMinutes` (1–60), `extraTransientMarkers` (up to 20 plain-text markers, 3–60 characters, matched case-insensitively, never as patterns), and `automaticRecovery.{workflows, maxPerRun (1–3), maxPerHour (1–20), maxAgeHours (1–168)}`. They are validated on every tick, one value at a time: an invalid value falls back to its default and is listed on the Repairs page, so a bad file never stops the sweep or the Gateway. The config loader passes the section through as written, even when it is not an object, and a Settings save writes it back unchanged. Problem messages never repeat a rejected value.
- **No findings table.** The planned table was for compare-and-swap; the owner's version check and history give that, so findings stay in the audit stream and no migration is needed.
- **Page.** System › Repairs holds the "Automatic repairs" switch, a governed Settings change for `runtimeRepairSweepV1Enabled` with its one-click approval in place (Change Plan owner `automatic-repairs`), plus the limits in force and a note when the saved switch and the sweep differ until the next check. It says whether automatic repairs are on, off, hardened or paused, labels each finding by where it stands ("Fixed automatically", "Needs you", "Can be retried automatically"), shows what each repair did, and flags invalid settings. Nothing on the page changes a run or an approval. The flag can also be set in the config file or with `GOATCITADEL_FEATURE_RUNTIME_REPAIR_SWEEP_V1_ENABLED`.

## Phase 3 as Built

Phase 3 was planned as Tier B proposals created through `GovernedRemediationCoordinator` and Change Plans. Two facts changed it:

- **The coordinator is not composed in production.** The Gateway registers its Change Plan adapter without `continueRemediation`, so a remediation plan stops at `manual_required` ("production coordinator is not registered"). The coordinator is also shaped around a blocked primary Chat turn (secure input, prompts, resuming the waiting turn), which a stopped background run does not have.
- **The Inbox already offers the Tier B step for stopped runs.** Every unresolved dead letter in a workspace is an Inbox item, "Recover stopped run". Its "Recover run" control re-reads the run before acting, checks eligibility, warns that recovery can rerun steps and external effects, and calls the same durable owner. A Change Plan would have put a second Inbox item on the same run, and needed a `change_plans.kind` migration on SQLite and PostgreSQL plus a system actor confirming its own plans.

So Phase 3 connects the sweep to that existing control instead of adding a parallel one:

- Each `durable.dead-letter` finding records which workspace's Inbox lists the run, by the Inbox's own rule (`runWorkspaceId` from `inbox-projection-model.ts`): `inboxWorkspaceId`, or `inboxListed: false` when no Inbox lists it (the run is gone, names no workspace, or names two that disagree). These are facts, not subject IDs, so they never change a finding's identity, and a failed lookup only drops the link: the finding is still recorded and its detector stays healthy.
- On System › Repairs, a stopped-run finding that leaves the next step to the operator (needs a decision, needs you, or could be retried while automatic repairs are off) links "Recover in Inbox" to `/inbox?item=dead_letter:<id>&workspaceId=<workspace>`. A run no Inbox lists says so plainly and links to the run. A run the sweep will retry, or already retried, still opens the run.
- Approval findings keep their Phase 0 links. `approval.no-inbox` stays Tier C: making such an approval visible would change its linkage, which no approval owner call offers. Approvals created now name a workspace or show in every Inbox, so it only finds ones saved by an earlier version.

A Change Plan path is still the right shape for a Tier B repair that has no existing operator control, such as restarting a GoatCitadel-owned service. It is deferred until such a detector exists, and will need the production coordinator composition or a narrow adapter of its own, the kind migration on both databases, and an explicit rule for a system actor confirming its own plan.

## Phase 4 as Built

Phase 4 finishes the last step of the [Outside Watchdog](#outside-watchdog-native-windows) design: record each restart where the Gateway can read it after boot. It adds no detector and no action.

- **Where the record is.** The Windows app's watchdog already appends each restart and give-up to `runtime/logs/desktop-watchdog.jsonl` under the install root, keeping the newest 200 entries. The Gateway finds that folder from the launcher's `GOATCITADEL_STARTUP_FAILURE_FILE`, which names `runtime/logs/gateway-startup-failure.json` beside it. It reads the log only when that path has the shape the startup-failure guard accepts. No launcher change and no new setting. A Gateway the launcher didn't start, such as Docker or a dev run, reports `unsupported`, and the page shows nothing.
- **Reading.** Each `GET /api/v1/ops/runtime-repairs` reads the newest 256 KiB of the log. It keeps valid `schemaVersion: 1` records from the last 7 days and none dated after now, newest first, at most 20. Lines that aren't valid records are counted and skipped. A missing file means no restarts. A read error, or a folder in place of the file, is `unreadable`, never "no restarts", and logs a warning with only the error code: the path and message can name the operator's home folder. Each reason is flattened, has secrets and home folders removed, and is cut to 300 characters; the desktop app's process id is dropped. The read happens per request and outside the sweep's check, so it can't slow down or fail a check.
- **Page.** System › Repairs shows "Restarted by the desktop app" after the findings and before Checks. It shows in every state, including before the first check, because right after a watchdog restart the first check hasn't run yet. Each row says what happened in plain words, with a "Restarted" or "Gave up" badge, "Restart N of M" or "After N restarts", and the time. What the watchdog saw is in technical details. After restarts, the give-up wording names no cause, because the watchdog stops at its limit or on a startup failure a restart can't fix. The restart count covers only the watchdog's window, and its limit is at least 1, so a give-up with no restart in the window can only be that startup failure, and says so. A log that couldn't be read, or lines that couldn't, say so. The section is hidden when nothing falls in the window.
- **Not findings.** Restarts don't count toward Open or Cleared and are not written to the `runtime_repairs` audit stream. Readiness-based restarts under Docker stay deferred.

## Open Questions

1. Should Tier A default on once Phase 1 proof passes, or stay opt-in until the owner has watched the repair log for a while? *Phase 1 ships it opt-in (off by default).*
2. Which dead-letter causes count as transient? *Phase 1 uses HTTP 429, provider 502/503/504, overloaded, rate limit, timeouts, and connection reset/refused, plus any `extraTransientMarkers` the operator adds.*
3. Grace period before `approval.resolved-wait-not-woken` fires. *2 minutes by default; `resolvedWaitGraceMinutes` tunes it.*
4. Should the repair log notify the phone (mobile push) for Tier C findings, or only show in Ops?
5. Is the Windows host allowed to restart the Gateway while a Chat turn is streaming, or should it wait for drain when the Gateway is still answering liveness but failing readiness?
