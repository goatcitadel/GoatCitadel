# GitHub Security Findings — Triage Reference

Last updated: 2026-12-18

This document explains how to triage the recurring categories of GitHub Security findings against this repo and how to fix them **once** without rediscovering the same root cause every time. New AI agents (Claude, Codex, Copilot review bots) and human contributors should read this before opening a PR that touches rate-limit configuration, stream pipeline error handling, Dependabot alerts, the secret-scanning allowlist, or the synthetic-token fixtures used by the secret-redaction tests.

This document supersedes ad-hoc dismissals. It does not override [SECURITY.md](../../SECURITY.md) or [AGENTS.md](../../AGENTS.md).

---

## TL;DR for AI agents

Before opening a PR that touches any of these areas, stop and read the matching section below:

| If the alert / change involves… | Read |
|---|---|
| CodeQL rule `js/missing-rate-limiting` on a Fastify route | [§1](#1-codeql-jsmissing-rate-limiting-on-gateway-routes) |
| `.github/secret_scanning.yml` | [§2](#2-secret_scanningyml--narrow-allowlist) |
| The token-shaped strings in `apps/gateway/src/services/improvement-common.redaction.security.test.ts` | [§3](#3-synthetic-token-fixtures-in-the-redaction-tests) |
| A "looks-like-a-secret" string anywhere else in `apps/` or `packages/` | [§4](#4-other-secret-scanning-matches) |
| Dependabot version/security alerts | [§5](#5-dependabot-triage) |
| CodeQL rule `js/unhandled-error-in-stream-pipeline` | [§6](#6-codeql-jsunhandled-error-in-stream-pipeline) |
| Anything under **Security → Code quality** (Standard or AI findings) | [§7](#7-code-quality--standard-findings) / [§8](#8-code-quality--ai-findings) |
| CodeQL `js/weak-cryptographic-algorithm` in WeCom callback verification | [§9](#9-wecom-callback-signature-exception) |

Do not:

- Bulk-dismiss new `js/missing-rate-limiting` alerts without applying the per-route fix below. Dismissals do not prevent recurrence; the rule will refire on the next new route.
- Broaden `secret_scanning.yml` to cover entire test directories. The current narrow scope is intentional.
- "Rotate", redact, or "clean up" the synthetic Telegram-bot-token-shaped string in the redaction test. It is load-bearing; replacing it with a non-token-shaped placeholder breaks the test's purpose.
- Dismiss a secret-scanning alert with reason `used_in_tests` without first verifying every match in the flagged file is a deliberately-fake placeholder.

---

## 1. CodeQL `js/missing-rate-limiting` on gateway routes

### Why CodeQL keeps flagging these

The gateway registers `@fastify/rate-limit` with `global: false` and uses an `onRoute` hook in [`apps/gateway/src/app.ts`](../../apps/gateway/src/app.ts) (search for `addHook("onRoute")`) to auto-classify every route into a per-IP bucket:

| Bucket | Default `max` / minute | Triggers when… |
|---|---:|---|
| `sse` | 45 | URL contains `/events/stream` or `/dev/diagnostics/stream` (checked first, any method) |
| `auth` | 60 | URL starts with `/api/v1/auth` or `/api/v1/secrets` |
| `webhook_ingress` | 500 | POST to a signed inbound integration webhook route (`isSignedInboundWebhookRoute`) |
| `general` | 500 | Any other GET/HEAD/OPTIONS route |
| `mutation` | 180 | Everything else (POST/PUT/PATCH/DELETE) |

`classifyRateLimitBucket` in `app.ts` evaluates the rows in this order, so URL rules win over the HTTP method.

The hook also wraps any explicit per-route `max` with `Math.min(explicitMax, bucketDefault)`, so an explicit value equal to the bucket default is a behavioural no-op.

CodeQL cannot statically follow the dynamic `routeOptions.config.rateLimit` injection performed by the hook, so it flags every route handler that does not carry a literal `config.rateLimit` block at the call site — regardless of whether the global limiter actually covers it at runtime.

**Runtime behaviour is correct.** The fix is to make the static structure visible to the analyzer, not to change behaviour.

### The fix pattern (do this, not dismissal)

For each flagged route, convert the shorthand `fastify.METHOD(path, handler)` form to the options-object form and pass a literal `config.rateLimit.max` matching the bucket default for the method:

```ts
// before — flagged by CodeQL
fastify.post("/api/v1/tools/grants", async (request, reply) => { ... });

// after — same runtime behaviour, CodeQL sees the literal
fastify.post(
  "/api/v1/tools/grants",
  { config: { rateLimit: { max: RATE_LIMIT_MUTATION_MAX } } },
  async (request, reply) => { ... },
);
```

Module-level constants live at the top of each route file. Existing examples:

- [`apps/gateway/src/routes/tools.ts`](../../apps/gateway/src/routes/tools.ts) — `RATE_LIMIT_GENERAL_MAX = 500`, `RATE_LIMIT_MUTATION_MAX = 180`
- [`apps/gateway/src/routes/tasks.ts`](../../apps/gateway/src/routes/tasks.ts) — `KANBAN_MUTATION_RATE_LIMIT_MAX = 180`
- [`apps/gateway/src/routes/auth.ts`](../../apps/gateway/src/routes/auth.ts), [`admin.ts`](../../apps/gateway/src/routes/admin.ts), [`integrations-slack-oauth-routes.ts`](../../apps/gateway/src/routes/integrations-slack-oauth-routes.ts) — same pattern, file-local constants

Pick the constant whose value equals the default of the route's bucket, as classified by the table above, not by HTTP method alone: sse→45 for SSE stream routes, auth→60, webhook_ingress→500, general→500 for other GET routes, mutation→180 for other mutating routes. Do not invent lower values without an explicit security reason; the `Math.min` in `app.ts` will silently tighten the cap and may surprise callers.

### Special case: routes that use a shared options helper

`integration-webhooks-shared.ts` exports `createWebhookRouteOptions()` which already sets `config.rateLimit.max: 500`. CodeQL still flags routes that consume the helper because the rate-limit value is hidden behind a function call. The fix is to spread the helper's output and re-state `rateLimit` literally at the call site:

```ts
const opts = createWebhookRouteOptions("genericChannelRawBody");
fastify.post(path, {
  ...opts,
  config: { ...opts.config, rateLimit: { max: GENERIC_CHANNEL_INBOUND_RATE_LIMIT_MAX } },
}, handler);
```

See [`apps/gateway/src/routes/integration-webhooks.ts`](../../apps/gateway/src/routes/integration-webhooks.ts) for the canonical example.

### Per-route limiter lower than the bucket default

If a route legitimately needs a tighter cap than the bucket default (e.g., the existing `SLACK_OAUTH_RATE_LIMIT_MAX = 60` in `integrations-slack-oauth-routes.ts`), set the explicit value and add a one-line comment naming the reason. `Math.min` ensures the tighter value wins.

### When dismissal IS the right answer

If a future alert is genuinely a false positive that the per-route fix cannot suppress (e.g., a route registered through unusual indirection that CodeQL still cannot trace after the fix), dismiss as `false positive` with a comment that:

1. Cites this document.
2. Cites the line(s) where the rate limit is actually applied at runtime.
3. Cites the `app.ts` `onRoute` hook as the global coverage proof.

Do not dismiss as `won't fix` — that hides the alert from future audits without preserving the reasoning.

### Historical baseline

Alerts #102–#143 were dismissed as `false positive` before this document existed. Alerts #159–#169 were fixed via [PR #22](https://github.com/goatcitadel/GoatCitadel/pull/22) using the per-route pattern above. All future alerts of this rule on `apps/gateway/src/routes/**` should follow PR #22's approach unless a new structural exception applies.

---

## 2. `secret_scanning.yml` — narrow allowlist

[`.github/secret_scanning.yml`](../../.github/secret_scanning.yml) currently allowlists exactly **one file path** plus two dedicated fixture directory globs (`**/__fixtures__/**`, `**/__snapshots__/**`).

### Rules for changes to this file

1. **Never** add a glob that covers source code, e.g. `**/*.test.ts`, `**/test/**`, `**/*.spec.ts`. A real credential pasted into a future integration test (a common copy-paste mistake) must still alert.
2. To allowlist a new file, first prove every match in that file is a deliberately-fake placeholder. The file's tokens must be either:
   - Self-evidently fake (e.g., `0000`, `XXXX`, `EXAMPLE_TOKEN_…`), or
   - Shaped like a real token but constructed so it cannot collide with a credential a provider would actually issue (the redaction-test fixture is the canonical case).
3. Update the file's leading comment to explain *why* the new path is safe, with a date and reviewer initials.
4. After adding a path, run `git grep -nE '(sk-(proj|live)-|ghp_[A-Za-z0-9]{16,}|AKIA[A-Z0-9]{16}|xox[abp]-)'` on the newly-allowlisted scope to confirm no real-shaped tokens slipped in.

### What to do when a new secret alert fires

1. Read the alert's flagged line. Identify whether the match is a real secret or a fixture.
2. If real: rotate the credential immediately, force-remove from history, then close the alert as `revoked`.
3. If fixture in the already-allowlisted file: close the alert as `used_in_tests` (the allowlist only prevents *future* matches; existing alerts must be closed individually).
4. If fixture in a new file: prefer moving the fixture into `**/__fixtures__/**`, or replacing it with a self-evidently fake placeholder, **before** considering an allowlist addition.

---

## 3. Synthetic token fixtures in the redaction tests

[`apps/gateway/src/services/improvement-common.redaction.security.test.ts`](../../apps/gateway/src/services/improvement-common.redaction.security.test.ts) contains deliberately token-shaped strings (Telegram bot token, `sk-proj-…`, `ghp_…`, AWS access keys, email addresses) used to verify that the secret-redaction function in the improvement-ledger pipeline correctly scrubs each pattern before content leaves the gateway.

### Do not "fix" these strings

A future agent reading the file in isolation may see what looks like a hardcoded secret and try to remove or replace it with `<TOKEN>`-style placeholders. **This breaks the test's purpose.** The redactor's correctness can only be demonstrated against inputs that match the shape of the secrets it claims to redact. The fixture file is allowlisted in `secret_scanning.yml` precisely so this contradiction can coexist.

For each new fixture, record how it was generated and what establishes that it cannot be a provider-issued credential. A recognizable numeric prefix alone is insufficient. Keep fixtures in the allowlisted test file or update the allowlist if the file moves.

---

## 4. Other secret-scanning matches

For any secret-scanning alert *not* in a file covered by §3 or `secret_scanning.yml`:

1. Treat it as a real leak until proven otherwise.
2. Do not preemptively close the alert. Follow [SECURITY.md](../../SECURITY.md) reporting/rotation guidance.
3. If after investigation it is genuinely a test fixture, prefer relocating to `**/__fixtures__/**` as described in [step 4 of the secret alert workflow](#what-to-do-when-a-new-secret-alert-fires).

---

## 5. Dependabot Triage

Dependabot alerts are actionable dependency findings, but this repo still needs the same scope discipline as code-scanning fixes:

1. Read the affected package name, vulnerable range, patched range, and dependency path in GitHub before editing.
2. Prefer the smallest lockfile/package update that moves the affected package into the patched range without changing unrelated dependency families.
3. If the dependency is transitive, update the nearest direct dependency only when that is the documented path to the patched transitive version.
4. Run the package-specific test/typecheck lane for the owner that imports the dependency, plus any named repo verification lane when the package is runtime, installer, auth, policy, storage, or Code Mode critical.
5. Do not dismiss a Dependabot alert solely because the vulnerable package is used in dev tooling. Dismiss only with evidence that the vulnerable code path is unreachable in this repo and record that evidence in the dismissal comment.

---

## 6. CodeQL `js/unhandled-error-in-stream-pipeline`

This alert means CodeQL found a `stream.pipeline(...)` call whose returned promise or callback error path is not visibly handled.

Import `pipeline` from `node:stream/promises` for the promise-based patterns below. When a call uses
the callback API from `node:stream`, inspect the error in the completion callback and propagate it
through the owning operation's failure path.

Current repo pattern:

1. Prefer `await pipeline(...)` inside `try/catch` when already in an async handler.
2. For fire-and-forget response streaming, use `void pipeline(...).catch((error) => { ... })` and make the catch path avoid writing headers after the response is already destroyed or sent.
3. For child-process log streams, wrap the pipeline promises in `Promise.all([...]).catch(...)` and preserve the failure in the surrounding process result when the caller needs verification truth.
4. Do not silence the alert with an empty catch. Either log an operator-visible diagnostic, return a failed verification result, or safely terminate the response.
5. Validate with a focused test or by running the owning script/lane, then query the CodeQL alert state before dismissing.

Live query pattern:

```powershell
gh api --paginate "repos/goatcitadel/GoatCitadel/code-scanning/alerts?state=open&per_page=100" --jq '.[] | select(.rule.id=="js/unhandled-error-in-stream-pipeline")'
```

If the query is empty and local call sites explicitly handle pipeline failures, treat the rule as currently clear. If GitHub still shows an alert for already-handled code, dismiss as `false positive` only with a comment naming the exact local handler and the validation/query evidence.

---

## 7. Code Quality — Standard findings

**Code Quality is a different product from code scanning.** Findings under
`https://github.com/goatcitadel/GoatCitadel/security/quality` are *not* returned by the
`code-scanning/alerts` REST API. Standard findings are available through the versioned Code
Quality endpoint introduced in the 2026-03-10 GitHub API:

```powershell
gh api --paginate -H "X-GitHub-Api-Version: 2026-03-10" "repos/goatcitadel/GoatCitadel/code-quality/findings"
```

Use that response, plus the web UI when inspecting or dismissing an individual Standard finding.
AI findings still have no API surface and must be enumerated in an authenticated GitHub web UI:

- Standard findings (full CodeQL scan): `/security/quality`, then `/security/quality/rules/<url-encoded rule id>`
- AI findings (recently-changed files): `/security/quality/ai-findings`

Do not report "no quality findings" on the strength of an empty `code-scanning/alerts` query.

### Rules seen so far and the fix pattern for each

| Rule | Category | Fix pattern |
|---|---|---|
| `js/useless-assignment-to-local` | Maintainability | Delete the dead write. When the right-hand side is a call with durable side effects (e.g. `summaryRepo.recordCompactionNoProgress`), keep the call and drop only the assignment, with a comment naming why the result is discarded. |
| `js/comparison-between-incompatible-types` | Reliability | **First decide which of two cases you have.** (a) The check is *load-bearing* and the alert is a narrowing-order artifact — put the `=== null` / `!== undefined` test **before** the `typeof x === "object"` guard so the compared operand is still unnarrowed (`canonical-json.ts`). (b) The check is genuinely *unreachable* because an earlier `return`/`break` already excluded that value — delete it and comment the invariant (`mcp-requester-resolution.ts`, `remote-worker-native-tls-listener.ts`). Reordering a case-(b) site only moves the alert; the rule refires with a different message ("cannot be of type null" rather than "is of type object … compared to null"). Read the whole function before choosing. |
| `js/superfluous-trailing-arguments` | Reliability | Do **not** delete the argument at the call site. `FastifyPluginAsync` declares two *required* parameters, so `routes(fastify as never)` fails typecheck with TS2554. Fix the plugin instead: declare the ignored second parameter as `_opts` (allowed by the `argsIgnorePattern: "^_"` rule in `eslint.config.js`). |
| `js/missing-await` | Reliability | Inspect the use before awaiting. For an in-flight promise identity guard, awaiting either operand would compare a resolved value with the stored promise and break cleanup. Store the promise in an entry object, await its `promise`, and compare entry identity in `finally` (`chat-delegation-service.ts`). |
| `js/trivial-conditional` | Reliability | Check whether the flagged guard re-reads a closure flag after an `await`. CodeQL does not model another continuation (for example a `finally` block) flipping the flag while this one is suspended, so a load-bearing re-check looks constant. Do **not** delete it. Move the check into a small local closure such as `assertActive()` and call that at each re-check (`remote-worker-tool-model-budget-runtime.ts`, findings #2119 and #2120, covered by the `tool_returned_during_authority` and `tool_returned_during_budget` scenarios in `llm-service.usage-accounting.test.ts`). |

Applied examples live in [`apps/gateway/src/services/chat-message-history-service.ts`](../../apps/gateway/src/services/chat-message-history-service.ts),
[`packages/contracts/src/canonical-json.ts`](../../packages/contracts/src/canonical-json.ts),
[`apps/gateway/src/routes/runtime-authority.ts`](../../apps/gateway/src/routes/runtime-authority.ts), and
[`apps/gateway/src/services/chat-delegation-service.ts`](../../apps/gateway/src/services/chat-delegation-service.ts).

Each fixed site carries an inline comment naming the rule, so a later "cleanup" pass does not
silently revert the analyzer-visible form back into the flagged one. Preserve those comments.

### 2026-08-01 Standard queue snapshot

The current endpoint returned three open findings before the August pre-QA closure branch:

- `#1688` and `#1689`, both `js/useless-assignment-to-local`, are confirmed and repaired on
  `codex/pre-qa-closure-2026-08-01`. The recovery evaluator call remains load-bearing; only its
  unused intermediate assignment was removed. The overwritten `latestStatus` initializer was
  removed without changing terminal status handling.
- `#1687`, `cs/linq/missed-where`, is rejected as non-actionable. The input is a tiny bounded
  command-line activation set, and the explicit loop couples validation, `out`-parameter route
  extraction, and immediate first-valid-route return. Converting it to LINQ would add allocation
  or indirection and obscure the queue's security-sensitive early-return semantics without a
  correctness, performance, or readability improvement. The existing activation tests remain
  the behavioral evidence.

Re-read the endpoint after every push. A source repair is not considered cleared until the
finding disappears or an evidence-backed non-actionable finding is dismissed/recorded.

### 2026-11-17 Windows interop findings

The 31 `cs/call-to-unmanaged-code` and 23 `cs/unmanaged-code` findings on `10d13982e` identify intentional Win32 boundaries.

| Owner | Required native behavior |
|---|---|
| `scripts/packaging/lib/NativeCompilerJob.cs` | Starts the compiler with its handles and private Job Object assigned atomically. The same APIs verify the retained caller handle, pin the compiler path against replacement, and retire the complete process tree. Managed `Process.Start` does not carry the Job and handle-list attributes at creation. |
| `apps/mission-control-windows/MainWindow.xaml.cs` | Calls `SetForegroundWindow` after WinUI activation to bring the existing window forward for a desktop activation. WinUI activation alone can leave it behind another foreground window. |
| `apps/mission-control-windows/Services/NotificationService.cs` | Sets the AppUserModelID required for unpackaged notifications only after checking the registered activator points to this executable. |

Retain these calls. The findings report the native boundary itself and identify no faulty call or signature. Review any newly reported location before using this disposition.

The 2026-11-30 review confirmed that findings #3465 and #3466 flag the same
`SetForegroundWindow` call and declaration in `MainWindow.xaml.cs`. The direct
Win32 call remains necessary for foreground activation, so both were dismissed.

---

### 2026-12-05 native desktop errand findings

On `2d9409689`, Code Quality reported 54 calls to unmanaged code and 38 unmanaged declarations (#3664–#3717 and #3719–#3756). These findings identify intentional Windows boundaries. The calls and declarations cover peer process identity in the pipe host, foreground and window ownership checks, monitor geometry and token inspection, low-level operator takeover and input, overlay capture exclusion, and exact-window graphics capture. Each flagged location is a call or declaration for one of these functions. The rules reported no faulty call or signature. Retain the Win32 bindings and their validation.

Also retain #3661 and #3662 in `DesktopErrandWindowCapture.cs`. The frame callback forwards exceptions into the capture task, where the caller can handle failure and retire the session. Bitmap scrubbing is best effort during teardown, and the `finally` still disposes the bitmap if scrubbing itself fails. Narrowing either catch would let an unexpected Windows or interop failure escape its intended boundary.

On `474aaa371`, the open Standard queue had 71 Win32 calls, 41 unmanaged declarations, the two capture catches above, and two empty catches (#3923 and #3924). The native findings remain intentional, including process and window identity checks, input hooks and dispatch, and the named pipe peer boundary. The two empty catches were actionable. The consent bridge now handles cancellation and peer loss explicitly, and the local hand-back path records a bounded diagnostic when it cannot restore control.

On `a7a6818e0`, findings #4539–#4554 flagged nine Win32 calls and seven unmanaged declarations in
[`LauncherProbeJob.cs`](../../apps/mission-control-windows/Services/LauncherProbeJob.cs). Keep these bindings.
They attach status probes to a kill-on-close job and restrict inherited pipes at process creation, before
the child resumes. The implementation checks Win32 results and owns cleanup through safe handles and
`finally` blocks. Finding #4538 identified an empty cancellation catch in the test fixture. The fixture
now checks the canceled task and verifies that the launcher recorded no cleanup error.

On `c044bfacd`, #4622–#4627 identify `SetForegroundWindow` in `MainWindow.xaml.cs` and the `RegisterHotKey` / `UnregisterHotKey` pair in `TalkShortcutKey.cs`. WinUI needs the foreground call after activation, and the Talk shortcut needs the Windows-wide registration and matching cleanup. These notices report the interop sites themselves.

On `5d0162356`, #4695 and #4696 report the existing `SetForegroundWindow` boundary after reindexing.
#4674 and #4676 report the `SetCurrentProcessExplicitAppUserModelID` call and declaration in
`NotificationService.cs`, which assigns the Windows notification identity for an unpackaged install.
Retain both bindings. The findings identify the native calls and declarations.

## 8. Code Quality — AI findings

On `705b170d7`, the AI queue suggested wiring Approve and Deny events into the Browser Errands overlay. The overlay displays the target and directs the operator to Chat. Its event parser deliberately accepts only Stop, Take over, and Hand back, and the overlay tests reject approval events. Browser page input must never resolve an operator approval.

On `10b235971`, the AI queue flagged the overlay renderer's two-second automation flag expiry. The controller rejects all overlay events while a browser automation dispatch is active and briefly after it ends. The renderer expiry lets controls recover if a clear is lost. The headed overlay test sends Escape after the renderer expiry during an active dispatch and verifies that the controller drops it.

On `5463c31ba`, the AI queue noted that a page-owned modal can cover the in-page Errands overlay. Chromium's top layer takes precedence over that DOM surface. GoatCitadel Chat retains its own Stop and approval controls. The headed browser test verifies that Escape also reaches the errand Stop event while a page dialog owns focus. Pointer controls that remain visible over page modals would require browser-owned UI.

On `89ef4df99`, the AI queue flagged iframe focus during an approval. A headed Chromium reproduction confirmed that Escape in the focused iframe did not reach the top-document overlay. GoatCitadel Chat retains Stop and the approval decision. A frame-aware guard needs to account for both same-process and out-of-process frames before it can claim browser-wide keyboard coverage.

These are Copilot suggestions over recently-changed files, not CodeQL results. They arrive as a
pre-built diff with an "Open pull request" button.

**Verify the stated premise against the source before applying any of them.** Every AI finding
triaged on 2026-07-25 except one was a false positive, and in two cases applying the offered diff
would have broken a passing test:

| Reported | Why it was wrong |
|---|---|
| `ThreadedTimeline.loop25.test.tsx` — "`createElement(C, { props })` should spread the props" | `ThreadedTimeline` genuinely destructures a prop *named* `props`. The offered diff breaks the component contract. |
| `capability-system-service.test.ts` — "the second run reuses the first run's approval" | The harness `approvals` Map is keyed by `approvalId`, so the second `createApproval` overwrites the entry; the second execute resolves the second run. The offered diff also reads `.value.id`, a field that does not exist (the field is `approvalId`, and an async mock's `mock.results[].value` is a Promise). |
| `llm-service.test.ts` — "`/v1` should not be appended to a path-carrying base URL" | `shouldAppendV1` appends `/v1` to every path that is not already version-suffixed; bare roots are one case, not the only one. The expectation matches intended behaviour. |
| `run-ts7-workspace.mjs` — "`mode` never alters the command" | Correct observation, intended design. The comment above `runTypeScriptCommand` explains that composite project references reject `--noEmit`. The offered diff also removed `--force` from build mode, which is a behaviour change. |
| `verify-storage-migration-parity.test.mjs` — derive migration count and head assertions from the generated manifest | Rejected on 2026-07-29. The reviewed SQLite/Postgres count, first-version, and last-version literals are an independent tripwire. Deriving them from the manifest would let an accidental registry-plus-manifest edit self-certify and weaken append-only drift detection. The literals remain, with an intention-revealing comment. |

The one accepted suggestion was a genuine naming/semantics issue: `dedupeProjects` was being reused
to deduplicate group *names* while applying path separator normalization. It was split into a
generic `dedupeValues` plus a path-normalizing `dedupeProjects`.

### 2026-08-03 AI queue snapshot

The authenticated AI view reported three findings in three files from the most recent default-branch
pushes. Each was checked against the current implementation instead of applying the generated diff:

| Reported | Disposition and evidence |
|---|---|
| `apps/gateway/src/routes/llm.loop23.test.ts` — await `register()` so setup errors are not swallowed | Rejected as a false positive. Fastify `register()` is synchronous and chainable; the awaited `inject()` calls boot the application and surface plugin-registration failures. Converting this one helper to async would add ceremony without changing that error boundary, while adjacent route harnesses intentionally use the same `void register(...)` form. An inline comment now records the ownership and the focused route suite is the behavioral evidence. |
| `apps/mission-control-next/src/app/legacy-route-adapter.test.ts` — unexplained route-count literals | Accepted. The independent `42` shipped and `6` experimental inventory tripwires remain literal, with comments explaining that they are reviewed route-classification baselines rather than values to derive from the manifest under test. |
| `packages/gateway-core/src/model-usage-accounting.test.ts` — missing cancel-first terminal idempotency case | Accepted. A deterministic reverse-order regression now proves that cancellation remains the canonical terminal record when later failure or success settlement is attempted, including that late usage cannot mutate the persisted terminal projection. |

GitHub [documents that this AI analysis refreshes after pushes to the default branch](https://docs.github.com/en/code-security/how-tos/maintain-quality-code/fix-findings-in-recent-merges). The AI view has no
manual rescan action and no API, so a ready-to-merge branch cannot obtain an exact-head AI rescan without
violating the no-merge boundary. Before merge, re-read and triage the live default-branch queue and require
the PR's rule-based Code Quality check; after merge, review the next default-branch AI wave. Do not report
that post-merge wave as completed from a pre-merge PR.

Confirm a suggestion by reading the implementation it describes — and, for test findings, by
running the test — before opening the offered pull request.

### 2026-10-11 AI queue snapshot

The authenticated AI view reported seven findings in five files after the 2026-10-11 default-branch pushes. Each premise was checked against the source before acting:

| Reported | Disposition and evidence |
|---|---|
| `apps/gateway/src/services/curator-service.ts` — the durable curator tick always records `triggerMode: "scheduled"` | Accepted. The tick payload contract allows `"manual"`, so the executor now forwards `payload.triggerMode`. Latent today because nothing enqueues `curator.tick` runs; a focused test covers the manual case. |
| `apps/mission-control-next/src/cockpit/areas/work/WorkRunDetail.tsx` — a recorded cost of `0` renders as "Unknown" | Accepted. `buildProviderUsage` leaves `totals.costUsd` undefined when no turn reports cost, so `0` is a real recorded value. Non-negative finite totals now render as `$0.00+`; a regression test covers it. |
| `scripts/verification/lib/scenarios/external-sources-lane.mjs` — the browser-flow check only enforces a minimum pass count | Accepted. A `5 planned / 4 executed / 4 passed` summary passed. The check now also requires planned, executed, and passed to equal `requiredPassed` when the browser summary reports them. |
| `docs/security/findings-triage.md` — the rate-limit constant instruction omits the `sse` bucket | Accepted and widened: the bucket table also lacked `webhook_ingress` and the URL-first classification order. |
| `apps/mission-control-next/src/cockpit/areas/chat/ChatArea.tsx` (three findings) — callback-identity cleanups emit a spurious `false` / `undefined` | Rejected as false positives. Both callbacks are React state setters (`setWorkbenchRequested` in `MissionThreadedControllerHost`, `setVisibleSessionId` in `CockpitApp`), whose identity is stable for the component lifetime, so the cleanup-then-reapply sequence never runs. The third finding is the union of the first two. Revisit only if a non-stable callback is ever passed. |

### 2026-10-12 AI queue snapshot

The authenticated AI view reported six findings in four files after the late 2026-10-11 default-branch pushes. Each premise was checked against the source before acting:

| Reported | Disposition and evidence |
|---|---|
| `scripts/verification/agentic-proof.mjs` — `arg.split("=", 2)` truncates inline values containing `=` | Accepted. `--output=proofs/run=latest.json` parsed as `proofs/run`. The shared `parseCliArgs` in `scripts/verification/lib/shared.mjs` had the same defect; it now splits at the first `=` only (unit-tested), and `agentic-proof.mjs` delegates to it. |
| `apps/gateway/src/services/chat-turn-agent-runner/presentation-research-evidence.ts` — competitor aliases built from single words and truncated acronyms are over-broad | Accepted. `textMatchesAliases` matches by substring, so word aliases such as `piece` and `unlimited` and the three-letter truncation let generic text satisfy cross-competitor coverage. Those derived aliases were removed; a regression test proves a generic snippet no longer covers One Piece or Star Wars: Unlimited. |
| `apps/gateway/src/services/curator-service.ts` — `maybeRunIdleCurator` can still reject from its catch block | Accepted. The method documents that it never throws, but awaited `publishRealtime` (typed `Promise<unknown>`) inside the catch. The failure publication is now best-effort; a test covers a rejecting publisher. |
| `apps/gateway/src/services/chat-turn-agent-runner/presentation-research-evidence.ts` — independent source roles are model-declared | Concern acknowledged; offered diff rejected. Roles are declared by the model, though every source must already be present in canonical tool evidence and registered competitor domains cannot count as independent. The generated fix rejects every independent, retailer, marketplace, financial, and event source, which would block all research decks. A real fix needs a server-side domain classification design. |
| `apps/gateway/src/services/curator-service.ts` — the weekly dedup read/run/write can race between scheduler workers | Rejected. The only caller (the system cron handler) passes `force: true`, which skips that cursor, and scheduled cron runs are deduplicated per occurrence by `(jobId, admissionKey "scheduled:<occurrence>")` in `cron-run-repo.ts`. |
| `apps/gateway/src/services/gateway/cron-automation-service.ts` — `hour12: false` emits `24` at midnight | Rejected as not reproducible on the supported runtime. Node 24 resolves `hourCycle` to `h23` and formats midnight as `00` in UTC, America/Los_Angeles, and Europe/London. `hourCycle: "h23"` would be optional hardening for older engines. |

### 2026-10-12 AI queue snapshot (afternoon)

After the 2026-10-12 morning pushes the AI view reported four findings in four files; three were read and checked against the source (the browser view froze before the fourth, `packages/skills/src/skill-module-routes.ts`, could be opened):

| Reported | Disposition and evidence |
|---|---|
| `apps/gateway/src/services/workspace-design-brand.ts` — the brand is read from the live DESIGN.md without checking the frozen context-document hash | Accepted with a different fix. The frozen profile already records the design document's `sha256` and `bytes` in `contextDocuments`; `resolveWorkspaceDesignBrand` now hashes the live content the same way the governed render does and omits the brand on any mismatch. The offered diff read a nonexistent `contextDocumentReceipts` field. A regression test covers a DESIGN.md edited after the profile froze. Cosmetic only: the brand never widens authority. |
| `apps/mission-control-next/src/cockpit/areas/settings/WorkspaceDesignContextSettings.tsx` — list `kind: "document"` artifacts instead of `"markdown"` | Rejected. `ChatGeneratedArtifactKind` is `markdown \| html \| mermaid \| code \| text`; `"document"` is not a valid kind, so the offered change would fail typecheck. DESIGN.md content is markdown. |
| `apps/gateway/src/services/gateway/cron-automation-service.ts` — `hour12: false` emits `24` at midnight | Repeat of the earlier 2026-10-12 finding; still rejected as not reproducible on Node 24. |

### 2026-11-01 AI queue snapshot

After the 2026-11-01 default-branch pushes (head `c9c2b87a8`) the AI view reported five findings in five files:

| Reported | Disposition and evidence |
|---|---|
| `apps/gateway/src/services/chat-subagent-fanout-service.ts` — `canonicalWriteFence` is accepted but not forwarded to `durableFanout.execute` | Offered diff rejected. `ChatDurableFanoutExecutionInput` has no `canonicalWriteFence` field, so the diff fails typecheck. Durable fan-out guards its own writes: it binds the invocation to the durable parent run and server-authored tool run, and re-checks live authority before reserving and before each child dispatch (`assertFanoutLiveAuthority`, `preDispatchGuard`). Wrapping the whole delegation in the turn fence would hold it across child runs. Revisit only as a designed change to fan-out authority. |
| `apps/mission-control-next/src/cockpit/areas/chat/ChatComposerPlusMenu.tsx` — the Sources row lacks `disabled` | Rejected. The row only opens the Sources panel. The panel's `ExternalSourceStrip` is already disabled for read-only history and session-control banners, and the Sources chips beside the composer are not disabled either, so sources stay viewable. |
| `docs/superpowers/specs/2026-11-01-claude-code-plugin-import-spike.md` — "gets a fixed line" contradicts "never makes up a description" | Accepted: reworded to a fixed placeholder line that says no description was provided. |
| `packages/mission-control-shared/src/components/chat/chat-display-helpers.ts` — `summarizeDelegationSteps` ignores `cancelled` | Accepted. Cancelled steps are counted and settled; the counts line adds "Cancelled N" only when there are any, so existing renders do not change. Skipped steps stay unsettled as before. |
| `packages/policy-engine/src/errand-browser/computer-actions.ts` — chord strings such as `Ctrl+Enter` reach `keyboard.down()` | Accepted. Chord strings are split into keys before validation, the 8-key limit applies to the split keys, and a trailing `+` stays the plus key. |

### 2026-11-19 Windows argument forwarding follow-up

The AI suggestion about substring assertions in `tool-executor-loop30-branch.test.ts` was reviewed
on `ec4b1a8e3`. The Windows-only test in `tool-executor.test.ts` already launches the installed
`pnpm` wrapper through `cmd.exe` and asserts the exact arguments received by a Node fixture. It
covers empty arguments, spaces, embedded quotes, trailing backslashes, percent signs, and shell
metacharacters. The test passed on Windows, so a second batch fixture would duplicate that coverage.

### 2026-11-20 HTTP response size finding

GitHub flagged the response reads in `http.get` and `http.post` as unbounded.
Both receive their response from `fetchAllowlistedOnce`, which wraps
`Response.text()` with the shared reader in `packages/policy-engine/src/sandbox/network-guard.ts`.
That reader defaults to 2 MiB and cancels the stream when the limit is exceeded.
A second limit in the executor would duplicate that guard.

### 2026-11-20 executor follow-up

| Reported | Disposition and evidence |
|---|---|
| Shell output can retain a credential fragment across the capture limit | The stream collector drops the incomplete lines on both sides of a capture gap in `shell-output-capture.ts`. For intact captures, credential scrubbing runs before the smaller display cut. The collector test covers a long line crossing the gap. |
| An unconstrained matched read grant can still be limited by other applicable read grants | The physical executor retains applicable path constraints before evaluating the read posture. The suggested early fallback to `full_disk` would expand the reads permitted by the physical executor. Keep the current boundary until the policy owner explicitly decides the precedence of overlapping grants. |
| The QQBot multipart test claims sequential message numbers but exercises only one chunk | The test now submits both chunks and checks the original inbound message ID and fresh sequence numbers. The executor and channel setup guide specify a separately randomized sequence for every send. |

### 2026-11-27 skill scanner test follow-up

The finding on `deadb76e0` proposed testing asset-byte opt-in on the synchronous reader. Only
`operatorSkillScanVerdict` requests asset bytes to verify its whole-tree cache key, and it uses the
asynchronous reader. The synchronous reader always skips assets. The reader tests cover both defaults
and the async opt-in, and the operator cache test covers a tree that contains an asset.

### 2026-11-28 AI findings follow-up

The finding on `48c9bf3b3` recommended normalizing Node's `darwin` platform to `macos`.
The [packaging target](../../scripts/packaging/lib/packaging-targets.mjs) already defines `darwin`
as the platform for `macos-arm64`. Both the native Node copy and SQLite schema staging compare
against that platform field. The [Darwin local-copy regression](../../scripts/packaging/build-bundle-node-runtime.test.mjs)
passes and asserts that the matching runtime makes zero archive requests.

The TypeScript JSX finding on `365b1d1ac` and `f4d350f4d` describes the existing admission and execution
contract. The [approved-request tests](../../apps/gateway/src/services/capability-system-service.approved-request.test.ts)
verify that TSX can reach approval review and that an approved TypeScript run which cannot emit
that source records a failed run before dispatch. Retain that behavior for existing requests.

The global-alias finding on `f4d350f4d` concerns the admission check. The
[guest runtime](../../apps/gateway/src/services/code-mode-child-source.ts) assigns unavailable
values to the reserved ambient globals and binds guest `globalThis` to that same object.
The [child process regression](../../apps/gateway/src/services/code-mode-child-source.test.ts)
verifies that aliases and computed keys still read `undefined`. Keep the source check focused on
syntax it can inspect directly. Code Mode runs trusted code and the guest VM is a hardening layer.

### 2026-12-08 delegated grant expiry finding

`GatewayService.inheritDelegatedSessionToolGrants` supplies both parent and child grants
from `ToolGrantRepository.listActive`. The repository compares expiry against the
database clock before the copy helper sees either list. An expired parent grant
cannot be inherited, and an expired child deny cannot suppress an inherited allow.
The repository also checks a copied TTL again when it is written.

### 2026-12-30 governance validator path finding

The Windows repository path suggestion refers to an older snapshot of the validator. On
`92e8175e9`, each separator already reaches the regular-expression source as two backslashes.
Running the current pattern matched the literal Windows path with mixed case and rejected its
forward-slash counterpart. The existing pattern needs no change.

### There is no way to dismiss an AI finding

Unlike Standard findings, which carry a per-row **Dismiss** button, the AI findings surface offers
exactly two actions on a selected finding: **Open pull request** and **Assign to Copilot**. There is
no dismiss, ignore, or close affordance, and no API to reach one. A finding you have judged to be a
false positive can only be left alone; it stays listed until the underlying file changes again and
the suggestion is recomputed.

Therefore **this document is the dismissal record.** When you reject an AI finding, add it to the
table above with the evidence, because the UI will keep showing it and the next reader has no other
way to learn it was already triaged. Do not open the offered pull request just to make the entry
disappear.

The AI findings page does not need to be empty for a quality closeout. Remaining entries are
acceptable only when every one is an evidence-backed false positive recorded here, every confirmed
finding has been fixed, and the post-fix rescan has been reviewed.

---

## 9. WeCom callback signature exception

**Decision for 1.0, reviewed 2026-12-18.** Accept the compatibility risk in [CodeQL alert 610](https://github.com/goatcitadel/GoatCitadel/security/code-scanning/610) only for [`computeWecomSignature`](../../apps/gateway/src/services/wecom-webhook.ts). WeCom's [reference implementation](https://github.com/sbzhu/weworkapi_python/blob/master/callback/WXBizMsgCrypt.py#L35-L50) uses SHA-1 for URL verification and incoming encrypted messages. Changing the digest locally would reject valid callbacks. [SHA-1 has known collision weaknesses](https://www.nist.gov/news-events/news/2022/12/nist-transitioning-away-sha-1-all-applications). This exception permits no other use and leaves CodeQL reporting enabled.

Keep [inbound callbacks](../COMMUNICATION_CHANNEL_SETUP_GUIDE.md#wecom) off unless needed. When enabled, use HTTPS and keep the [route checks](../../apps/gateway/src/routes/integration-webhooks-wecom-routes.ts) in place. Verify the signature with a timing-safe comparison before decryption, check the receiving CorpID, require an explicit sender allowlist for dispatch and deduplicate deliveries by connection and message ID. These controls limit exposure but do not repair SHA-1.

Reassess this exception when the callback protocol or these controls change. Retire it when WeCom supports a stronger compatible signature or the adapter is removed. Check the [signature and decryption tests](../../apps/gateway/src/services/wecom-webhook.test.ts) and [callback route tests](../../apps/gateway/src/routes/integrations.wecom-webhook.test.ts) on any change.

---

## References

- Implementation: [PR #22 — fix(security): explicit rate-limit configs on gateway routes + test-fixture secret-scan exclusion](https://github.com/goatcitadel/GoatCitadel/pull/22)
- Gateway rate-limit wiring: [`apps/gateway/src/app.ts`](../../apps/gateway/src/app.ts) (search `addHook("onRoute")` and `resolveRateLimitConfig`)
- Helper for webhook route options: [`apps/gateway/src/routes/integration-webhooks-shared.ts`](../../apps/gateway/src/routes/integration-webhooks-shared.ts)
- Top-level policy: [`SECURITY.md`](../../SECURITY.md)
- Agent conventions: [`AGENTS.md`](../../AGENTS.md)
