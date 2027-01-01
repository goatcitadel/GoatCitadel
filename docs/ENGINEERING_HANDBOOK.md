# GoatCitadel Engineering Handbook

This document is the deep technical documentation for GoatCitadel. It is intended for:

- Engineers onboarding to the codebase.
- External reviewers performing architecture and code quality audits.
- Contributors implementing new features without breaking deterministic safety behavior.

This handbook is a reference architecture guide for the current repo shape. It is not the final authority for runtime ownership or feature completeness.

When runtime ownership, lifecycle status, or operator truth matter, prefer these sources in order:

1. current implementation under `apps/` and `packages/`
2. `docs/CANONICAL_RUNTIME_STATE_MODEL.md`
3. `docs/1_0_CONTRACT.md` for public `1.0` scope, support truth, and release gates
4. this handbook for broader subsystem orientation

Implementation process guidance lives in `docs/GOATCITADEL_AGENTIC_CODING_WORKFLOW.md`.

## Current Runtime Truth

- Durable execution is the canonical owner for the shipped resumable mission-session Chat flow set: LLM HTTP/SSE send entrypoints, approval wait/resume, linked proactive wakes, durable-linked chat stream resumption, worker restart recovery, retry scheduling, and dead-letter recovery mechanics. Planning, research, delegation, and code-capability turns run inside Chat.
- External writeback sessions remain visible. Integration operator write actions record audit-only durable `external_writeback` evidence envelopes. Local bridge writes, Activepieces triggers, Trello card creation, Notion page create and block append, GitHub issue create and comment, and Gmail send actions claim idempotency before crossing the external boundary and mark the external-call boundary immediately before provider/local-bridge fetches. Mission Control may enqueue a replay-audit durable run from the external side-effect ledger; describe it as an eligibility/evidence check with Run Detail linkage, not as a guaranteed retry. The replay-safe worker and durable `external_side_effect.replay` workflow can retry only failed-before-boundary or stale claimed-not-sent runs when an allowlisted owning integration reconstructs the original safe payload; unknown external outcomes are never resent and require manual reconciliation unless a provider probe proves the effect landed (Gmail Message-ID search, Trello idempotency marker, or a local bridge that enforces the `Idempotency-Key` header). The allowlist is Activepieces `trigger_webhook` plus Gmail send, Trello card create and the Apple Notes, Apple Reminders, Things 3 and Bear local-bridge `write` actions. The Gmail, Trello and local-bridge replay builders require the run's sealed record. Notion and GitHub writes claim idempotency but are not on the allowlist, so the worker neither resends nor reconciles them and an unknown outcome stays in manual review; their marker probes exist for a future reconcile-only path. With a usable secret-store key, the Gateway retains an AES-256-GCM sealed request on the run row until completion. Uncompleted runs retain it without an automatic purge. A missing secret store or an adapter that cannot safely store a new key leaves these runs without sealed replay. Local-bridge contract: every external-side-effect bridge write POSTs to `/v1/integrations/actions` (or `/api/v1/integrations/actions` when `actionRoute` is `api_v1`) with an `Idempotency-Key` header carrying a scoped digest of the run's route path, actor scope and idempotency key (never the raw key), so a key reused across connections or actors cannot collide at the bridge. Operators set the connection config `idempotencyKeyEnforced` to `"true"` only when their bridge returns the original result for a repeated key instead of applying the write again. The reconciliation implementation can re-POST with the same header value when it can open the sealed record. The attestation also lets a live retry take over and redispatch a stale claim that may already have crossed the boundary (`providerIdempotencyKeyEnforced`). Gmail reconciliation depends on Gmail keeping the client-supplied Message-ID, which is proven only against a fake provider; if Gmail rewrites it or the token lacks read scope, the run stays in manual review and nothing is resent. The Trello marker is visible in the card description, a card moved to another list is not found by the probe, and a list whose card listing exceeds the 256 KiB probe bound fails the probe; all three leave the run in manual review. Without that attestation, a post-boundary bridge outcome stays in manual review. Without an owning replay job, the durable workflow records skipped/manual-reconciliation evidence and sends nothing. Activepieces webhook responses may preserve workflow-run id/status/url evidence, and explicit operator-triggered `check_run_status` reads may fetch sanitized run status from the configured Activepieces API. The bridge remains explicit operator-run execution rather than autonomous workflow polling or lifecycle management. Workflow recipe Activepieces template export is read-only operator-import planning evidence; it must not be described as flow creation, webhook execution, or background Activepieces status monitoring.
- The dormant external connector catalog imports the pinned MindStudio Connector Registry snapshot as review data only. Gateway exposes source/service/action metadata, configuration summaries, handler hashes, review state, and capability-proposal staging; it does not execute imported handlers, install upstream SDKs, create integration connections, run OAuth, or cross external side-effect boundaries for those entries. Promote one action at a time through normal capability governance before making it callable.
- Legacy traces without durable linkage may still use compatibility reads or resume fallbacks for historical records, but mission-session LLM sends and retries no longer rely on a non-durable ownership path.
- `MemoryLifecycleService` is the operator-facing memory lifecycle owner for context composition, learned-memory policy, and memory item list/edit/forget/history. `MemoryContextService`, `ChatLearnedMemoryService`, and `MemoryMaintenanceService` remain collaborators behind that boundary instead of separate policy owners. Manual lifecycle admin still obeys `memoryLifecycleAdminV1Enabled`; scheduled expired-memory auto-forget is controlled separately by `memoryLifecycleAutoForgetEnabled` so operators can disable cron deletion without disabling admin inspection.
- Memory retrieval provenance must stay truth-preserving: lexical/recency scoring is the default, semantic-hint scoring may only use operator-visible memory item metadata such as `retrievalHints`, `semanticTerms`, `tags`, `aliases`, or `keywords`, and semantic-vector scoring must be recorded as `semantic_vector` and bounded to active lifecycle memory item candidates unless a separate retrieval path proves broader embedding search.
- `packages/mesh-core` readiness is evidence-bearing only when `verify:mesh:readiness` is green for join-token lifecycle, mTLS/tailnet posture, lease lifecycle, owner failover, replication offsets, Settings visibility, and Gateway diagnostics.
- The former NPU sidecar path is retired from the shipped `1.0` source and installer. Do not add ONNX/NPU acceleration back to default runtime or release packaging without real hardware proof and updated product truth.
- Visible `beta` and `native` non-channel integrations derive their advertised capabilities from the operator-action runtime registry; Mission Control should not surface diagnostics-only shells for those entries.
- MCP server-mode ships a limited `goatcitadel mcp-server` stdio proxy for read-only, closed-world callable descriptors. It re-enters the authenticated Gateway manifest and call-preview routes for `initialize`, `tools/list`, and `tools/call`; do not describe it as a standalone Gateway-free MCP server. Remote HTTP/SSE MCP invocation is a separate governed Gateway bridge, including OAuth2 only when OAuth metadata and ready token refs are present.
- Filesystem-backed backup restore is offline-only for `1.0`; operators must stop any gateway serving the same runtime root before invoking the CLI restore, and the live admin restore route must fail closed with `offline_restore_required` while the gateway is serving.
- Backup verify now carries two truths for `1.0`: archive integrity (`verified`) and minimum-set contract coverage (`contractVerified`).
- Surface-regression and visual-regression derive from the same canonical Mission Control Next release-surface manifest, covering the current `Work / Projects / Library / Ops / Settings` operator navigation, where Work is Chat, while legacy `Work / Observe / Tune` remains release taxonomy only.
- Postgres backups participate in shipped create/verify coverage, but restore remains an operator-driven `pg_restore` workflow rather than the SQLite file-copy restore path.
- Postgres transactions nest with `SAVEPOINT`s on both the sync client (`postgres/sync.ts`) and the SQLite async transaction client: an inner failure rolls back only its savepoint and the outer transaction continues. Pinned sessions (`withPinnedSession`, used by the migrator to hold its advisory lock) are deliberately refused while a transaction is open or another pinned session is active: a transaction already pins its connection, so session-affine work belongs inside it, and the migrator separately refuses to run inside a caller's transaction. On Postgres, transcripts persist in `transcript_events` (idempotent on `(session_id, event_id)`, with legacy JSONL imported by database cutover), and the transcript outbox replays a crashed delivery through `findEventOffset` without appending twice. On fresh and upgraded lineages, the real-Postgres lane (`pnpm --filter @goatcitadel/storage test:postgres`) covers savepoint nesting, the pinned-session refusal, and the persistence primitives the drain relies on (idempotent append, `findEventOffset`, the outbox attempt marker and delivery). The drain loop itself (`flushTranscriptOutboxSession` in `@goatcitadel/gateway-core`) is covered by `event-ingest.test.ts` against SQLite-backed storage.
- Run the real PostgreSQL storage lane against a disposable server. Its role needs `CREATEDB` for the namespace regressions, which compare public and scoped schemas in test-owned databases.
- `GatewayService` has been substantially decomposed, but `apps/gateway/src/services/gateway-service.ts` remains the facade many routes call through. Treat facade extraction as active architecture work, not finished clean-architecture proof.
- Multi-user RBAC is not shipped for `1.0`: gateway auth remains a deployment-level control, while permission profiles, Local Operator Override, tool grants, route access classes, and policy evidence govern operator actions inside an authenticated runtime.
- Provider secrets prefer OS secure-store persistence when available, and may fall back to local environment/config storage when secure-store persistence is unavailable or disabled.

## 0. OpenClaw-Informed Hardening Deltas (Current Cycle)

This cycle applied targeted patterns inspired by OpenClaw changelog themes, adapted to GoatCitadel architecture:

- Config and startup diagnostics with warn-first remote bind guidance.
- Request hardening for suspicious encoded paths and webhook-style payload bounds.
- Prompt Lab runtime continuity improvements for event storms (background refresh over full reload).
- Explicit Prompt Lab separation of run failures vs score failures.
- Prompt-pack report summary counters now expose run failure count, score failure count, needs-score count, and pass threshold.
- Prompt-pack benchmark matrix endpoints are available for provider/model subset comparisons.
- Tool-loop reduction via argument preflight + repeated-failure circuit breaker.
- Controlled write-jail fallback to deterministic safe output paths.
- Expanded safe JSON parsing coverage in storage row mappers.
- Private-beta daily backup scheduler (`private_beta_backup_daily`) now runs with retention pruning.

## 1. Product Definition and System Goals

GoatCitadel is a local-first, TypeScript monorepo for orchestrating personal AI agents with:

- A gateway that owns session truth and accounting.
- A strict policy and sandbox layer before tool capability.
- Human-in-the-loop approval workflows with replayable audit.
- A skills system based on `SKILL.md` frontmatter and deterministic precedence.
- A Mission Control web application for operator visibility and intervention.
- OpenAI-compatible model endpoint support using `chat/completions`.
- Local, Docker-less execution with host filesystem controls and worktree-based isolation primitives.

Primary implementation goals:

- Safety before capability.
- Deterministic routing, policy evaluation, and activation behavior.
- API-first operations (user interface is a client, not a source of truth).
- Replayability and auditability of high-risk actions.
- Practical local operation without cloud lock-in.

## 2. Monorepo Structure

```text
<repo-root>
├─ apps
│  ├─ gateway                  # Fastify backend, canonical control plane
│  ├─ mission-control-next     # Canonical React + Vite operator console
│  └─ mission-control          # Compatibility-only React + Vite operator console
├─ packages
│  ├─ contracts                # Shared TypeScript contracts
│  ├─ extensions-sdk           # Author-facing effective-tool snapshot helpers and plugin manifest validator
│  ├─ storage                  # SQLite repositories + JSONL logs
│  ├─ gateway-core             # Session keying, event ingest, token ledger
│  ├─ policy-engine            # Tool policy resolver + sandbox gates
│  ├─ skills                   # SKILL.md loading, precedence, activation
│  └─ orchestration            # Plan/wave/phase engine primitives
├─ config
│  ├─ goatcitadel.json
│  ├─ assistant.config.json
│  ├─ tool-policy.json
│  ├─ budgets.json
│  ├─ llm-providers.json
│  └─ cron-jobs.json
├─ data
│  ├─ index.db                 # SQLite index and durable operational state
│  ├─ transcripts\*.jsonl      # Append-only transcript events
│  └─ audit\*.jsonl            # Append-only policy/tool/approval audit logs
├─ skills
│  └─ bundled\*\SKILL.md       # Built-in skill definitions
└─ scripts
   └─ verification\baselines\visual # Checked-in Mission Control visual baselines
```

## 3. Runtime Topology

### 3.1 Gateway (`apps/gateway`)

Gateway is the control plane and source of operational truth. It:

- Accepts inbound events and maps them to deterministic sessions.
- Writes transcript events to JSONL.
- Maintains indexed state and aggregates in SQLite.
- Executes tool requests through policy enforcement.
- Generates and resolves approvals.
- Streams realtime events via Server-Sent Events.
- Persists runtime settings and model provider configuration.

Boot sequence:

1. `loadGatewayConfig()` runs unified config sync (`config/goatcitadel.json` -> split config files).
2. `main.ts` starts Fastify on `127.0.0.1:8787` (default).
3. Signal handlers (`SIGINT`/`SIGTERM`) perform graceful shutdown via `app.close()`.
4. `gatewayPlugin` resolves repository root and loads config.
5. `GatewayService.init()` reloads skills and cron entries.
6. Routes are registered after CORS, auth, and idempotency plugins.

Development runtime:

- `pnpm dev:gateway` uses `apps/gateway/src/dev-supervisor.ts`.
- Supervisor behavior: restart-on-change with explicit child process tree shutdown, port release wait, and health check before returning to ready state.
- `pnpm dev:gateway:watch` is available as direct `tsx watch` fallback.

### 3.2 Mission Control (`apps/mission-control-next` primary; legacy source archived)

Mission Control is an API client, not a backend extension. It:

- Calls gateway REST endpoints.
- Uses Server-Sent Events (`/api/v1/events/stream`) for live updates.
- Maintains local browser preferences for operator UX.
- Never writes data directly to local storage files or SQLite.
- Uses a topic-scoped refresh bus for SSE updates to avoid full-page refresh churn during active operations.
- Treats `apps/mission-control-next` as the canonical `1.0` shell; `apps/mission-control` source is archived from disk and cannot be cited as current readiness or compatibility-shell parity evidence.

### 3.3 Shared Domain Packages

- `@goatcitadel/contracts`: types shared across backend and frontend.
- `@goatcitadel/extensions-sdk`: author-facing effective-tool snapshot helpers and plugin manifest validator. `1.0.0` is the last published version and still carries the retired add-on and integration-plugin helpers; the workspace's `2.0.0` keeps the snapshot helpers and adds the plugin manifest validator (`parsePluginManifest` and `loadPluginManifest`) and the `goatcitadel-plugin-preflight` command, and is not published yet.
- `@goatcitadel/storage`: all SQLite repository and JSONL append/read logic.
- `@goatcitadel/gateway-core`: event ingest and deterministic session key logic.
- `@goatcitadel/policy-engine`: policy resolution and enforcement gates.
- `@goatcitadel/skills`: skill loading and activation.
- `@goatcitadel/orchestration`: orchestration run state transitions.

Arena, the add-on machinery, integration plugins and capability packs were removed. Plugins replace them: bundles that run no code, inspected, installed and uninstalled only through the Gateway's Capabilities API (`/api/v1/capabilities/plugins`), each install and uninstall under a Change Plan, and shown on Mission Control's Capabilities › Plugins tab. Their trust reads Built in or Unverified; there is no Verified tier and no marketplace, so keep claims conservative. Known limits: while "Apply my Settings and Capabilities changes without asking first" is off (the default), uninstalling a plugin whose skill is switched on takes a second uninstall, approved again, once the skill is off (the plugin panel offers "Finish uninstalling"); and prompt packs carry no plugin mark, so their list shows no "From <plugin>".

Desktop/mobile continuity must stay gateway-owned: signed device grants, install-token/device-request flows, desktop daemon/runtime state, and session/project/artifact/approval handoffs are the source of truth. Do not imply companion apps can bypass auth, policy, approvals, or the desktop runtime boundary.

### 3.4 Workspaces and Guidance Resolution

Workspace model (v1):

- First-class `workspaces` entity with logical isolation in a single runtime/DB process.
- Existing records default to `workspace_id=default` for backward compatibility.
- Core chat/task entities include workspace scope for list/create flows.

Guidance resolution model:

- Public repo guidance is anchored in `AGENTS.md`, `CONTRIBUTING.md`, and `SECURITY.md`.
- Workspace-specific guidance may still exist in private or local runtime environments outside the public repository snapshot.
- Runtime injection is bounded by token budget and can be disabled with:
  - `GOATCITADEL_DISABLE_GUIDANCE_INJECTION=true`

Safety invariants are non-overridable by docs:

- deny-wins policy
- approval gates
- tool grants
- sandbox/security boundaries

## 4. Canonical Workflows

### 4.1 Session Event Ingest Flow

Endpoint: `POST /api/v1/gateway/events`

Execution order:

1. `Idempotency-Key` validated by plugin.
2. Input schema validated by route.
3. `EventIngestService.ingest()` resolves deterministic session key:
   - Direct message: `channel:account:peer`
   - Group: `channel:account:room`
   - Thread: `channel:account:room:threadId`
4. Existing idempotency record check:
   - If found: mark deduped, return existing session.
5. If new:
   - Insert pending idempotency row.
   - Upsert session record in SQLite.
   - Append transcript event to `data/transcripts/<sessionId>.jsonl`.
   - Transactionally update session usage + cost ledger + idempotency status.
6. Publish realtime `session_event`.

Design properties:

- Deterministic session mapping.
- Append-only transcript logging.
- Gateway-owned accounting.
- Event-ingest dedupe via route-owned idempotency records.

### 4.2 Tool Invocation and Safety Gate Flow

Endpoint: `POST /api/v1/tools/invoke`

Execution order:

1. Route schema validation.
2. `ToolPolicyEngine.invoke()` resolves effective policy:
   - profile allowlist
   - global allow
   - per-agent allow
   - global deny
   - per-agent deny
   - deny wins
3. Unknown or denied tool is blocked and audited.
4. Safety gates:
   - path/host structural safety checks (jail + allowlist).
   - scoped consent grants (`global|session|agent|task`) with deny-wins.
   - risk-level gates (`safe|caution|danger|nuclear`) with approval requirements.
5. For approval-required actions:
   - create approval
   - store pending action payload
   - append approval event
   - return `approval_required`.
6. For allowed actions:
   - execute via `executeTool()`
   - persist invocation audit
   - return result payload.

### 4.3 Approval Lifecycle with Async Layman Explainer

Core endpoints:

- `POST /api/v1/approvals`
- `POST /api/v1/approvals/:approvalId/resolve`
- `GET /api/v1/approvals/:approvalId/replay`

Lifecycle:

1. Approval created and stored.
2. `approval_events` receives `created`.
3. Async explainer may schedule if risk >= configured threshold.
4. Explainer marks `explanation_status=pending`, emits `explanation_requested`.
5. Explainer calls LLM chat-completions with redacted payload.
6. On success:
   - stores explanation JSON
   - marks `completed`
   - emits `explanation_generated`
   - publishes realtime `approval_explained`.
7. On failure:
   - marks `failed`
   - stores `explanation_error`
   - emits `explanation_failed`.
8. Resolve endpoint:
   - updates approval state
   - optionally executes pending action if approved
   - emits replayable events.

Guarantee: explainer is informational only; policy decisions do not depend on it.

### 4.6 Native Tool Expansion Packs

Implemented packs:

- Dev Ops: `fs.*`, `git.*`, `tests.run`, `lint.run`, `build.run`
- Knowledge: `memory.*`, `docs.ingest`, `embeddings.*`, `artifacts.create`, `obsidian.*`
- Comms: `channel.send`, `webhook.send`, `slack.send`, `discord.send`, `gmail.*`, `calendar.*`

Execution model:

- All calls still go through `POST /api/v1/tools/invoke` and the policy engine.
- Helper endpoints exist for API-first UX, but they do not bypass policy.
- Deny grants win across all matching scopes. Allow grants are then evaluated in precedence order `task > agent > session > workspace > global`.
- Grants and access decisions are persisted in SQLite (`tool_grants`, `tool_access_decisions`).

### 4.4 Channel Inbound Adapters

Endpoint: `POST /api/v1/integrations/connections/:connectionId/:channel/inbound`

Purpose: allows configured external channel connections (for example Discord or Slack connectors) to map into canonical gateway event ingestion without bypassing connection ownership, session routing, or accounting.

Behavior:

- Normalizes channel payload into `GatewayEventInput`.
- Preserves the ingest route's own dedupe behavior instead of the generic mutation-claim path.
- Reuses primary ingest pipeline.
- Publishes channel ingestion realtime event.

### 4.5 Orchestration Run Progression

Core endpoints:

- `POST /api/v1/orchestration/plans`
- `POST /api/v1/orchestration/plans/:planId/run`
- `POST /api/v1/orchestration/phases/:phaseId/approve`
- `GET /api/v1/orchestration/runs/:runId`
- `GET /api/v1/orchestration/runs/:runId/checkpoints`

Behavior:

- Plan validation via schema and ownership overlap checks. Ownership paths are normalized (`./`, `..`, separators, letter case) before they are compared, a path that climbs above the repository root, or is drive-qualified or UNC, is rejected, and a glob is compared by its literal prefix, so `apps/web*` conflicts with `apps/website`.
- Run creation with checkpoints and run events.
- Start transitions to `running`, or to `paused` when the first phase is approval-gated (`requiresApproval`, or every phase in `hitl` mode).
- An approval-gated phase pauses before it runs. Phase approval records intent and leaves the run paused; the durable worker then runs the approved phase. Approval does not accept an operator-supplied cost.
- Each phase runs as a child Chat turn on its own durable run. The orchestration run parks (`executionState: waiting_for_child`) until the child settles, then reads the child's output and recorded model usage; a phase with any unreported model cost is flagged `costUnreported`.
- Advancing after a phase executes increments the iteration count and adds the phase's measured cost.
- Hard limits (`maxIterations`, `maxRuntimeMinutes`, `maxCostUsd`) are checked between phases, not during one. Reaching a limit with phases remaining stops the run with `stopped_by_limit`; a final phase that reaches or passes a limit completes the run, and any cost or runtime overrun is recorded on the completion event.

Current scope:

- State machine and checkpoints are implemented.
- Orchestration runs are durable-run backed. Runtime loops allocate and lease a run worktree and read phase specs from it; phase agents run as child Chat turns with the session's normal workspace scope, not inside the run worktree. Wave ownership paths are validated for overlap but not enforced on tool writes.
- Terminal cleanup removes the run worktree only when git, reading it through its registration, reports no staged, modified, untracked, or ignored files and the removal succeeds, or when an unregistered directory is empty. It keeps local files (`run.worktree_retained_dirty`) or directories git cannot verify or remove (`run.worktree_retained_unverified`); the hourly orphan reaper skips them until git reports them clean or an unregistered directory is empty.
- Worktree ownership is not hostile-code sandboxing or virtualization; host filesystem controls, policy, approvals, and Code Mode sandbox requirements remain separate safety boundaries.

## 5. Persistence Model

### 5.1 On-Disk Files

- SQLite index/state: `data/index.db`
- Transcript logs: `data/transcripts/<sessionId>.jsonl`
- Audit logs: `data/audit/tool_invocations.jsonl`, `policy_blocks.jsonl`, `approvals.jsonl`

### 5.2 SQLite Tables

The `packages/storage/src/sqlite.ts` migration creates and updates these tables:

- `sessions`
- `inbound_events`
- `approvals`
- `approval_events`
- `pending_approval_actions`
- `tool_invocations`
- `policy_blocks`
- `cost_ledger`
- `tasks`
- `task_activities`
- `task_deliverables`
- `task_subagent_sessions`
- `realtime_events`
- `cron_jobs`
- `skills_index`
- `workspaces`
- `orchestration_runs`
- `orchestration_plans`
- `orchestration_checkpoints`
- `orchestration_events`
- `integration_connections`

Migration safeguards:

- Approval explainer columns added idempotently if missing.
- Legacy `openclaw_session_id` migrated to `agent_session_id` with fallback table rebuild.
- Workspace migration backfills `workspace_id=default` across scoped entities.

### 5.3 Source-of-Truth Clarification

- Session/event flow truth is controlled by gateway APIs and event ingest logic.
- Transcripts and audit streams are append-only operational event records.
- SQLite stores indexed operational state and replay metadata used by APIs and Mission Control.
- Skills are sourced from disk `SKILL.md`; database entries are cache/index.

## 6. Security and Safety Model

### 6.1 Authentication Modes

Configured in `assistant.config.json`:

- `none`: no auth checks.
- `token`: bearer token/header/query validation.
- `basic`: HTTP basic authentication.

Features:

- Optional loopback bypass for local trust.
- While the Gateway listens, the shared network guard refuses its own address (this computer and the listening port) to tools, browser pages and redirects, even when the network allowlist names it. Approved shell commands, Code Mode runs and MCP servers are separate programs and are not covered: with `none`, they can still call the API.
- Warn-first startup warning when binding non-loopback without configured auth.
- Runtime updates through `PATCH /api/v1/auth/settings` and `PATCH /api/v1/settings`.
- Client-side Mission Control stores auth credentials in browser local storage for API calls and event stream URL query auth.

Related host/origin controls:

- `GOATCITADEL_ALLOWED_ORIGINS`
- `GOATCITADEL_VITE_ALLOWED_HOSTS`
- `VITE_GATEWAY_ALLOWED_HOSTS`

### 6.2 Idempotency Enforcement

Operator-facing JSON mutation routes under `/api/v1/**` require `Idempotency-Key`.

Rejected requests without this header receive `400`.

The gateway persists a mutation claim keyed by:

- HTTP method
- normalized route path
- `Idempotency-Key`
- canonical request-body hash
- actor scope when available

Behavior:

- first request claims the key as pending
- same key + same payload while pending => `409 request already in progress`
- same key + same payload after success => `409 duplicate mutation blocked`
- same key + different payload => `409 key reused with different payload`
- failed `5xx` handling releases the claim for a later retry

This layer blocks duplicate mutation execution. It does not replay prior successful responses.

Inbound webhook routes and the canonical gateway event-ingest route keep their route-specific dedupe behavior.

### 6.3 Sandbox Controls

Policy engine enforcement includes:

- Path jail (`assertWritePathInJail`) for write scope.
- Central tool write gate (`sandbox/tool-write-gate.ts`), run in both the engine structural check and the executor:
  - writes may land in the runtime write jail or in operator write roots;
  - deletes may land only in the jail or in roots that opted into `allowDelete`;
  - write roots themselves, and folders containing protected runtime paths, can never be deleted;
  - hard-forbidden targets (system, credential and profile locations; runtime config, secrets, SQLite and Postgres database and audit paths) are refused everywhere.

  See [Filesystem Write Authority](./FILESYSTEM_WRITE_AUTHORITY.md).
- Read allowlist combining write roots (including operator write roots) and read-only roots.
- Existing-path realpath check to reduce symlink escape risks.
- Network allowlist using wildcard host pattern matching.
- Risky shell pattern classification and approval gate.

### 6.4 Auditing

Tool and policy decisions are written to both:

- SQLite (`tool_invocations`, `policy_blocks`, approvals tables).
- Append-only JSONL audit logs.

## 7. Skills System

Skill canonical format:

- Folder containing `SKILL.md`.
- YAML frontmatter at top of file.
- Body instructions as skill content.

Implemented frontmatter fields:

- `name`
- `description`
- `metadata.version`
- `metadata.tags`
- `metadata.tools`
- `metadata.requires`
- `metadata.keywords`

Load order and precedence:

- Sources loaded: `extra`, `bundled`, `managed`, `workspace`.
- Conflict resolution precedence: `workspace > managed > bundled > extra`.
- Tie-breaker within same source: latest `mtime`.

Activation behavior:

- Explicit triggers (`@skill name`, `use name`).
- Keyword matches against input text.
- Dependency resolution with cycle and missing dependency blocking metadata.

Bundled skill release lock:

- `packages/skills/src/bundled-skill-lock.generated.ts` pins the exact-byte tree identity
  (`treeSha256`, `fileCount`, `totalBytes`) of every skill under `skills/bundled`.
- Regenerate it with `pnpm update:skills:lock` after editing a bundled skill; `pnpm verify:skills:catalog`
  fails while the lock is stale.
- At runtime the Gateway re-trusts a built-in skill lifecycle row only when the loaded tree equals its
  lock entry and the stored row is not revoked (revoked rows are never rewritten by filesystem drift).
  Any other hash change still demotes the skill to a non-callable candidate; each re-trust writes an
  audit receipt (`skill_lifecycle.release_retrusted`) carrying the old and new hashes before the row
  changes. The same path accepts `managed` rows, but the generated lock only covers `skills/bundled`,
  so operator-installed managed skills keep the exact-byte demotion today.

## 8. Model Provider and OpenAI-Compatible Support

`LlmService` supports providers exposing:

- `GET /models`
- `POST /chat/completions`

Supported API style:

- `openai-chat-completions` only.

Explicitly not supported:

- Legacy `openai completions` (`/v1/completions`) path.

Provider operations:

- List providers and runtime configuration.
- Update active provider/model.
- Upsert provider records at runtime.
- Persist to `config/llm-providers.json`.
- Optional inline API key or environment variable sourced API key.

## 9. Mission Control Feature Breakdown

Navigation tabs currently implemented:

- Summit (Dashboard): cross-domain KPI rollup.
- Engine (System): host and process vitals.
- Trail Files: workspace listing, preview, and file writing.
  - Includes beginner artifact templates and template-to-file creation helpers.
- Memory Pasture: workspace area and `memory/*` breakdown.
- The Agents area (`/agents`) edits [specialist profiles](./AGENT_SPECIALISTS.md) for delegated work in Chat. Classic keeps its page at `/library/agents`.
- Pulse (Activity): realtime event feed.
- Bell Tower (Cron): scheduled jobs state.
- Runs (Sessions): session health and spend totals.
- Playbook Skills: loaded skill inventory.
- Feed Ledger (Costs): cost summary and run leaner hints.
- Forge (Settings): policy, auth, LLM, allowlist controls.
- Gatehouse (Approvals): approval queue and replay.
- Trailboard (Tasks): tasks, activities, deliverables, subagent sessions.
  - Includes task trash lifecycle (`active|trash|all`, soft delete, restore, hard delete).
- Connections: integration catalog and connection management.
- Tool Access: catalog, grant lifecycle (create/revoke), access evaluation, and dry-run invoke.
- Prompt Lab: execution benchmarking with separate runtime-failure and quality-failure classification.

Legacy Office and Herd Lab links open Ops Kanban (`/ops/kanban`). The [Office archive](./ARCHIVED_PIXEL_OFFICE_UI.md#3d-office) records the retired WebGL scene and assets.

## 10. API Surface Reference

This is a curated engineering reference, not an exhaustive route manifest. Use the live gateway route-access manifest,
OpenAPI/catalog sources, and focused route tests for complete API coverage, especially for capabilities, Code Mode,
permission profiles, and verification-only development routes.

Operator-facing mutating JSON endpoints require `Idempotency-Key` and block duplicate execution.

### Health and Streams

- `GET /health`
- `GET /api/v1/events`
- `GET /api/v1/events/stream`

### Sessions and Gateway

- `POST /api/v1/gateway/events`
- `GET /api/v1/sessions`
- `GET /api/v1/sessions/:sessionId`
- `GET /api/v1/sessions/:sessionId/transcript`

### Tools and Policy

- `POST /api/v1/tools/invoke`
- `GET /api/v1/tools/catalog`
- `POST /api/v1/tools/access/evaluate`
- `GET /api/v1/tools/grants`
- `POST /api/v1/tools/grants`
- `POST /api/v1/tools/grants/:grantId/revoke`
- `GET /api/v1/trust/policy-snapshot`
  - Read-only Trust & Policy projection for operator dashboards. It explains current capability, grant, MCP, skill,
    override, and last-use posture without creating policy mutation semantics.

### Approvals

- `POST /api/v1/approvals`
- `GET /api/v1/approvals`
- `POST /api/v1/approvals/:approvalId/resolve`
- `GET /api/v1/approvals/:approvalId/replay`

### Costs

- `GET /api/v1/costs/summary`
- `POST /api/v1/costs/run-cheaper`

### Prompt Lab

- `POST /api/v1/prompt-packs/import`
- `GET /api/v1/prompt-packs/builtins`
- `POST /api/v1/prompt-packs/builtins/:packKey/import`
- `POST /api/v1/prompt-packs/:packId/tests/:testId/run`
- `POST /api/v1/prompt-packs/:packId/tests/:testId/score`
- `POST /api/v1/prompt-packs/:packId/tests/:testId/auto-score`
- `POST /api/v1/prompt-packs/:packId/auto-score`
- `GET /api/v1/prompt-packs/:packId/report`
- `POST /api/v1/prompt-packs/:packId/benchmark/run`
- `GET /api/v1/prompt-packs/benchmark/:benchmarkRunId`

### Skills

- `GET /api/v1/skills`
- `POST /api/v1/skills/reload`
- `POST /api/v1/skills/resolve-activation`

### Tasks and Subagents

- `GET /api/v1/tasks`
  - Supports `view=active|trash|all` and `includeDeleted` compatibility alias.
- `POST /api/v1/tasks`
- `GET /api/v1/tasks/:taskId`
- `PATCH /api/v1/tasks/:taskId`
- `DELETE /api/v1/tasks/:taskId`
  - Supports `mode=soft|hard` via query/body.
- `POST /api/v1/tasks/:taskId/restore`
- `GET /api/v1/tasks/:taskId/activities`
- `POST /api/v1/tasks/:taskId/activities`
- `GET /api/v1/tasks/:taskId/deliverables`
- `POST /api/v1/tasks/:taskId/deliverables`
- `GET /api/v1/tasks/:taskId/subagents`
- `POST /api/v1/tasks/:taskId/subagents`
- `PATCH /api/v1/subagents/:agentSessionId`

### Dashboard and Ops

- `GET /api/v1/dashboard/state`
- `GET /api/v1/observe/runs/:runId/trace`
  - Read-only Universal Run Detail projection. Missing approvals, artifacts, memory, provider cost, or replay evidence
    should be reported as unavailable/unknown rather than inferred.
- `GET /api/v1/system/vitals`
- `GET /api/v1/cron/jobs`
- `GET /api/v1/operators`
- `GET /api/v1/agents`
- `GET /api/v1/memory/files`
- `GET /api/v1/settings`
- `PATCH /api/v1/settings`
- `GET /api/v1/auth/settings`
- `PATCH /api/v1/auth/settings`

### Files

- `GET /api/v1/files/templates`
- `POST /api/v1/files/templates/:templateId/create`
- `GET /api/v1/files/list`
- `POST /api/v1/files/upload`: UTF-8 text only. Send the bytes as `application/octet-stream` with `?relativePath=…[&expectAbsent=true]`, a `Content-Length` and an optional `X-Content-SHA256`; the Gateway streams them to disk, up to 50 MB. A JSON body `{ relativePath, content, expectAbsent? }` is still accepted up to 1 MiB.
- `GET /api/v1/files/download`
- `GET /api/v1/files/preview`

### UI Change Risk

- `POST /api/v1/ui/change-risk/evaluate`

### LLM

- `GET /api/v1/llm/providers`
- `GET /api/v1/llm/config`
- `PATCH /api/v1/llm/config`
- `GET /api/v1/llm/models`
- `POST /api/v1/llm/chat-completions`

### Integrations and Channels

- `GET /api/v1/integrations/catalog`
- `GET /api/v1/integrations/connections`
- `GET /api/v1/integrations/external-side-effects`
  - Read-only external side-effect run ledger projection. Supports `workspaceId`, `connectionId`, and `limit`;
    it reports recorded boundary/post-boundary state and does not retry, replay, or mutate external systems.
- `GET /api/v1/integrations/external-connectors/sources`
- `GET /api/v1/integrations/external-connectors/services`
- `GET /api/v1/integrations/external-connectors/services/:sourceId/:serviceId`
- `GET /api/v1/integrations/external-connectors/services/:sourceId/:serviceId/actions/:actionId`
- `PATCH /api/v1/integrations/external-connectors/services/:sourceId/:serviceId/review`
- `PATCH /api/v1/integrations/external-connectors/services/:sourceId/:serviceId/actions/:actionId/review`
- `POST /api/v1/integrations/external-connectors/services/:sourceId/:serviceId/actions/:actionId/stage`
  - Dormant connector catalog review surface. These routes mutate only GoatCitadel review/proposal state; they do not create live connections or execute imported connector code.
- `POST /api/v1/integrations/connections`
- `PATCH /api/v1/integrations/connections/:connectionId`
- `DELETE /api/v1/integrations/connections/:connectionId`
- `POST /api/v1/integrations/connections/:connectionId/:channel/inbound`
- `GET /api/v1/integrations/connections/:connectionId/google-oauth`
- `POST /api/v1/integrations/connections/:connectionId/google-oauth/start`
- `POST /api/v1/integrations/connections/:connectionId/google-oauth/complete`
- `POST /api/v1/integrations/connections/:connectionId/google-oauth/disconnect`
- `GET /api/v1/integrations/google/oauth/callback` (public; hands the code back to Mission Control and exchanges nothing)
  - Native Google sign-in for the Gmail and Calendar tools on an `automation.gmail` connection. See [docs/GOOGLE_WORKSPACE_SIGN_IN.md](./GOOGLE_WORKSPACE_SIGN_IN.md).

### Comms Helpers

- `POST /api/v1/comms/send`
- `POST /api/v1/comms/gmail/read`
- `POST /api/v1/comms/gmail/send`
- `POST /api/v1/comms/calendar/list`
- `POST /api/v1/comms/calendar/create`

### Knowledge Helpers

- `POST /api/v1/knowledge/memory/write`
- `POST /api/v1/knowledge/memory/search`
- `POST /api/v1/knowledge/docs/ingest`
- `POST /api/v1/knowledge/embeddings/index`
- `POST /api/v1/knowledge/embeddings/query`

### Orchestration

- `POST /api/v1/orchestration/plans`
- `POST /api/v1/orchestration/plans/:planId/run`
- `POST /api/v1/orchestration/phases/:phaseId/approve`
- `GET /api/v1/orchestration/runs/:runId`
- `GET /api/v1/orchestration/runs/:runId/checkpoints`

## 11. Configuration Reference

### `config/goatcitadel.json`

Canonical unified configuration file. On gateway startup:

1. If `goatcitadel.json` exists, its sections are synced to split config files.
2. If missing, it is created from the current split files.

Supported top-level sections:

- `assistant`
- `toolPolicy`
- `budgets`
- `llm`
- `cronJobs`

Manual sync command:

```bash
pnpm config:sync
```

Private-beta config snapshot:

- `config/private-beta.profile.json` (auth + cron posture reference).
- Environment companion: `.env.private-beta.example`.

### `config/assistant.config.json`

Defines environment, directory roots, auth mode, and approval explainer defaults.

Important fields:

- `auth.mode`
- `auth.allowLoopbackBypass`
- `auth.token.queryParam`
- `approvalExplainer.enabled`
- `approvalExplainer.minRiskLevel`
- `approvalExplainer.timeoutMs`
- `approvalExplainer.maxPayloadChars`

### `config/tool-policy.json`

Defines:

- explicit tool approval mode and allow/deny lists. Named tool profile presets are retired; existing config keys are ignored.
- global and per-agent allow/deny behavior.
- jail roots, read-only roots, network allowlist, risky shell patterns.

### `config/budgets.json`

Defines token and cost warnings and hard caps by day/session.

### `config/llm-providers.json`

Defines model provider catalog, active provider, and default models.

### `config/cron-jobs.json`

Optional list of scheduled jobs loaded into SQLite for dashboard visibility.

Current convention:

- Active runtime schedules are:
  - `self_improvement_weekly_replay` (dispatched by `ImprovementService`'s own scheduler)
  - `curator_weekly`
  - `private_beta_backup_daily` (creates a backup, then applies retention pruning)
  - `memory-flush-daily`
  - `memory-consolidation-weekly` (seeded disabled; also requires `memoryConsolidationV1Enabled`)
  - `cost-report-hourly`
  - `update-review-daily`
- Every schedule except the improvement replay is due-dispatched only by the Gateway cron due sweep (`CronAutomationService.runDueTaskCronJobs`); a paused job does not fire, a run missed for any reason other than a pause (the Gateway was off, the computer slept, or the sweep was delayed) is caught up once (only the latest missed occurrence, at most seven days old, and for operator schedules only occurrences since the schedule was last saved; the built-in backup, memory flush and update review also catch up, while event wakes, commitment follow-ups and the watchdog, cost report, curator and memory consolidation jobs do not, and a missed one-shot still fires once at the next start), and a run that fails inside its window is not retried until the next occurrence.
- Non-runtime placeholders are marked with `[planned]` in name and `enabled: false`.

## 12. Development and Operations

### 12.1 Local Setup

Prerequisites:

- Node.js 22 or newer.
- pnpm 10 or newer.
- Git on PATH.

Commands:

```bash
pnpm install
pnpm dev
pnpm dev:all
pnpm up
pnpm dev:gateway
pnpm dev:gateway:watch
pnpm dev:ui
pnpm dev:ui:legacy
pnpm config:sync
```

`pnpm dev` and `pnpm dev:ui` default to `@goatcitadel/mission-control-next`; `pnpm dev:ui:legacy` keeps the prior shell available for rollback or comparison.

To check which policy-engine code a running Gateway imported, send an operator-authenticated
`GET /api/v1/ops/loaded-builds`. The response is available without development diagnostics.
`policyEngine.browserSessionAccess.revision` identifies the browser session access behavior.
The value `await-async-guard-v1` identifies the fix that waits for the Gateway check before
using browser session state. Compare `browserSessionAccess.sha256` with the value from the
build you intend to run. `executionSha256` combines the loaded engine class, tool and browser
dispatchers, and browser session access fingerprint. To identify which inputs changed, compare
`executionComponents.toolPolicyEngine`, `executionComponents.toolExecutor`,
`executionComponents.browserDispatcher`, and `browserSessionAccess.sha256` across two responses.
The component values are SHA-256 hashes captured at module load. They may differ across
transpilers. On-disk rebuilds leave the running process's values intact.
A `null` policy-engine result means the loaded module does not provide this diagnostic.

### 12.2 Quality Gates

```bash
pnpm -r typecheck
pnpm -r test
pnpm -r build
```

#### UI typography floor

Every operator-facing `font-size` must resolve through a `--text-*` token. The two-tier scale lives in `apps/mission-control-next/src/styles/mission-control-next-tokens.css`:

- `--text-2xs: 0.6875rem` (~11px) — dense mono chrome only: status strips, kbd hints, and micro-badges
- `--text-xs: 0.75rem` (~12px) — content floor: chips, helpers, labels, metadata
- `--text-sm: 0.8125rem` (~13px) — session row titles, secondary content
- `--text-md: 0.875rem` (~14px) — default UI text
- `--text-lg: 1rem` — section heads
- `--text-xl: 1.125rem` — larger emphasis
- `--text-2xl: 1.375rem` — page/section titles

The shell scales the ramp by `--density-type-scale`, so tokens track density controls and user font-size preferences. Use `clamp()` only for large hero-style titles. `scripts/check-mission-control-next-typography.mjs` rejects hardcoded font sizes, and `scripts/check-mission-control-next-token-drift.mjs` rejects deprecated token drift; both run in Code Quality.

### 12.3 Backup and Recovery

Minimum backup set:

- `data/index.db`
- `data/transcripts/*.jsonl`
- `data/audit/*.jsonl`
- `config/*.json`

Release-proof expectation:

- `verify:backup:roundtrip` must seed, mutate, restore, and verify all four classes above, including every runtime `config/*.json` file present at backup time.
- `verify:visual:regression` must compare checked-in baselines for every current Mission Control Next release-surface route, not just capture screenshots, and it must stay read-only; intentional baseline updates go through `verify:visual:rebaseline`.
- `verify:catalog:parity` must execute the runtime-backed operator action classes declared in its parity scenario; it is not a proof that every future visible catalog entry has a live action.
- `verify:api:compat` must snapshot REST route/status compatibility and realtime event envelopes; it is not a full response-schema diff.

If `index.db` is lost but logs remain:

- transcripts and audit logs still preserve historical event records.
- a replay/import utility is recommended as a future enhancement.

## 13. Test Coverage Inventory

Current automated tests include:

- Session key determinism (`packages/gateway-core/src/session-key.test.ts`).
- Policy precedence and gate helpers (`packages/policy-engine/src/*.test.ts`).
- Skills precedence/dependency (`packages/skills/src/*.test.ts`).
- Storage repositories and migrations (`packages/storage/src/*.test.ts`).
- Orchestration state transitions and ownership conflict checks (`packages/orchestration/src/*.test.ts`).
- Approval explainer behavior (`apps/gateway/src/services/approval-explainer-service.test.ts`).

## 14. Known Gaps and Risk Areas

These are implementation realities to include in architectural/code review:

- Worktree-backed orchestration has durable ownership, phase execution, allocation/release, and orphan cleanup, but does not provide hostile-code sandboxing, micro-virtualization, or full OS-level isolation for wave execution.
- File writes in mission control files tab are direct content writes; no diff editor yet.
- Multi-user RBAC is not shipped; auth remains gateway-level. Permission profiles, Local Operator Override, tool grants, route access classes, and policy evidence are action-governance controls inside the authenticated runtime, not separate Admin/Operator/Auditor accounts.
- Provider secrets use OS secure-store when available and may fall back to local env/config storage when secure-store persistence is unavailable or disabled.
- Route-class rate limiting exists; public-hosting reviews should still verify deployment-specific quotas and abuse controls.
- Replay/import utilities for rebuilding SQLite from logs are not yet shipped.
- Mobile companion runtime remains a placeholder track (docs-first, no production mobile control plane yet).
- Mobile companion research lives in `docs/mobile_app_research_report.md` and is the input source for future implementation.

## 15. Suggested Review Tracks for Subagents

Use separate reviewer tracks for:

- Security hardening and threat model.
- Data durability and migration correctness.
- Performance and scaling under high event volume.
- User experience and accessibility in Mission Control.
- Orchestration correctness, especially limits and checkpoint semantics.
- API contract consistency between frontend client and backend schemas.
- Test coverage gaps and deterministic behavior checks.

## 16. Reviewer Checklist

Before approving production use:

1. Verify operator-facing mutation routes require `Idempotency-Key` and block duplicate execution without double-running handlers.
2. Verify deny-wins behavior under all policy combinations.
3. Verify jail and allowlist gates cannot be bypassed with path traversal or host tricks.
4. Verify approval resolution does not execute stale or malformed pending actions.
5. Verify auth mode changes persist and are applied without restart regression.
6. Verify chat-completion routing never falls back to legacy completions.
7. Verify Mission Control never bypasses gateway APIs for state mutation.
8. Verify all migrations are safe on existing databases.
9. Verify orchestration limits halt execution deterministically.
10. Verify JSONL append and replay paths are stable under duplicate event traffic.

---

For release-facing setup and screenshots, see repository `README.md`.
