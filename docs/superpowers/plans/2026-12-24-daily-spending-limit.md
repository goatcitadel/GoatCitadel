# Daily Spending Limit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An optional daily dollar limit, set by the operator, that stops new paid model calls and keeps work already done.

**Architecture:** `ModelUsageAccountingService.prepareDispatch` is the one step every tracked call passes, including embeddings that skip `LlmService`. It gets one optional check that runs before anything is recorded. A new Gateway service, `DailySpendingLimit`, owns the decision. The Chat runner reuses the stop from goatcitadel/GoatCitadel#1016.

**Spec:** `docs/superpowers/specs/2026-12-24-daily-spending-limit-design.md`

## Global Constraints

- No limit by default. Any amount of zero or more. Zero stops every paid call.
- `budgets.dailyUsdHardCap` keeps its meaning for automatic background work. Only a value other than 50 is read as the operator's limit, and only while `dailyUsdLimit` is absent. `null` means "no limit" and is saved.
- Subscription and local calls neither count nor stop.
- A refusal is an `LlmDispatchGuardRejectedError`, so nothing retries it or falls back to another model.
- Do not edit goal files. Do not run `architecture:baseline:update`.

## Review Focus

- Cost can't be read: paid calls are refused with a plain reason, and subscription and local calls still work.
- The limit is raised or removed while a reply runs: the next call uses the new value.
- A reply on a subscription goes on when other paid work has used the limit.
- Helpers and scheduled turns, which have no turn extension, also keep their work.
- UTC midnight passes during a reply: the new day starts at zero.

## Task 1: Setting

**Files:** `packages/contracts/src/{config-schemas,change-plan}.ts`, `apps/gateway/src/config.ts`, `routes/dashboard.ts`, `routes/dashboard-settings-change-plan.ts`, `services/gateway/runtime-settings.ts`, `services/settings-auth-service.ts`, `services/runtime-configuration-change-plan-adapter.ts`, and their tests.

**Produces:** `budgets.dailyUsdLimit?: number | null`; `resolveDailyUsdLimit(budgets): number | undefined`; settings field `dailyUsdLimit: number | null`; Change Plan operation `{ operation: "daily_spending_limit"; limitUsd: number | null }`.

- [x] Tests: absent with 50 gives none; absent with 20 gives 20; `null` with 20 gives none; `0` gives 0; negative and non-finite amounts are refused; a direct save outside a Change Plan is refused.
- [x] Implement beside `automaticBackgroundUsdCap`, then run the tests.

## Task 2: The check

**Files:** `packages/gateway-core/src/model-usage-accounting.ts`; create `apps/gateway/src/services/daily-spending-limit.ts` and test; wire in `gateway-service.ts`; `media-generation/chat-image-tool.ts` and its callers.

**Produces:**

- `ModelUsageAccountingService.setDispatchAuthorizer(authorize?: (input: BeginModelUsageDispatchInput) => Promise<void>)`, awaited first in `prepareDispatch`.
- `class DailySpendingLimitError extends BudgetExceededError`
- `DailySpendingLimit`: `authorize(input)`, `readStop(call?)` and `readStopFor(providerId?, model?): Promise<string | undefined>`, `runClosingAnswer<T>(work): Promise<T>`, `readStatus(): Promise<DailySpendingStatus>`
- `DailySpendingStatus { limitUsd: number | null; spentUsd: number; unpricedCalls: number; resetsAt: string }` in contracts.

- [x] Tests: below, at and above the limit; no limit reads no costs; subscription and local pass; unpriced is refused; unreadable costs are refused; a closing answer passes and the next call does not; the day changes at UTC midnight.
- [x] Images use this check. Remove the `dailyUsdHardCap` image check. Keep image calls one at a time.
- [x] `chat-daily-limit.integration.test.ts` passes. Add no limit, the untouched 50, and a new live voice session refused.

## Task 3: A reply that reaches the limit partway

**Files:** `apps/gateway/src/services/chat-turn-agent-runner.ts`, test `chat-turn-agent-runner.daily-limit.test.ts`.

- [x] Tests: stop after a tool result gives `partial`, `budget_exceeded`, `change_spending_limit`, one closing call and no more tools; a refused first call gives `failed`, the plain message and no retry; a refused closing call keeps the work; a helper without an extension keeps its work.
- [x] Check with `readStop` before a model call and before tools start, and also handle a refusal raised by the call itself.

## Task 4: Settings and Chat

**Files:** create `apps/mission-control-next/src/cockpit/areas/settings/DailySpendingLimitControl.tsx` and test; `BudgetModeControl.tsx`, `settings-approval-owner.ts`, `chat/ChatTurnFailureCard.tsx`, `chat/ChatTranscriptContent.tsx`, `chat/chat-optional-vocabulary.ts`; shared `api/types.ts`, `api/settings-operations.ts`.

- [x] Tests: empty saves `null`; an amount saves as a number; invalid text can't be saved; today's cost, reset time and uncounted calls show; the Chat card links to the setting.
- [x] Check in a running Cockpit: light and dark, 375 px, keyboard and focus, approval, and a real stop.

## Task 5: Proof and docs

- [x] `CHANGELOG.md`, `docs/1_0_CONTRACT.md`, focused suites, `pnpm typecheck`, `pnpm docs:check`, `pnpm verify:gateway:async-boundary`, `git diff --check`, one fresh review of the branch, then the PR.
