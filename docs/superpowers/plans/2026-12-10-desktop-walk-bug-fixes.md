# Desktop Walk Bug Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the four bugs found in the 2026-12-10 usability walk of the installed 0.9.12 desktop app: wrong schedule next-run times, missed maintenance runs that never catch up (and a Health card that hides it), plain-text files written as document templates, and tool-written files missing from Library › Artifacts.

**Architecture:** Gateway-side fixes in the cron automation service, backup health projection and policy-engine document writers, plus one Library loader change. No new dependencies, no schema changes except where Task 6 records an existing row type.

**Tech Stack:** TypeScript, Fastify gateway (`apps/gateway`), `packages/policy-engine`, React mission-control-next (`apps/mission-control-next`), vitest.

**Spec:** The walk findings, summarised here (no separate spec doc):
1. After any run, a job's `nextRunAt` is saved as the run's minute + 1 (Cost Report 06:00:04 → 06:01; backup Dec 1 10:30 → 10:31), so Work › Schedules shows every job "Overdue".
2. `private_beta_backup_daily` (02:30 America/Los_Angeles) and `memory-flush-daily` have not run since Dec 1 because the app was closed in their 5-minute window; nothing catches up. System › Health › Backups still says "Verified" because the installer's `pre-upgrade-*` backup is the newest.
3. "Create usability-check.txt containing the single line: desktop walk 2026-12-10" wrote `usability-check\n\ndesktop walk 2026-12-10\n\nSummary\ndesktop walk 2026-12-10\n` via `documents.create`.
4. Library › Artifacts said "Nothing has been saved here yet" while Scripts listed that file.

## Global Constraints

- No new dependencies. Run vitest with `--maxWorkers=2` at low priority; one heavy job at a time.
- Never `prettier --write` a directory glob; format only files you touched.
- Rebuild `@goatcitadel/contracts` / `@goatcitadel/policy-engine` dist after changing them before running app tests that import them.
- UI copy is plain language, no "projection", "endpoint", "checkout".
- Approval, deny-wins and path-jail behaviour must not change.

## Review Focus

1. A job whose app was closed for 9 days catches up **once**, not once per missed day — test `catches up a missed daily backup once after a 9-day gap` (Task 2).
2. Agent-turn schedules (Commitment follow-up, user chat timers) must **not** fire late on app start; only maintenance actions catch up — test `does not catch up agent_turn jobs` (Task 2).
3. A run that finishes after its window closes (e.g. 02:37 for a 02:30 job) still gets tomorrow 02:30 as next run — test in Task 1.
4. A `.txt` request with explicit sections still writes them; only the fallback "Summary" is dropped — test `keeps explicit sections in txt` (Task 4).
5. Library must not list the same file twice when it is both a saved transcript artifact and a tool-written file — test `dedupes by path` (Task 6).

---

### Task 1: Next run after a finished run skips the current due window

**Files:**
- Modify: `apps/gateway/src/services/gateway/cron-automation-service.ts` (`recordCronRunSuccess` ~1772, failure path ~1875)
- Modify: `apps/gateway/src/services/gateway/cron-next-run-projection.ts` (`withProjectedNextRun`)
- Test: `apps/gateway/src/services/gateway/cron-automation-service.test.ts`, new `apps/gateway/src/services/gateway/cron-next-run-projection.test.ts`

**Interfaces:**
- Produces: `computeNextCronJobRunAfterFinish(job: CronJobRecord, finishedAt: Date): string | undefined` (exported from cron-automation-service.ts) — one-shot/eventWake keep current behaviour; recurring jobs search from `max(finishedAt, end of the due window that contains finishedAt)` so the result is never inside the window just used.

- [ ] **Step 1: Failing tests** — `computeNextCronJobRunAfterFinish` for `"0 * * * * America/Los_Angeles"` finished at `2026-12-11T06:00:04Z` → `2026-12-11T07:00:00.000Z`; for `"30 2 * * * America/Los_Angeles"` finished at `2026-12-01T10:30:07Z` → `2026-12-02T10:30:00.000Z`; finished late at `2026-12-01T10:37:00Z` → `2026-12-02T10:30:00.000Z`. `withProjectedNextRun` with enabled recurring job whose stored `nextRunAt` is more than 5 minutes before `now` returns the next real occurrence and `nextRunProjected: true`; a stored future `nextRunAt` is returned unchanged.
- [ ] **Step 2: Run** `pnpm --filter @goatcitadel/gateway exec vitest run src/services/gateway/cron-next-run-projection.test.ts src/services/gateway/cron-automation-service.test.ts --maxWorkers=2` (from `apps/gateway`) — expect the new cases to FAIL.
- [ ] **Step 3: Implement** `computeNextCronJobRunAfterFinish` (reuse `computeNextCronRunAfterOccurrence` with the occurrence from `computeCronOccurrenceScheduledFor(job, finishedAt)`) and use it at both finish paths; make `withProjectedNextRun` re-project a stale past `nextRunAt`.
- [ ] **Step 4: Run** the same command — PASS.
- [ ] **Step 5: Commit** `fix(gateway): next run after a schedule finishes skips its own window`.

### Task 2: Maintenance schedules catch up one missed run

**Files:**
- Modify: `apps/gateway/src/services/gateway/cron-automation-service.ts` (`runDueTaskCronJobs` ~1415, new helpers beside `isExplicitCronJobDueNow` ~2365)
- Test: `apps/gateway/src/services/gateway/cron-automation-service.test.ts`

**Interfaces:**
- Produces: `CRON_CATCH_UP_ACTIONS: ReadonlySet<CronJobRecord["action"]> = new Set(["backup", "memory_flush", "update_review"])`; `findMissedCronOccurrence(job: CronJobRecord, now: Date, lookbackMs = 7 * 24 * 60 * 60 * 1000): string | undefined` — the latest scheduled occurrence `<= now` that is after `lastRunAt`, within the lookback, not in the current window; `undefined` when `lastRunAt` is missing (never-run jobs wait for their window), the action is not in the set, or the job is one-shot/eventWake.

- [ ] **Step 1: Failing tests** — `catches up a missed daily backup once after a 9-day gap` (lastRunAt Dec 1 10:30Z, now Dec 11 06:00Z → exactly one `runCronJobNow` call with `scheduledFor` = Dec 10 10:30Z and `admissionKey: "scheduled:2026-12-10T10:30:00.000Z"`; second tick → no call); `does not catch up agent_turn jobs`; `does not catch up a never-run job`; `ignores misses older than 7 days`.
- [ ] **Step 2: Run** the Task 1 command — FAIL.
- [ ] **Step 3: Implement** — in the admission loop, when `isExplicitCronJobDueNow` is false, compute `findMissedCronOccurrence`; if present, admit with the existing backoff check and `reason: "scheduled_due"`, `scheduledFor` = the missed occurrence. Find the occurrence by stepping back from `now` with `doesCronScheduleMatch` at window starts (bounded by the lookback).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `fix(gateway): catch up one missed backup, memory flush or update review`.

### Task 3: Backup health says when the scheduled backup is stale

**Files:**
- Modify: `apps/gateway/src/services/backup-retention-service.ts` (`inspectLatestBackupTrust` ~385) — return `kind: "scheduled" | "pre_upgrade" | "manual"` (from the `pre-upgrade-` / `private-beta-` prefix) and `latestScheduledCreatedAt?: string`.
- Modify: `apps/gateway/src/services/runtime-authority-projection-service.ts` (`buildBackupItem` ~785) — warn when the backup job is enabled and `latestScheduledCreatedAt` is older than 36 h (or missing).
- Modify: `apps/mission-control-next/src/cockpit/areas/system/health-overview.ts` (`backupHealthCheck` ~34) — "Needs attention" state with copy `Scheduled backups haven't run since {date}. The newest backup was made before an upgrade.`
- Test: `backup-retention-service.test.ts`, `runtime-authority-projection-service.test.ts`, `health-overview.test.ts`

- [ ] **Step 1: Failing tests** — newest `pre-upgrade-*` + `private-beta-20261201` gives `kind: "pre_upgrade"`, `latestScheduledCreatedAt` = Dec 1; projection with now = Dec 11 and job enabled yields a stale/attention item naming Dec 1; health card shows the copy above and not "Verified".
- [ ] **Step 2: Run** gateway tests (Task 1 command with these files) and `pnpm --filter @goatcitadel/mission-control-next exec vitest run src/cockpit/areas/system/health-overview.test.ts --maxWorkers=2` — FAIL.
- [ ] **Step 3: Implement** as above; exact-byte verification of the newest backup is unchanged.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `fix(backups): flag stale scheduled backups even after an upgrade backup`.

### Task 4: Plain-text documents hold exactly what was asked for

**Files:**
- Modify: `packages/policy-engine/src/document-artifacts.ts` (`buildPlainText` 149) — when `input.bodySummaryIsFallback` and body is non-empty, write the body alone (`${body.trimEnd()}\n`), same rule as `document-pdf.ts:89`.
- Test: `packages/policy-engine/src/document-artifacts.test.ts`

- [ ] **Step 1: Failing tests** — `txt with only a body writes the body verbatim` (title "usability-check", body "desktop walk 2026-12-10", fallback section Summary, `bodySummaryIsFallback: true` → exactly `"desktop walk 2026-12-10\n"`); `keeps explicit sections in txt` (unchanged output when `bodySummaryIsFallback` is false).
- [ ] **Step 2: Run** `pnpm --filter @goatcitadel/policy-engine exec vitest run src/document-artifacts.test.ts --maxWorkers=2` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS; rebuild policy-engine dist.
- [ ] **Step 5: Commit** `fix(documents): a plain-text file holds only its body`.

### Task 5: `artifacts.create` writes given content verbatim

**Files:**
- Modify: `packages/policy-engine/src/tool-executor/artifact-executor.ts` (`artifactsCreate` 81) — when `args.content` is a string, write it as-is (no heading/template/date lines).
- Modify: `packages/policy-engine/src/tool-registry.ts` (2325) — add `argSchema` with `path` (required), `content`, `title`, `template`, `body`; description: "Create a workspace file. Pass `content` to write it exactly; otherwise a titled template is used."
- Test: new `packages/policy-engine/src/tool-executor/artifact-executor.test.ts` (temp dir inside the sandbox write root).

- [ ] **Step 1: Failing test** — `content is written verbatim` → file bytes equal `"desktop walk 2026-12-10\n"`; `template path unchanged without content`.
- [ ] **Step 2: Run** policy-engine vitest on that file — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `fix(artifacts): write supplied content exactly`.

### Task 6: Library › Artifacts lists files written by artifact tools

**Files:**
- Modify: `apps/gateway/src/services/chat-generated-artifact-service.ts` (`listChatGeneratedArtifacts` ~20) — also include successful `artifacts.create`, `documents.create`, `presentations.create` tool runs for the workspace, read through the same storage query the Scripts inventory uses (`packages/storage/src/script-inventory-repo.ts:100-103`; extract it to a shared repo method `listExecutedArtifactToolFiles(workspaceId, limit)` rather than duplicating SQL).
- Test: `apps/gateway/src/services/chat-generated-artifact-service.vitest.test.ts`, `packages/storage` test for the extracted method.

- [ ] **Step 1: Failing tests** — a successful `documents.create` run for `usability-check.txt` appears in the list with its path and source conversation; `dedupes by path` when a transcript artifact has the same path.
- [ ] **Step 2: Run** gateway + storage vitest on those files — FAIL.
- [ ] **Step 3: Implement**; Scripts keeps using the extracted method too.
- [ ] **Step 4: Run** — PASS; confirm `library-resources.test.ts` still passes.
- [ ] **Step 5: Commit** `fix(library): show files written by artifact tools`.

### Task 7: Verify in the installed app

- [ ] `pnpm typecheck`, `pnpm verify:gateway:async-boundary`, `git diff --check`.
- [ ] Build a preview installer, upgrade the local install, then in the desktop app: Work › Schedules shows real next times; System › Health › Backups shows the stale warning until the catch-up backup runs, then "Verified"; ask Chat for the same one-line `.txt` and confirm the bytes; Library › Artifacts lists it.
