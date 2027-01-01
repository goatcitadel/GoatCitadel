# Canonical Runtime State Model

Last updated: 2026-10-11

This document defines the repo-native authority model for the core runtime nouns that appear across Gateway, Mission Control, storage, and replay.

**2026-10-11 restoration:** New Chat turns still do not create a frozen capability profile or catalog snapshot. Selected features are restored through independent switches and versioned admission references. The shipped switches are on by default and an operator can turn each off; requester MCP and mesh bindings stay off (see [the 1.0 contract](1_0_CONTRACT.md)). The current callable catalog, policy, grants and connection owners remain live. Sections below that describe frozen profiles apply to historical records unless an admission-bound variant is explicitly described. Approval waits and resumptions remain owned by canonical durable execution. Current evidence and unpromoted combinations are recorded in [Feature quality execution](testing/FEATURE_QUALITY_EXECUTION.md).

## Admission-bound feature variants

- `SessionMutationAdmissionRepository` owns immutable `chat_turn_feature_references` attached to an exact workspace/session/incarnation/turn admission. Binding requires the current request lease or durable claim. A retained row or hash alone cannot reacquire a lease. `chat.turn.execute` retains the feature-reference digest in its existing durable payload; historical profile payloads remain compatible.
- New feature bindings pin the configured provider route and selected skill receipts, context snapshot, child aggregate, scheduled occurrence, requester connection or mesh publication evidence as applicable. They do not freeze unrelated catalog entries. The runner rechecks the canonical binding and the respective live owners immediately before actual model/tool dispatch, including after asynchronous hooks.
- Explicit context v3 stores admitted bytes under an exclusive admission variant; v1/v2 retain their original profile bindings and hashes. Replay verifies the immutable snapshot and current access. It never rereads an edited source as replacement context. Provider fallback requires a separate server-issued handle, configured target and consent, fits the original request budget/deadline, and is suppressed after partial output, cancellation or uncertain effects.
- Automatic fanout retains parent admission evidence in the existing invocation aggregate and exact child-step references in durable Chat. Project/grant revocation and current session policy are rechecked. A bounded child JSON result contract permits one persisted correction attempt within the same budget; an invalid result is not reported as completed. Child process cleanup targets only the exact recorded session/turn in the live registry; crash-surviving OS cleanup is not yet a verified guarantee.
- Scheduled Chat uses existing cron identities, leases, permission intersections and delivery receipts. Enabled jobs skip overlapping occurrences and never replay a backlog: after downtime, a recurring schedule runs once for its latest missed occurrence, and its prompt says the run is late. Heartbeats use their existing occurrence owner with an exclusive feature-reference binding; disabled work retains deterministic Inbox behavior. Delivery failure does not rerun completed agent work. Commitment restoration binds provable source-turn creator evidence to one canonical cron occurrence; historical records without that evidence remain Inbox-only.
- Requester MCP and selected mesh capabilities use private, process-local handles with a live canonical claim callback. Requester connection generation/schema and mesh publication/activation are revalidated on restore and invocation. Approved requester work rejoins the same durable owner before dispatch; terminal effect receipts can materialize an already completed effect without sending it again. Unknown-after-send evidence stays unresolved. No requester credentials or endpoints enter admission references.
- Saved static MCP has a separate restoration switch (`chatStaticMcpV1Enabled`, on by default) and `selectedStaticMcp` receipts. Explicitly selected server tools retain reviewed configuration, connection-generation and schema evidence, while connection material stays with the existing static owner. Canonical admission composes only the selected static/requester owners, rejects ambiguous aliases, and rechecks the live claim. Discovery, saved configuration and UI availability do not grant invocation authority.
- Remote placement uses an exclusive historical-profile or selected-admission binding through the existing C5 assignment, context, inference and cell owners. Admitted placement checks the current durable claim, exact permission profile, selected tool schema, workspace guidance and actual provider route at dispatch. Worker decoding preserves historical payloads without manufacturing a profile for new turns. It is not promoted without its deterministic gates and fresh two-machine evidence. Work Passport and workspace snapshots are restored behind `chatWorkPassportV1Enabled` and `chatWorkspaceSnapshotV1Enabled` through feature references, and model council behind `chatModelCouncilV1Enabled` with a feature-admission council binding and live per-member readiness and ward rechecks.

## Purpose

GoatCitadel uses several operator-facing terms that are easy to blur together during implementation:

- `session`
- `turn`
- `run`
- `approval`
- `realtime event`

This file states which concept is canonical, what store owns it, and which views are derived projections rather than primary truth.

## Canonical Concepts

### Session

Definition:
A routed conversation container. A session is the durable identity for an ongoing exchange within Chat or an external channel binding.

Authority:
- Contract shape: `packages/contracts/src/session.ts`
- Session shell metadata: `packages/storage/src/chat-session-meta-repo.ts`
- Transcript event durability: transcript log plus transcript outbox

Notes:
- Mission Control session summaries are derived read models.
- A session is not the same thing as a run.

### Turn

Definition:
A single user or assistant step within a session, including execution-side details like tool use, retrieval, routing, and citations.

Authority:
- Execution trace: `packages/storage/src/chat-turn-trace-repo.ts`

Notes:
- Turns are scoped to a session.
- A turn may create or resume one or more runs.

### Routed Chat Context Snapshot

Definition:
An immutable, insert-only record of the exact structured context admitted for one Chat turn.

Authority:
- Request contract: `packages/contracts/src/routed-context.ts` and `ChatSendMessageRequest.contextRefs`
- Resolution, attestation, and budget owner: `apps/gateway/src/services/chat-routed-context-service.ts`
- Snapshot v2 admits operator-selected `personal_note` and `generated_artifact` refs. Note revision and artifact hash/version are source provenance; the snapshot owns the admitted bytes after turn preparation, so later document edits cannot change durable replay.
- Persistence and content-free inspection projection: `packages/storage/src/routed-context-snapshot-repo.ts`
- Durable replay verification: `apps/gateway/src/services/durable-execution-service.ts`
- Snapshot-bound tool execution: `packages/policy-engine/src/tool-executor/context-executor.ts`
- Assistant document proposals: `document.propose_patch` persists proposal-only state through the Gateway-owned document editing service. Its workspace, session, turn, and assistant author are server-bound from the active invocation; the public proposal route cannot manufacture assistant provenance, and only a later operator apply mutates a note or creates an artifact successor.

Canonical bindings:
- Snapshot identity is bound to `turnId`, `sessionId` and `workspaceId`, plus either historical `capabilityProfileId`/`capabilityProfileHash` or the v3 exact admission identity. The two authority variants are mutually exclusive.
- The ordinary turn trace carries only `snapshotId`, `snapshotHash`, `sourceRequestHash`, and `contentHash`. Rich source receipts require a scoped capability-profile inspection read, and that projection excludes admitted source text.
- Model-usage attribution carries only `contextSnapshotId`, `contextIntentHash`, and `contextResolutionHash`; raw references, labels, paths, and admitted content do not cross that boundary.

Notes:
- `contextRefs` is Chat-only, accepts 1-16 unique entries when present, and supports only `attachment`, `memory_item`, `external_attachment`, `personal_note`, and `generated_artifact`. It does not accept raw filesystem paths, URLs, session or task references, or Assembly context.
- The Gateway resolves references to owned records, attests source identity and bytes, and preserves request order. Each snapshot records the exact admitted UTF-8 text and byte/token accounting plus source, rendered-content, request, and snapshot digests.
- External attachment candidates are a bounded, content-free projection of verified applied import items eligible for the current workspace, session, and operator. The final attach mutation revalidates the source/import/item/artifact chain and current source revision; exact revision plus session-incarnation CAS still governs detach. Mission Control offers Library import management rather than accepting a host path or an arbitrary raw identifier from the Chat form.
- The effective capability profile, provider/model context window, and routed-context budget are frozen by the server. Caller-supplied context references cannot select or widen those bindings.
- Routed-context v1 is a single-provider boundary. Admission requires the final frozen profile to set `subagentPolicy` to `off`; `ask_when_useful` and `auto_when_useful` fail before source resolution rather than silently mutating the operator's frozen profile. For an admitted turn, both initial execution and durable replay bypass model-orchestration planning before any planner or delegated provider call.
- Routed `memory_item` reads are workspace-only in v1. Global memory fails closed until a future explicit server-owned capability-profile policy field admits it; caller input, generic grants, and ordinary memory mode do not provide that authority.
- Durable execution strips raw `contextRefs` from its payload, verifies the stored snapshot against the bound profile, run, turn trace, and hashes, then reuses the frozen admitted text without live source re-resolution. Missing, corrupt, or mismatched bindings fail closed.
- A retry or edit creates a new turn-bound snapshot. Existing snapshots are never updated in place.
- When `attachedContextToolsV1Enabled` is enabled and a turn requests routed context, its frozen capability profile may admit `context.list`, `context.grep`, `context.query`, and `context.read_range`. Final execution removes them if the persisted snapshot has no eligible admitted text.
- Every `context.*` invocation receives its turn, workspace, snapshot ID, and snapshot hash from the server-owned Chat runner. Those fields are absent from the public tool-invoke body; matching authority-shaped model arguments are rejected. The executor re-verifies the snapshot, session, workspace, hashes, and source workspace before reading bytes.
- `context.list` is content-free. Literal grep and 1-based range reads are line- and byte-bounded. Query embeddings, when configured, are generated only over bounded in-memory snapshot chunks and are never persisted into the knowledge store; unavailable or failed embeddings fall back to deterministic lexical scoring over the same frozen bytes.
- Content-bearing results retain snapshot/source hashes, entry index/reference, and exact line ranges in the tool run. Chat derives normal tool citations from those receipts. `session.status` projects the four tool names only when its invocation carries the same valid active-turn snapshot binding.
- `ChatSessionStatusService` is the Gateway-owned read model for one Chat session's provider/model selection, routed-context budget and receipt, active/waiting turn counts, linked durable worker/recovery posture, pending attention, delegation progress, persisted capability profile, model-usage totals, and runtime build identity. `GET /api/v1/chat/sessions/:sessionId/status` returns the operator projection; `session.status` returns a smaller secret-free projection from the same service. Background tasks carry the same `attention.state`, `attention.reason`, and canonical blocker truth as the durable background-task rail. The read joins only exact session/workspace linkage and exact persisted run IDs. Realtime events trigger refresh but never replace the underlying repositories as authority.
- `NotificationRoutingService` owns workspace-scoped notification targets, rules, client-presence leases, canonical notification events, and delivery state. Targets contain only configured channel connection IDs or OS-keychain secret references for allowlisted HTTPS webhooks; URLs and credentials never enter Chat/model payloads or notification tables. Active rules select external targets, `when_away` treats unknown/expired presence as away, and each delivery persists its idempotency key, attempts, suppression, failure, completion, or `unknown_after_send` posture. Channel delivery re-enters the governed comms path; webhook delivery re-enters the durable external-side-effect runner and stops automatic retries after an unknown post-boundary outcome. Mission Control toast, sound, and desktop preferences consume the same retained event stream but remain local client preferences rather than canonical external targets.
- `ChannelDeliveryRuntimeService` owns queued outbound channel delivery. `channel_delivery_parts` binds each normalized message part to its queue attempt, request/payload hashes, approval and provider receipt before dispatch. Approval waits pause the same attempt; reopening the runtime reuses acknowledged parts and never repeats an ambiguous send. Linked provider receipts remain exact-ID evidence rather than additional logical queue jobs. Cron settles the original queued delivery only after its canonical send outcome is recorded. Persisted delivery diagnostics survive cold API reads.
- Channel setup owns revision-bound drafts, secure credential custody and Gateway-computed activation eligibility. `channel_setup_evidence` retains immutable redacted probe, acknowledgement and activation receipts; the storage finalizer commits the exact consumed draft revision, connection generation, activation receipt and draft removal together. `ChannelOAuthStagingService` binds Slack attempts to installation/operator/workspace/draft/connection authority and stages credentials for explicit adoption without activating a connection. The channel journey projects only canonical current-generation ingress/turn/delivery links; retained realtime activity or an older generation cannot certify a changed setup. See [Channels guided setup](./CHANNEL_GUIDED_SETUP.md).
- `ChatTimerService` and `chat_timers` own one-shot, session-scoped reminder state. The existing scheduler provides only database-clock wake and leased claim mechanics; firing performs no provider or model call. A successful claim idempotently persists one `chat-timer` system message, one canonical `timer.due` notification event, retained realtime evidence, and the final delivery posture. Lease-owner settlement plus deterministic notice/event IDs prevent duplicate visible firing across workers and restart recovery. The create boundary enforces a five-second minimum, one-year maximum, 25 active timers per session, and 100 per workspace. `cancelOnNextReply` is evaluated only from the user-message canonical commit callback. `/schedule` remains the separate restricted scheduled-agent-turn path and is not implemented through Chat timers.
- `ChatGoalRunService` and `chat_goal_runs` own "Work until this is done": one goal per operator-started chat, its optional limit, what it has used, its two stuck counts and the last check. Each reply (a step) is an ordinary durable Chat turn whose ID is saved before it is sent, so a restart resends that turn instead of starting a second one, and an idle chat plus a short gap let the operator's queued messages go first. After a finished step the Gateway runs the operator's check command through the normal tool path (Wards, denies, path rules, audit); a goal marker lifts only the exact `shell.exec` deny, a tool set without `shell.exec`, and the approval for that command, folder, chat and goal, and only while `shellCommandsInChatEnabled` is on. Only an operator route can create a goal or name its command; the model, channels and helpers cannot. `check_passed` and `not_checked` are distinct outcomes. What the command printed reaches the next step as marked program output in its system context, never in the step's message, so skill, tool and memory readers do not take it for the operator's words; step messages are never read for memory. There is no step count, and no limit unless the operator sets one in dollars. Use is what each reply's own turn and the helpers it started recorded, not the operator's other messages. A call without a recorded cost, such as a subscription's, counts at the API price of its tokens; that value is only compared with the limit and never saved as a cost, and it counts tokens written to a prompt cache at the ordinary input price. A model without a known price counts as zero, so a limit never stops it. A running reply checks what is left before each further model call and then answers from the work so far; the model call and tools already running, that closing answer and helpers can pass the limit. A goal's reply waits for the helpers it starts, so their use is counted with it, and local coding turns check the limit only between replies. A goal pauses with `same_failure` when its check fails the same way three times, and with `no_progress` when three finished replies in a row got no tool result that the goal's earlier replies did not already have; a reply that only talks brings nothing new. A finished step whose check could not run stays in hand, so "Keep going" checks it before starting another. The older `/goal` command (a pinned goal with a model-judged loop) is separate and unchanged.
- Versioned `RunVariableSchema` contracts belong to prompt packs and active agent presets; defaults belong to those owners, while entered values are stored only in browser `sessionStorage` for Prompt Lab or `chat_session_run_variable_bindings` for the durable Chat session. A palette selection sends the owner ID, owner revision, schema hash, template ID when applicable, and typed bindings. The Gateway reloads the owner, rejects stale revisions or schemas, validates every declared value, substitutes only declared placeholders, compares the exact server-resolved input with the client preview, and freezes schema, binding, and resolved-input hashes into run/turn evidence. Paths are inert strings and v1 has no secret field type. Entered bindings never become owner defaults or learned memory without a separate operator-authored update.
- `notify.request` is an approval-gated model-callable attention request. The Gateway binds it to the active session/workspace and rejects model-supplied target IDs, raw URLs, and credentials. Its internal retained signal may be projected locally, while external delivery exists only when an active operator-authored rule selects a target.
- Status availability is explicit. A section with missing canonical evidence is `unavailable` with a reason; absence is not projected as zero, idle, healthy, or verified. Runtime build identity is available only when its source and integrity can be resolved. `/status` is a local Chat action and performs no provider call.
- Independent conversation forks are Gateway-owned materialized copies. `POST /api/v1/chat/sessions/:sessionId/turns/:turnId/fork` copies only the selected root-to-turn path after every turn is terminal and settled. Messages receive new IDs while retaining visible content and timestamps; attachments receive independently stored bytes; generated artifacts receive new version chains.
- Personal notes remain owned by `personal_ops_notes` plus append-only `personal_ops_note_revisions`. Generated artifacts remain insert-only rows linked by `supersedes_artifact_id`. `document_patch_proposals` owns pending/applied/rejected/conflicted review state and complete replacement content; it is not execution evidence. Mission Control calls Gateway APIs and never writes these tables directly.
- `chat_session_fork_manifests` is the immutable relationship/provenance authority. It retains source-to-copy mappings, transcript and evidence hashes, routed-context snapshot hashes, and actor/time even if the source session is deleted. Imported traces contain hashed read-only source provenance but never clone durable runs, approvals, tool invocations, or side effects as newly executed evidence. The server-authored `conversationForksV1Enabled` gate owns availability.

### Chat Workspace Snapshot

Definition:
A content-free, point-in-time workspace/project identity and bounded Git posture captured for exactly one Chat turn.

Authority:
- Request and immutable record contract: `packages/contracts/src/chat-workspace-snapshot.ts`
- Verified capture owner: `apps/gateway/src/services/chat-workspace-snapshot-service.ts`
- Turn binding and persistence for new turns (`chatWorkspaceSnapshotV1Enabled`): `ChatTurnFeatureReferences.workspaceSnapshot`, bound once with the turn admission and reused on durable replay without recapture
- Historical turn binding: `ChatTurnCapabilityProfileSelection.workspaceSnapshot` in the immutable capability profile

Notes:
- The one-shot request carries only `capture: true` and a request ID; it carries no path authority. The Gateway resolves the active workspace/project, verifies the bound path before and after Git inspection, and binds the result to project revision and path-identity hashes.
- The Git summary contains head, optional branch, aggregate tracked and untracked change counts, dirty posture, and optional ahead/behind counts. It stores no file names, diff bytes, transcript content, or source content.
- Route preflight and send reuse one request-bound capture. Refresh uses a new request ID for a new turn; an existing turn's feature references or historical profile are never mutated.
- Missing workspace/project/repository data, unavailable Git, failed verification, Git-summary failure, or changed path identity persists as an explicit `unavailable` record. The UI must not infer a clean or healthy repository.
- Workspace snapshots are context evidence only. They do not expand filesystem scope, grant tools, satisfy approval, or bypass deny-wins policy.

### Durable Run

Definition:
A resumable execution lifecycle used when work must survive pause/resume, approval waits, retries, or background processing.

Authority:
- Contract shape: `packages/contracts/src/durable.ts`
- Persistence: `packages/storage/src/durable-run-repo.ts`
- Chat execution placement: `packages/storage/src/remote-worker-chat-placement-repo.ts`
- Generated worker Chat task binding: `packages/storage/src/remote-worker-chat-task-repo.ts`, through the assignment and durable-run repositories
- Worker Chat resume evidence: `packages/storage/src/remote-worker-chat-resume-ledger.ts`, through the assignment repository

Implementation status:
- Schema and storage repository: complete through the protected storage migration set.
- Read-only diagnostics API: complete.
- Mission-session Chat LLM HTTP/SSE send, retry, resume, approval wait/resume, linked proactive wakes, durable-linked chat stream resumption, worker restart recovery, retry scheduling, and dead-letter recovery mechanics are durably owned for the `1.0` operator path. Planning, research, delegation, and code-capability turns run inside Chat.
- Queue consumers / idempotent worker runtime for the shipped durable path: complete.
- DLQ operator actions for the shipped durable path: complete.
- See `docs/DURABLE_RUNS_REPLAY_FOUNDATION.md` for historical implementation background and migration context, not the active rollout source of truth.

Notes:
- A run records execution intent and outcome for the shipped resumable operator flow set.
- `chat_execution_placements` retains the immutable local or remote-worker choice before Chat starts its runner. Remote placement commits with its exact assignment; local placement excludes a later worker offer. Retries preserve the choice, while the current durable lease and mutation admission still govern execution and writes. Worker failure never authorizes a second local runner.
- Automatic remote placement requires frozen admitted context, a supported text/tool profile, delegation disabled, explicit runtime activation, and an eligible native Windows worker covered by the admitted operator's execution-workspace spending grant. Native MCP tools require the Gateway's current requester authority or static configuration/environment authority; mesh tools require current activation authority and composed Gateway effect/approval owners. Inference and tool execution revalidate the retained profile; the Gateway mints and verifies private contexts and preserves the exact target through approved replay. Credentials and context handles never enter the worker protocol. Native MCP without an explicit supported binding and council/delegation workflows remain local. See `docs/testing/COMPARISON_IMPLEMENTATION_STATUS.md` for proof limits.
- Mesh tool profiles bind a `mesh_tool` or `mesh_mcp_server` catalog entry by its derived publication capability ID. Preflight and replay validate the publisher, manifest, entry, effect posture and activation projection against the frozen binding, reject local-name collisions, and preserve conservative remote-effect classification. The shared Chat/worker authority gate also requires the Gateway's current activation owner; absent or changed authority fails before model dispatch. Placement and effect dispatch use the Gateway owners described below; destination-node execution remains unfinished.
- Chat without a caller-selected task can receive a generated execution task when its worker offer commits. `remote_worker_chat_tasks` (SQLite 216 / PostgreSQL 161) immutably binds that task to the original run, workspace, session, turn and payload hash. Task creation, parent-context metadata and placement commit together; the admitted request is not rewritten. Failed offers and local placement create no task. Generated task status follows the durable transition in the same transaction; existing caller-selected task lifecycles retain their owners. Oversized generic Chat input keeps the local path without truncating a worker snapshot.
- Worker model tool requests are retained in the canonical inference terminal frame. A protected call selection resolves exact arguments and current profile authority through `RemoteWorkerChatToolRuntime`, then enters the existing effect and Chat tool owners. `readCanonicalWorkerChatInput` and `readCanonicalWorkerChatOutput` reconstruct bounded model continuations from the frozen context, retained calls and canonical settled results; artifact verification and Chat materialization check the whole sequence and account for every model step, including tool-owned model attempts. The verified assignment supplies the task owner for canonical usage ingestion. A tool result alone cannot complete Chat.
- Pending worker tool approvals retain nonterminal effect history and the original approval correlation. `retainRemoteWorkerChatApprovalWait` verifies exact Chat/assignment linkage inside the parent write fence; the normal Chat finalizer owns the durable wait and approval-keyed checkpoint. `assertLocalApprovedActionOwner` prevents the ordinary approval executor from taking over a worker-owned tool, including historical assignments without a placement row. An operator decision still requires current native generation, lease, capability and policy authority before execution.
- `RemoteWorkerChatApprovalWaitReadService` lets protected native sync observe an exact sealed approval wait across restart, including expiry of the retained lease. It checks current credentials, mesh admission, assignment generation, retained token and canonical approval/checkpoint linkage. This read does not renew authority. The foreground worker retains its assignment and polls while waiting.
- The assignment repository retains separate immutable approval-wake, parent-dispatch and recovery bindings. Gateway wake and worker reconnect use these owners to resume the original approved action under a fresh admitted parent claim and protected native lease. Approved effects enter the canonical pending-action executor and retain execution receipts; uncertain outcomes require reconciliation rather than redispatch. Local real-process proof does not certify protected native hosting, an installed Windows service or a second physical machine.
- Windows worker service mode reads its fixed `configuration/worker.environment` through `InstalledWorkerFiles`. The native owner checks protected payload/configuration permissions, separates worker-writable state, and retains file handles for the child lifetime. The stopped-service installer requires an independently pinned v3 package inventory; uninstall retains configuration and state. These source owners do not authorize protected signer access or establish successful installed-service custody, startup or recovery.
- The native signing transport classifies OS-collected callers as an elevated interactive operator or the dedicated runtime worker. The latter is restricted to inspect, runtime PoP and TLS client signatures. Primary/pipe token identity and LSA logon authority are checked before protected execution; the exchange advertises and verifies the caller's exact operation set. The installer and native validators require worker read/execute access to the signer/client images and their protected directories, bounded pipe read/write access, and query-only signer SCM access. After validating its own service identity, signer startup adds worker query/wait access to its process and query-only access to its primary token while retaining existing ACL entries and owner/protection state; failure prevents transport startup. Broker control remains SYSTEM/Administrators-only. Fresh-install status 1077 is accepted only for a stopped signer with no PID and clean remaining status metadata. Actual cross-account authentication, availability and installed custody remain incomplete; these source grants do not establish an operational installed signing path.
- Durable execution now owns worker startup, retry scheduling, wake/resume, dead-letter recovery mechanics, approval wait/resume wake effects, approval-linked proactive wakes, and durable-linked chat-turn stream resumption for mission-session Chat operator work.
- A durable child watcher's `attached` or `detached` state is presentation/attention truth only. `Continue in background` detaches the watcher without changing the child run, scheduling, policy, grants, approvals, waits, recovery, steering, inspection, or cancellation authority; reattach restores foreground attention. Canonical blockers remain visible in both the background rail and Chat status.
- A detached child that reaches an approval, user-input, recovery, or other attention blocker may dispatch an idempotent `durable.attention_required` event only through active operator-configured notification routing. Dispatch begins after the durable transition commits, and delivery failure is non-authoritative: it cannot roll back, advance, fail, or otherwise alter the run.
- Cowork/orchestration runs are durable-run backed. Each run allocates and leases its own git worktree and reads phase specs from it, but phase agents run as ordinary child Chat turns with the session's normal workspace scope, not inside that worktree. Wave `ownership` paths are checked for overlap when a plan is validated; they are not enforced on tool writes. `orchestration_runs.status`, `currentWaveId`, and `currentPhaseId` describe plan/operator position; `durableRunId`, `executionState`, `worktreePath`, `worktreeStatus`, and `worktreeBaseRef` describe execution truth. Terminal cleanup removes a registered worktree only after git, reading it through its registration, reports no staged, modified, untracked, or ignored files and the removal succeeds; an empty unregistered directory can also be removed. Otherwise the worktree is kept (run event `run.worktree_retained_dirty` or `run.worktree_retained_unverified`), its lease is released, and the orphan reaper leaves it in place until git reports it clean or an unregistered directory is empty.
- Approval-gated orchestration resume must re-enter the linked durable run. An approval action records resume intent on the orchestration record and leaves the run paused; durable worker execution remains the authority that applies the approval, runs the approved phase, and then advances. A phase marked `requiresApproval` (every phase in `hitl` mode) pauses before it runs, and approving it lets that phase execute. Plan limits are checked between phases, not during one.
- An orchestration phase runs as a child Chat turn on its own durable run. The parent durable run parks (`waiting`, orchestration `executionState: waiting_for_child`) until that child settles, so the durable worker can execute the child, and is then woken to read the child's canonical trace, output, and model usage. A child waiting on a tool approval keeps the parent parked; the approval is resolved in Chat. A child that stops for user input fails the phase. Cancelling the run, or failing its phase, also cancels the child turn if it has not finished. Phase cost is the child turn's recorded model usage; when any call reported no cost, the phase records `costUnreported: true` and plan cost limits may understate real spend.
- An orchestration run and its linked durable run end together, and the orchestration run never ends ahead of its durable run for an error. When the durable worker fails an orchestration workflow that threw, the orchestration run follows as soon as that failure commits; if an operator pause or cancel took the lease first, the run is left to that owner. When a durable run ends outside the orchestration lifecycle (an operator cancel through the durable API, a continuation gate, a dead letter, or a failure whose follow-up did not land), a reconciler on the durable worker's recovery pass settles the orchestration run to the durable outcome, with its error text redacted and bounded, and releases its worktree. If a durable run executes for an orchestration run that has already ended, it settles to that run's outcome without executing anything. Worktree allocation, queueing, and cancellation write the run with compare-and-set, so a concurrent cancel is never overwritten and a cancelled run's durable run is never resumed. A blocking `orchestration.run.before` hook fails the run, cancels its paused durable run, releases its worktree, and returns a conflict.
- Ownership durable runs are created paused before orchestration linkage. Recovery fails aged, unlinked created owners with compare-and-set, then cancels unused queued or paused ownership durables for failed or cancelled owners. A setup still within its grace period is left alone.
- External writeback sessions remain visible operator sessions. Integration operator write actions now record audit-only `external_writeback` evidence envelopes so the external side-effect intent and outcome are durable and inspectable. Local bridge writes, Activepieces triggers, Trello card creation, Notion page create and block append, GitHub issue create and comment, and Gmail send actions claim idempotency before crossing the external boundary and record replay outcome, replay-attempt, and manual retry posture evidence. Notion and GitHub writes claim idempotency but are not on the replay allowlist (Activepieces `trigger_webhook`, Gmail send, Trello card create and the local-bridge writes), so the worker neither resends nor reconciles them and an unknown outcome stays in manual review; their marker probes exist for a future reconcile-only path (Notion page create has no probe). Approved `communications.mail.send` and `communications.calendar.create` approvals execute once through approval effects; Gmail, SMTP and calendar sends claim idempotency on `comms_gmail_send`, `comms_smtp_send` and `comms_calendar_create` keyed `communications:<approvalId>`. A mail send whose delivery outcome is unknown leaves its draft `outcome_unknown`, which is never resent or promoted to sent automatically. A draft whose send request was interrupted after it was fenced but before its approval was recorded stays fenced until an operator releases it: after a grace period the release re-links a persisted send approval that names the draft or, only when none exists, returns the draft to `draft`, and both outcomes are audited. An SMTP send probes the host's guard-vetted addresses before the mutation boundary and moves to the next address only when a probe cannot connect; once the message is being sent there is no fallback. The external side-effect run ledger is populated by the shared runner and stores pre-boundary, started, completed, failed-before-boundary, and unknown-outcome states. Mission Control can start a replay-audit durable run from a ledger row so operators can inspect eligibility in Run Detail. The replay-safe worker and durable `external_side_effect.replay` workflow may retry failed-before-boundary or stale claimed-not-sent runs only when an allowlisted owning integration reconstructs the original safe payload; unknown post-boundary outcomes stay manual unless the owning integration supplies a provider probe that proves the effect landed, in which case the run is reconciled to completed without resending. The allowlist is Activepieces `trigger_webhook` (rebuilt from live config) plus Gmail send, Trello card create and the Apple Notes, Apple Reminders, Things 3 and Bear local-bridge writes (rebuilt from the run's encrypted replay record, refused on tamper, destination drift or a missing or replaced key); local-bridge reconciliation requires an operator-attested `idempotencyKeyEnforced` bridge. If no owning replay job is available, the durable workflow checkpoints skipped/manual-reconciliation reasons without sending an external request. Activepieces preserves safe workflow-run id/status/url evidence when the webhook returns it and surfaces that evidence in the external side-effect ledger as webhook-response-only status. Activepieces run-status checks are explicit operator read actions against a configured API base URL and token, not background polling or managed workflow execution. Workflow recipe Activepieces template export is a read-only planning artifact for operator import with structural validation evidence; native Activepieces import compatibility remains explicitly unverified, and the export is not an Activepieces flow creation, webhook trigger, or status poll.
- `protected-key-custody.ts` owns every key the Gateway creates to protect its own saved data: each Citadel's Vault key, the run receipt signing key, and the key shared by replay records and sealed Ward requests. The key store holds the only copy of a key; saved data records only a key fingerprint (`masterKeyId`, `keyId`, or the `evidence_receipt_signing_identity_v1` setting). A key is created only when the store confirms there is none, no saved data depends on another one, and the new key reads back. A failed read is an error, never a miss. Any other state is `PROTECTED_KEY_UNUSABLE` (503) with the problem `missing`, `changed`, `damaged`, `unreadable` or `not_saved`. `GET /api/v1/protected-keys/issues` reports the two installation-wide keys. `POST /api/v1/protected-keys/:key/start-over` is an operator's decision to give up replay records the present key cannot open, or to accept a new signing identity; it is refused while a sealed Ward approval is unsettled, and it never changes the key store. Each start-over, and each Vault reveal, is written to the audit log before it happens, without any value; if that record cannot be written, neither happens. A Vault value is sealed together with its Citadel and name, so a record moved to another place does not open. Only a Ward can create the approvals that Ward requests wait on.
- Legacy traces without durable linkage may still require compatibility reads or resume fallbacks for historical rows, but new mission-session LLM sends do not bypass durable ownership.
- Runs may be linked to sessions, turns, tasks, and approvals.
- The `durableKernelV1Enabled` feature flag gates durable-run APIs. The `replayOverridesV1Enabled` flag gates drafts of a replay with changed inputs; running such a replay is not implemented, so executing one is refused and Settings shows no switch for it.
- `unifiedComposerPaletteV1Enabled` is a Gateway-authored Mission Control projection gate. It changes only the Chat composer discovery surface: its client registry reads existing scoped APIs, caches source results per session, and degrades source failures independently. It does not create a second capability catalog, widen file/workspace access, or make inactive agents, candidates, proposals, or non-callable skills executable.
- `chatAsyncClarificationV1Enabled` (default: on) gates the optional `user_input.request` Chat tool. It is callable only in top-level interactive durable Chat, allows one unanswered question at a time (at most 16 per turn, each expiring after 15 minutes), and its answers enter the next model boundary as ordinary clarification context; they never create grants or approvals. An explicit `false` in config, `GOATCITADEL_FEATURE_CHAT_ASYNC_CLARIFICATION_V1_ENABLED`, or stored settings removes the tool from the callable catalog and model schema and makes the executor, issuance, and reply paths fail closed. Upgrade note: a flag save before this default changed persisted the whole resolved flag set, including `false` for this flag; that stored value is indistinguishable from a deliberate opt-out and is kept, so such installs enable the tool in Settings feature flags. Optional prompts are only issued and read on operator-bound durable Chat turns; scheduled, heartbeat, channel and orchestration-phase turns read an empty mailbox.
- `chatThinkingStreamV1Enabled` (on by default) gates `thinking_delta` stream chunks. While it is on (config, `GOATCITADEL_FEATURE_CHAT_THINKING_STREAM_V1_ENABLED`, stored settings, or the Cockpit's Settings › Models › Model reasoning in Chat switch, which saves through a change plan, can turn it off), Anthropic thinking and OpenAI-compatible `reasoning_content` deltas are forwarded per provider chunk, with a single end-of-pass chunk as the fallback when a pass streamed none. Classic Chat shows the text in a collapsible "Thinking…" disclosure that opens while the turn runs and collapses when it settles; the disclosure is not a live region, and the timeline's single live region announces "model is thinking" once per phase rather than per delta. The Cockpit keeps the disclosure shut above the answer, with the newest reasoning line as a preview that screen readers skip. The Gateway also saves each turn's reasoning on its trace (`chat_turn_traces.reasoning_text`, SQLite v272 / Postgres v221) when the turn commits its answer or parks for an approval or user input, appending what a resumed pass streams; the saved copy is secret-redacted and capped like the browser's (`capChatTurnReasoning`, 16,000 characters, newest kept). The thread API returns it as the turn's `thinking` and leaves it off the public trace, so a page reload still shows it. A turn that fails or is cancelled before either point keeps no saved reasoning, and turns from before the switch was on have none. Reasoning text is unreviewed model output, not an explanation of the answer or an authority record. #343 kept it off by default until the streaming-render performance re-test with a live reasoning model (PERF-01 in `docs/review/2026-10-cockpit-verification-gaps.md`) had been run. Since 2026-11-20 it is on by default like every shipped feature switch. On 2026-12-01 the owner decided to keep it on by default without waiting for that re-test, which has still not been run.
- One Gateway process runs several durable runs at once (`durable-run-lanes.ts`). Up to `durable.maxConcurrentChatTurns` Chat turns (default 4, 1 to 16) run side by side, and scheduled or delegated turns leave one of those places for a turn the operator starts. Chat follow-up work, deliveries, and all other background work each run one at a time in their own queue. Two runs for the same Chat session never overlap. The database claim and lease remain the execution authority; the process does not requeue a run it is still executing when that run's lease lapses.
- A Chat turn ends itself; there is no built-in limit on its total time. The worker ends one only after two hours or more without recorded activity, as a backstop for a turn that stopped responding; `durable.workflowTimeoutMs` (default 5 minutes) bounds every other workflow.
- "Check finished work" (`chatFinishedWorkCheckV1Enabled`, on by default; config, `GOATCITADEL_FEATURE_CHAT_FINISHED_WORK_CHECK_V1_ENABLED`, stored settings or Settings › Advanced › Features can turn it off) runs in `apps/gateway/src/services/chat-finished-work-check.ts` where the Chat runner accepts a final answer. It covers an operator's own message in a durable turn that ran a tool, when its words set a coding or source-based research task or are what Continue sends for something a reply left open. Quick web, Plan first, manual tools, evaluation runs, goal steps, scheduled, heartbeat, channel, helper and side-chat turns are not compared, and coding runs on a local model keep their own check. The facts come from the turn's `chat_tool_runs`: whether a passing check follows the last file change, failed checks, opened sources (search hits are none), files the person tells this reply to write, and calls that were refused, blocked, unfinished or uncertain. One model call without tools, to the provider and model that answered and through the ordinary usage, spending and cancellation path, lists the things asked for, names results for each and says whether the reply asks the person something; request, answer and results are untrusted data in it. The rules in `chat-finished-work-verdict.ts` only take a "shown" away: an unknown, failed or read-only result never shows a change, and a thing that is also about tests, lint, types or a build needs a passing last run after the last file change. A thing is `not_done` only when the comparison and a recorded result agree that it failed or was stopped; when the rules can't tell, it is `unconfirmed`. A thing the request doesn't mention or a statement the reply doesn't make is dropped, and only a close quote of the person's own words can be `open`, which is what the reply goes on with and what Continue asks for. The model goes on only with things that are open and safe to do, while a round brings a new result; there is no count or time limit of its own. A reply that asks the person something is over, and its open things are `waiting`. What the person sends during the comparison is answered in the same reply when its limits have room; otherwise it is recorded like every message that comes too late. The complete answer is saved with the record (`finishedWork.earlier`) before the comparison and before the shown text starts again, and the final text stays there until the message with it is saved. A later one takes its place when it speaks of every asked thing and file that the earlier one spoke of, and otherwise stands behind it, so no stop, wait, restart, limit or provider error in the further work loses it. A failed or unreadable comparison leaves the answer, and the Gateway's own findings are listed. The result is `trace.routing.finishedWork` in the existing trace JSON; older turns have none. It never changes how the turn ends: with a complete answer the turn is `completed`, also when something asked for failed or when the further work ended early. Stop and a restart end it as they end every reply, with that answer kept. This compares with recorded results and does not prove that the work is correct.
- The same switch covers one case after a restart, for the same operator messages but whatever they ask for. When the worker's takeover finds an interrupted reply whose tools all finished with known outcomes, with no answer text shown after the last of them, nothing waiting, delegated or uncertain, and no message sent to the reply meanwhile, it queues the run once more with `chatTurnControlV1.answersFromResults` in its metadata, in the transaction and against the run version it decided on (`apps/gateway/src/services/chat-finished-work-recovery.ts`). That attempt gets no tools and writes the answer from the recorded results. The claim is never given twice, and every other interrupted turn keeps the existing refusal to replay.

### Evolution Change Plan

Definition:
A durable, Gateway-owned lifecycle for an allowlisted persistent change to GoatCitadel configuration, connections, capabilities, improvements, remediation, or product source.

Authority:
- Contract shape: `packages/contracts/src/change-plan.ts`
- Persistence: `change_plans`, append-only `change_plan_events`, and immutable `change_plan_links`
- Orchestration owner: `apps/gateway/src/services/evolution-control-plane-service.ts`
- Frozen mutation inventory: `apps/gateway/src/services/evolution-control-plane-governance.ts`
- Detailed contract: [docs/EVOLUTION_CONTROL_PLANE.md](./EVOLUTION_CONTROL_PLANE.md)

Notes:
- One singleton Control Plane serves Chat, Settings, the Capabilities connector install and plugin install and uninstall, compatibility routes, startup reconciliation, and local observers. Mission Control never writes canonical owner state directly.
- The model-facing `change.request` tool creates only a bounded, secret-free plan. Confirmation, canonical approval, apply, activation, rollback, restart, and external-effect authority remain server-owned.
- Every transition uses revision CAS. Effectful actions additionally bind an action nonce, immutable form snapshot, target revision or hash, idempotency key, expiry, and one active target claim.
- Provider/channel credentials, OAuth values, and native paths use dedicated owner routes. Plans and model context retain only sanitized state and opaque owner links.
- Restart recovery inspects the linked low-level owner and reconciles observed state. It does not blindly replay an interrupted apply.
- Realtime Change Plan events are refresh signals. The plan, event, owner, approval, and artifact repositories remain canonical.
- Legacy Chat plan records are compatibility projections and are backfilled into the canonical owner. The `applied` state is compatibility-only for one window.

### Filesystem Write Authority

Definition:
The set of folders model-driven filesystem, artifact and browser-output tools may write to or delete in: the runtime write jail plus operator write roots.

Authority:
- Config: `toolPolicy.sandbox.writeJailRoots` (hand-edited runtime jail) and `toolPolicy.sandbox.operatorWriteRoots` (persisted through config generations)
- Runtime write protection: `toolPolicy.sandbox.runtimeWriteProtection`, derived at every config load from the runtime root and never persisted
- Validation: `packages/policy-engine/src/sandbox/write-root-safety.ts`
- Enforcement: `packages/policy-engine/src/sandbox/tool-write-gate.ts` (engine structural check and executor re-check); Gateway path scope in `apps/gateway/src/services/tool-path-session-scope.ts`
- Mutation: Settings and the `operator_write_root` / `tool_global_access` Change Plan operations (`apps/gateway/src/services/runtime-write-access-change.ts`)
- Detailed contract: [docs/FILESYSTEM_WRITE_AUTHORITY.md](./FILESYSTEM_WRITE_AUTHORITY.md)

Notes:
- Operator write roots widen only model-driven filesystem tools. Workbench, worktrees, memory exports and git tools keep the runtime jail.
- Delete-shaped operations need the folder's `allowDelete`; deleting a write root itself, or any folder that contains a protected runtime path, is refused.
- Without runtime write protection, operator roots are ignored (fail closed).
- Approvals do not mint path-scoped write grants; only the governed config owners above change write scope.
- A switched-off Files group (see Tool Groups) stops every model-driven `fs.*` call before these checks.

### Tool Groups

Definition:
Install-wide switches that stop the AI from using a group of built-in tools. Every built-in tool belongs to exactly one group. Core, which holds `mcp.invoke`, can never be switched off; MCP and mesh tools are never in a group.

Authority:
- Group map: `packages/contracts/src/tool-groups.ts` (`TOOL_GROUPS`)
- Config: `toolPolicy.tools.disabledGroups`, install-wide (a per-agent `disabledGroups` neither adds nor lifts a switch)
- Mutation: only the governed `tool_group_access` Settings change. Capabilities › Tools saves it through `PATCH /api/v1/settings`, which becomes a Change Plan when Change Plans are on, and `applyToolGroupChange` (`apps/gateway/src/services/settings-operator-write-access.ts`) applies it. The model-facing `change.request` does not offer it.
- Enforcement: the policy engine (`packages/policy-engine/src/engine.ts`, `evaluateAccessInternal`), right after the deny set
- Read model: `GET /api/v1/capabilities/tools` (`apps/gateway/src/services/capability-tools-service.ts`)

Notes:
- A switched-off group is deny-wins: it beats `tools.allow`, allow grants and a local operator override. Switching a group on removes only that switch and never lifts a deny from `tools.deny`, a permission profile, a Citadel Ward or a grant. A tool that is also denied reports `policy_deny`, since switching the group on would not run it.
- The switch stops the AI only. GatewayService's own deliveries (channel replies, the operator's own sends and Library actions) carry a process-local own-delivery marker (`packages/policy-engine/src/own-delivery.ts`) that skips this one check; deny rules, Wards and approvals still apply. An own call that asks first stays own once the operator approves it: the engine records the fact on the approval's `pending_action_registered` event and re-mints the marker when the approval runs.
- The engine reads the live config, so a save applies to the next call. Core, `mcp.invoke` and unknown ids in a hand-edited list are ignored, and a value that isn't a list switches nothing off.
- An installed plugin can also hold a group off, as its own deny-wins hold, without writing this switch (see Plugins).

### Obsidian vault connection

Definition:
The one Obsidian vault Chat may use: a folder on the computer the Gateway runs on, the folders in it that may be used, and whether notes may be added to.

Authority:
- State owner: the integration connection with catalog id `productivity.obsidian` (`apps/gateway/src/services/obsidian-connection.ts`). Its config holds `vaultPath`, `allowedFolders` (one per line; none means the whole vault) and `allowAdding`.
- Mutation: the connection's form under Capabilities › Connectors, or `PATCH /api/v1/integrations/obsidian/config`, which changes the same connection. Both refuse a vault folder that is missing, is a file, can't be read or holds neither notes nor an `.obsidian` folder, and a listed folder that is missing, hidden or outside the vault. A second connection can't hold another vault.
- Older settings: `obsidian_integration_v1`, which only the API could write, moves into the connection once, when the Gateway starts, and is then marked with `movedToConnection`. Its folder list moves with it, so settings that named no folder stay limited to `GoatCitadel`.
- Files: `obsidian-vault-files.ts` checks paths, reads and adds; `obsidian-vault-search.ts` searches.
- Tools: `obsidian.search`, `obsidian.read` and `obsidian.append` (`obsidian-tools.ts`), in the Documents tool group. The policy engine runs them through the Gateway's `runObsidianTool` hook.

Notes:
- The model is offered these tools only while the connection is on, holds a vault and is not hidden from the workspace. `obsidian.append` also needs `allowAdding`. Being offered a tool grants nothing: deny rules, tool-group switches, permission profiles, Citadel Wards and approvals still decide each call.
- Which note and what text a call means is settled before anyone reviews it, so what the approval shows is what runs. It shows the whole text, however long, with characters that nobody could see as codes, such as `[U+200B]`, and a password or key as `[REDACTED]`; the note gets the text as it was asked for. An approval message sent to a messaging app names the note but never quotes the text, so it has no Approve button. If another vault folder was set since, nothing is read or added; if the note to add to was renamed, moved or deleted, nothing is added. Chat says why.
- Every path is checked by its real path. A link or junction that leads out of the vault or out of the listed folders is refused, folders whose name starts with a dot are left out, and only `.md` files are opened.
- Adding opens the note in append mode, keeps its line breaks and leaves one blank line before the new text. Writes run one at a time. Each is claimed in the mutation idempotency store under its tool run, so the same call never adds twice. The external side-effect ledger doesn't record how a note write ended, so one whose outcome is unknown isn't listed for manual review: Chat says that it can't tell, names the note to check, refuses the same call from then on and asks before every later addition in that chat.
- Search reads the notes themselves each time, without an index. Every word has to match, and `notSearched` says what it couldn't look at.
- Results are untrusted content. Adding to a note asks each time, whatever approval mode or grant is on, once text from elsewhere can have reached the chat: an earlier reply or this one used a tool that can bring it in (a web page, a mail, a file or another note) or a model that searches the web itself, a helper agent worked for the chat, a file or source is attached, a message came in through a channel, or replies were copied from another chat. A helper agent's own additions always ask, and so do those in a chat too long to look through. Web and browser results carry no trust label, so `readCallSources` (`tool-call-sources.ts`) goes by what the chat's records hold, for replies that run on a remote worker too. It can't tell where text that the operator pastes came from, and it doesn't look at memory from other chats, guidance, installed skills or the spec file of an orchestration phase. Every use by a remote A2A agent asks too, and so does an addition by anyone else in the chat such an agent's request opened.
- Audit records, access decisions and operator hooks name the note, never its text or the words searched for. The chat and its approvals keep both.

### Skill State

Definition:
The install-wide switch on each loaded skill: on (`enabled`), paused (`sleep`, used only when named or confidently matched) or off (`disabled`, never callable).

Authority:
- State owner: `SkillStateService` (`apps/gateway/src/services/skill-state-service.ts`). Every change is a `skill.lifecycle` approval (HX-402); only the recovered `skill_lifecycle_apply` approval effect applies it.
- A `skill.lifecycle` approval's id is derived from the request and the state it starts from, so asking again hands back the same approval while it waits or once it is approved. After it is rejected (by the operator or by expiry) or edited, asking again makes a fresh approval whose binding names the declined one (`supersedesApprovalId`); an approval made before that field existed keeps its id.
- Mutation: `PATCH /api/v1/skills/by-id/state`, `/api/v1/skills/:skillId/state` and `/api/v1/skills/bulk-state`, Chat's `/skill` commands, and the Capabilities switch `POST /api/v1/capabilities/skills/state` (`apps/gateway/src/services/capability-skill-actions-service.ts`). Each asks the state owner for the approval.
- Read models: `GET /api/v1/capabilities/skills` (the Skills tab's list) and `GET /api/v1/capabilities/skills/detail` (one skill's details) from `apps/gateway/src/services/capability-skills-service.ts`; `GET /api/v1/capabilities/skills/usage` (chat turns that loaded each skill in the last 365 days) from `apps/gateway/src/services/capability-skill-usage-service.ts`

Notes:
- Only the Capabilities switch and the Capabilities skill install (a `skill_hub.lifecycle` approval, see Skill installs from Capabilities) follow the operator's `settingsApprovalSkipEnabled` opt-in, and each still creates the approval: when the skip applies it resolves that approval at once as the requesting operator, with a recorded note and an `operator_approval_skipped` approvals-audit event. Switching on, or pausing a skill that is off, skips only with the opt-in on; turning a skill off, or pausing one that is on, skips even with it off (the starting state is the one recorded on the approval); an install step skips only with the opt-in on; a `remote_hardened` install always asks. See [docs/EVOLUTION_CONTROL_PLANE.md](./EVOLUTION_CONTROL_PLANE.md).
- The Capabilities switch refuses before any approval exists, in plain words that name no skill: a pinned skill, a stale revision or another requester's identical request is a `409` whose `details.reason` is `pinned`, `stale` or `duplicate` (`CapabilitySkillStateRefusal`), the same change turned down many times in a row is a `409` (`STATE_CONFLICT`) with no `details.reason`, and a skill the state owner can't find is a `404`. The switch answers `declined` only when an approval ran out of time just as the skip approved it. The owner looks skills up among the install's loaded skills, so a workspace's self-authored skills are listed with `switchable: false`.
- Use counts come from the immutable chat turn capability profiles. `SkillListItem.usageCount` moves only on the resolve-activation route, so the Skills tab never shows it as uses.
- The Skills tab lists every skill loaded for the workspace whatever its skill choices, and marks the ones the choices leave out: `CapabilitySkillItem.leftOutOfWorkspace` is `true` for a skill missing from `WorkspaceTurnSkills.listSkills(workspaceId)`, the list Chat, scheduled turns and remote workers load from (see Workspace Skill Choices), and `false` for the rest, including every skill when nothing is chosen and the workspace's own self-authored skills. When the workspace's Citadel or choices can't be read, its turns use none of the installed skills, so every installed row is marked, as Chat behaves. When the list itself can't be read, no row carries the field and an issue line says so.
- A waiting skill change is listed in every workspace's Inbox, where it can be approved or denied; the Skills tab still approves it in place.

### Skill Tests

Definition:
A person's own tests of one skill in one workspace (Capabilities › Skills, "Test this skill"): what they would ask and what a good answer must mention, the latest result of each test, and the latest run.

Authority:
- State owner: `SkillTestService` (`apps/gateway/src/services/skill-tests/skill-test-service.ts`). One `system_settings` record per workspace and skill, keyed `skill-tests-v1:<hash>`, changed only with compare-and-set.
- Routes, operator only: `GET` and `PUT /api/v1/capabilities/skills/tests`, and `POST …/tests/run`, `…/tests/stop` and `…/tests/suggest` (`apps/gateway/src/routes/capability-skill-tests.ts`). A skill the workspace doesn't have is a `404`. Every refusal a person has to read is a `400` with its reason, including a save on an older `expectedVersion`.

Notes:
- A test is one model call through `LlmService` without tools, memory, history or other guidance. Its instructions come from the same code as a Chat turn's (`chat-skill-activation.ts` and `renderGovernedSkillInstructions`), plus one fixed sentence that says this is a test without tools. Suggesting tests is one more call, which reads the skill as text and saves nothing; its idempotency key is completed before the model is asked, so the same request never asks twice. At most two of these calls run at once, for all skills together. An answer is read as a stream, as in Chat. One that breaks off, or ends without the provider's word on why, is no answer.
- Before each test the skill has to be callable in the workspace. Before every call, a suggestion's too, the workspace's Citadel Wards for `model.chat.<providerId>` and the daily spending limit have to allow it. When something doesn't, no call is made: a run that can't reach the model at all is refused, and a single test gets a result without an answer that says why. Usage is recorded as the utility kinds `skill_test` and `skill_test_suggestions`.
- Code checks the answer, not a model: a test passes when the answer contains every item, ignoring case, white space, Unicode form, and the kind of quotes and dashes. The item may stand in the answer as it was typed, or as the answer reads once its Markdown is shown: without paired marks and escapes, and with a link's text in place of the link. Marks that belong to a name, like `_id` or `--force`, count. Answers are saved after secret redaction and are untrusted text.
- A result keeps the request, the items and the skill's tree hash it was made with, and says `changedSince` when the test or the skill's own files are different now, also when the files no longer match their recorded hash. A result never changes a skill's state, trust or lifecycle, and is not evidence for a promotion.
- A run goes on without the page. It holds a short lease that its process renews; a run whose process ended reads as `interrupted`, and its tests can be run again. A process that can't renew the lease before it ends stops the run's calls, because another process may start the same tests from then on. Removing a test ends its call, and the run goes on with the others. A run whose skill is gone ends by itself when the lease is next renewed. Calls that end this way, or because a person stopped the run, are recorded as `cancelled`.
- The older evaluation (`skill-evaluation-service.ts`, `/api/v1/skills/…/evaluations`) compares words in a skill's own text and asks no model. Its routes also accept a learned skill draft (`candidate-version:<id>`), but nothing in GoatCitadel calls them now, and approving a draft needs no evaluation.

### Skill installs from Capabilities

Definition:
Checking and installing a new skill from Capabilities › Skills: one of the packs that ship with GoatCitadel (`SHIPPED_SKILL_PACKS`), or a skill from a Git repository. It is the Skill Hub's own lifecycle, started from the Skills tab: the Skill Hub review, then `install_inactive` (installed, switched off), then `activate` (switched on). Each step is its own Skill Hub operation with its own `skill_hub.lifecycle` approval (HX-402: only the recovered approval effect applies it), and a skill is never callable before `activate` settles. No check, blocker or scan finding can be overridden from the tab.

Authority:
- Owners: the Skill Hub review (`apps/gateway/src/services/skill-hub-review-service.ts`) and its approval owner (`skill-hub-operator-service.ts`). The Capabilities actions are `CapabilitySkillActionsService.checkSource` and `.requestStep` (`capability-skill-actions-service.ts`); what an install shows is read by `capability-skill-install-projection.ts`, and Discover by `capability-skill-discover-service.ts` and `capability-skill-discover-projection.ts`. The cockpit derives none of it.
- `POST /api/v1/capabilities/skills/reviews` checks a source, `{ kind: "pack", packId }` or `{ kind: "git", sourceRef }`, with the workspace and an idempotency key. It answers `201` with the checked skill and where its install stands (`CapabilitySkillInstall`), or `200` when the same key hands back the same check. It asks for no approval and installs nothing.
- `GET /api/v1/capabilities/skills/installs` lists the installs between steps; `?snapshotId=` reads one check at any step.
- `POST /api/v1/capabilities/skills/operations` asks for one step, `install_inactive` or `activate`, of a check. It always asks the Skill Hub's approval owner, and the operator's skip may then resolve that approval (see [docs/EVOLUTION_CONTROL_PLANE.md](./EVOLUTION_CONTROL_PLANE.md)).
- `GET /api/v1/capabilities/skills/discover` lists what can be installed (below).
- The old Skill Hub routes (`/api/v1/skills/hub/*`) are unchanged and never skip.

Notes:
- `CapabilitySkillInstall.step` is read on the Gateway from the check and its two approvals, in this order: the check's own blocker codes make it `blocked`; a switch-on approval that waits is `waiting_switch_on`, one approved but not yet settled is `switching_on`, one that settled without applying (`blocked` or `manual_reconciliation`) is `failed`, and one that applied, or an active version of the skill, is `done` (with `installedSkillId`; the Installed list says whether it is on, paused or off by now); an install approval that waits is `waiting_install`, one approved but not settled is `installing`, and one that settled without applying is `failed`; an installed, still inactive skill is `installed_off`; an install the guard allows is `check_passed`; anything else is `blocked`, with the guard's codes, most often because the source is already installed. A declined or edited approval counts as never asked, so the install reads as the step before it, and the Skill Hub keeps only the newest approval of each kind for a check. Skill Hub approvals never expire.
- The installs list holds the installs between steps: every check whose step is not `check_passed`, `blocked` or `done`, newest first, so an install left between its two steps (or one that `failed`) is found again after a reload. It reads the workspace's newest 100 checks, so a long run of newer checks can push an older install out of it. With `snapshotId` it answers just that check at any step, or none. The response also carries `operatorApprovalSkip`, whether the operator's skip applies here (the setting on, and not a `remote_hardened` install).
- `CapabilitySkillInstall.blockers` keeps the check's codes as stored. `SKILL_HUB_BLOCKER_CODES` (contracts) names the ones with their own meaning: the review's five, every code a stored check can carry (the audit floor, the permission diff, version drift) and the install guard's `SOURCE_ALREADY_INSTALLED`, `CANDIDATE_ALREADY_EXISTS`, `RUNTIME_ALREADY_EXISTS` and, for a plugin's skill only (source provider `goatcitadel_plugin`), `BUNDLED_SKILL_NAME_TAKEN`. That last code refuses installing a plugin skill whose name a skill that ships with GoatCitadel already has. The bundled names are the `bundled:<name>` entries of the release's skill lock (`listBundledSkillLockEntries`), and names are compared after NFKC, trimming and lower-casing, so a re-cased name is refused too. It refuses only `install_inactive`: a plugin skill installed before the rule can still be switched on and revoked, and a Skills tab import of that name keeps its own rules. The install guard runs when a step is asked for (the check's answer and the approval it makes), not again when an approved step applies. So an install approval made before an upgrade that adds a skill rule, this one included, is not re-checked when it applies; every Skill Hub install guard works this way. `asksFor` is read from the check's permission envelope (tools, hosts, environment variable names, read and write paths, whether it includes scripts, and the programs it needs). No server path leaves the Gateway: a pack is named by its id, a Git source by its address, its host and the commit the check pinned, and a check whose source can't be named that way (another local folder, a hosted bundle) isn't listed here. A pack installed this way reads as built in.
- A refused source is a `422` from the reviews route, `SKILL_SOURCE_REFUSED`, with plain words and the review's own code as `details.reason` (`UNTRUSTED_GIT_HOST` when the Gateway itself refuses a Git address that isn't `https` on `github.com`, `gitlab.com`, `bitbucket.org` or `codeberg.org`; `SOURCE_REFUSED` when the source itself can't be read or isn't allowed). A step the guard doesn't allow is a `409` (`STATE_CONFLICT`) from the operations route, with `details.reason: "blocked"` and the codes in `details.blockers`; a check the workspace doesn't hold is a `404`. A reused approved approval is answered `approved` without being resolved again, and the route never answers `declined` or `unchanged`.
- A Skill Hub approval is linked to the workspace it was asked from, so it is not install-wide the way a `skill.lifecycle` approval is. The Skills tab shows each approval in place and does not send the operator to the Inbox.
- Discover goes online only for a search. With no term it answers the shipped packs and the curated listings, with no network call. With a term of 2 to 100 characters (trimmed, lower-cased) it also reads the AgentSkill and SkillsMP marketplaces. Their answer doesn't depend on the term, so one answer is kept for 10 minutes and ranked for each term, and `refresh=true` asks them again. An answer in which a marketplace was degraded or unavailable is returned, with that marketplace named in `unavailableProviders`, but never kept. It writes nothing and publishes no events, and when the installs read fails it still answers, without the installing marks.
- A marketplace listing keeps only `https` links on that marketplace's own host (`agentskill.sh` or `skillsmp.com`, `www.` allowed), checked on the parsed address and its first path segment; this is done where the listings are read, so the older `/api/v1/skills/sources` route gets the same links. Discover offers a `listingUrl` only when it is `https`.
- Each Discover item has a `state`. `installed`: an installed skill's recorded source matches it (a pack by its id; anything else by its address in lower case, host and path, with no `www.`, no `.git`, no query, fragment or trailing slash), or the source owner says so. `installing`: the workspace's installs list holds a check for the source, and the item carries `installSnapshotId`, the check "Continue" opens (the newest one that hasn't stopped, else the newest), so the cockpit never matches a source to a check itself. `available`: it can be checked and installed. `view_only`: it can only be looked at, and has no `install`.
- Only a shipped pack, or a listing the source owner marks installable whose address is `https` on one of those four Git sites and names a repository, carries an `install`. Today every curated and marketplace entry is review-only or not installable, so only the packs install from Discover; a skill from a Git repository installs through Import from Git. A curated listing for a service GoatCitadel integrates natively is left out of Discover (today, the ClawHub "GoG" listing).

### Plugins

Definition:
A plugin is a bundle of pieces that runs no code: skills, connectors from GoatCitadel's own list, tool-group holds, observe-only hooks and prompt packs, listed in its `goatcitadel-plugin.json` (`packages/contracts/src/plugins.ts`). The Gateway lists plugins, inspects a plugin source, and installs and uninstalls a plugin through `/api/v1/capabilities/plugins` and the routes below. Each install and each uninstall is one Change Plan (`plugin_install`, `plugin_uninstall`; see [docs/EVOLUTION_CONTROL_PLANE.md](./EVOLUTION_CONTROL_PLANE.md)). The cockpit's Capabilities › Plugins tab lists them and drives install and uninstall. A plugin's trust is `built_in` ("Built in") or `unverified` ("Unverified"); there is no Verified tier and no marketplace surface.

Authority:
- Sources and snapshots: `fetchPluginSource` (`apps/gateway/src/services/plugin-source-service.ts`) copies a built-in plugin (`<pluginId>` in the built-in plugins folder, `built-in-plugins-root.ts`: `<rootDir>/plugins` in a checkout or the Docker image; on a packaged install the release's own `app/templates/plugins`, which the Gateway never writes (installing or updating a release replaces it), and never the writable runtime root's `plugins`. When something points to a packaged install, `GOATCITADEL_APP_DIR` naming a folder that isn't a source checkout, or a release manifest in the Gateway's working folder, one of its two parents or the root folder, but no app folder passes the release-trust check's own rule (a `release-manifest.json` and the running Gateway's module, entry and Node runtime inside it), there is no built-in plugins folder: none is listed, the list's `issues` says "Built-in plugins can't be read on this install.", a built-in fetch is `BUILT_IN_NOT_FOUND`, and the server log says so once), a folder on this computer (refused on `remote_hardened`) or a Git repository on GitHub, GitLab, Bitbucket or Codeberg (fetched through `hardened-git.ts`, never checked out) into a temp copy under `<data>/plugins/tmp`. `PluginSnapshotStore` (`plugin-snapshot-store.ts`) hashes that copy and renames it into `<data>/plugins/snapshots/<treeSha256>`. A snapshot is content-addressed, written once and only read, and nothing in it runs. Every later read of the plugin is a read of that snapshot: the manifest from the snapshot folder itself, and a skill's folder or a prompt-pack file through `PluginSnapshotStore.resolve`, which answers only paths inside that snapshot. A Git plugin source admits an executable file (mode 100755) as a plain file written without its executable bit, since a plugin runs nothing; a link, submodule or other object is still refused. A skill imported from Git keeps the stricter rule.
- Store: `CapabilityPluginStore` (`capability-plugin-store.ts`) keeps one `system_settings` row, `capability_plugins_v1`. It holds a record per installed plugin (each piece, whether the plugin added it, and the state `installing`, `installed` or `uninstalling`), the newest 50 inspections that haven't expired, and the newest 100 uninstalled plugins (below). Every write is a compare-and-set of the whole row, retried when another writer saved in between, and a value the store doesn't recognise is refused rather than overwritten. `findPluginOwning` says which plugin added a piece.
- Inspection: `CapabilityPluginInspectionService` (`capability-plugin-inspection-service.ts`), wired to each piece's owner by `capability-plugins-composition.ts`. The routes reach it, the list, the detail and the store through `CapabilityPluginsRouteService` (`capability-plugins-route-service.ts`); a piece's state is read by `capability-plugin-detail.ts`.
- Install and uninstall: `CapabilityPluginActionsService` (`capability-plugin-actions-service.ts`) makes and confirms each plan. `PluginInstallChangePlanAdapter` (`plugin-install-change-plan-adapter.ts`) and `PluginUninstallChangePlanAdapter` (`plugin-uninstall-change-plan-adapter.ts`) apply it, each piece through its own owner. `capability-plugins-composition.ts` creates the one store instance and registers both adapters.
- Routes (`apps/gateway/src/routes/capability-plugins.ts`), operator only: `GET /api/v1/capabilities/plugins?workspaceId=` (60 a minute), `GET /api/v1/capabilities/plugins/detail?pluginId=&workspaceId=` (60 a minute), `POST /api/v1/capabilities/plugins/inspections` with `{ workspaceId, source }` (10 a minute), `GET /api/v1/capabilities/plugins/inspections/:inspectionId` (60 a minute), `POST /api/v1/capabilities/plugins/install` with `{ workspaceId, inspectionId, hookSecrets? }` (10 a minute) and `POST /api/v1/capabilities/plugins/uninstall` with `{ workspaceId, pluginId }` (10 a minute). Each `POST` takes an `Idempotency-Key` header, and a retried key gets the first answer.

Notes:
- Inspection installs nothing and asks for no approval. It fetches the source into a snapshot, reads the manifest with the extensions SDK's own `loadPluginManifest` (a bounded read that refuses a link), and checks each piece with its owner's normal check:
  - a skill through the Skill Hub review of its folder in the snapshot (see Skill installs from Capabilities), ready or blocked with the review's first blocker code; a path the snapshot store refuses (today, only for a copy that is no longer on this computer) is blocked (`PIECE_PATH_INVALID`) before any review;
  - a connector through the connector install's own template rule (`findInstallableConnectorTemplate`), where a connector already saved under the template's label is `already_there`, keeps its own setting for what asks first (its line says so, whatever the manifest's `asksFirst`, in the inspection and in the detail) and stays when the plugin is uninstalled, and `hosts` lists the template's hosts the network allowlist doesn't cover yet (`missingHosts`), the ones installing adds;
  - a tool group through `TOOL_GROUPS`, where Core and `mcp.invoke` are refused and a group the operator already switched off is `already_there`: installing doesn't hold it, so its line says it stays the operator's own switch (in the inspection and in the detail) rather than that it is off while the plugin is installed;
  - a hook through the hooks address rule (`parseHookWebhookUrl`, https only), a trigger GoatCitadel has, and a public host: the literal and every address a name resolves to (`assertHostResolvesPublic`, which the Git source check shares). The hooks allowlist isn't read; installing adds the host. Only a hook that passes names its host in `hosts`, and a check that breaks rather than refuses is a fault;
  - a prompt pack through the prompt-pack parser as a dry run, with the id `plugin-<pluginId>-<pieceId>` free. A pack that declares run variables is blocked while `typedRunVariablesV1Enabled` is off, which a plugin can't switch on. The parser's own words stay in the server log.
- A piece path the snapshot can't hold is refused with the manifest, as the preflight refuses it: the manifest and the snapshot store share one path rule, `isPortablePluginPath` (NFKC, no empty, `.` or `..` part, no backslash, `:` or control character, no part that ends in a dot or a space, no `.git` part and no Windows device name). A built-in plugin whose manifest names an id other than its folder's is refused too (`MANIFEST_INVALID` on `pluginId`), as the list leaves it out.
- An inspection is `installable` only with no manifest refusal and every piece `ready` or `already_there`. It is kept for 24 hours with the snapshot it read, so an install reads the same bytes.
- A plugin skill's check is recorded the way any Skill Hub check is: its review writes a Skill Hub snapshot record (source provider `goatcitadel_plugin`, source `plugin:<pluginId>/<pieceId>@<pin>`, never a folder) and the reviewed bundle under `<data>/skill-hub/artifacts`. It is keyed by the copy, the piece and the Gateway package's version (`plugin:<treeSha256>:<pieceId>@<gatewayVersion>`, in the inspection's workspace), so inspecting the same copy again on the same release replays that check rather than writing another, and a new release checks each skill once more. If the Gateway package's version can't be read, the key uses the fixed label `unversioned` and the server log says so; plugins and every other route still start. When that earlier check came out differently within a release (the review's own rules or output changed since), the review refuses the key as bound to other material; the skill is then checked once more under `plugin:<treeSha256>:<pieceId>@<gatewayVersion>:<inspectionId>` and the server log notes the piece and the copy. The earlier check stays as it is, and a second such refusal is a fault. The Skills tab doesn't show that record: its installs list names a source only as a pack or a Git address.
- The Claude Code skill dialect (`skill-hub-claude-code-dialect.ts`) is selected only for the skills of a Claude Code-format plugin (below). Every other plugin skill is reviewed under the native rule (frontmatter `name`, `description` and `metadata` with `version`, `tags`, `tools`, `requires` and `keywords` only; any other key is refused with `UNKNOWN_FRONTMATTER_DIMENSION`). The review takes it as `pluginSkill.dialect: "claude_code"`; only the plugin inspection builds a `pluginSkill` (a guard test holds that), and any other value is refused with "The plugin's skill format isn't one GoatCitadel knows.". With the dialect, SKILL.md's frontmatter is read against explicit lists:
  - Left out and recorded: `allowed-tools`, `argument-hint`, `license`, `compatibility`, `version`, `model`, `effort` and `when_to_use`, and under `metadata` `author`, `organization`, `date` and `abstract` beside GoatCitadel's own five. A top-level `version` is ignored; the declared version is still `metadata.version`.
  - Left out with a warning: `user-invocable`. Any value but `true` is recorded as widening, as ignoring it lets the operator start a skill its author hid from them; it never widens what the model may do.
  - Refused with `CLAUDE_CODE_SETTING_NOT_KEPT`, as leaving them out would loosen the skill or change where it runs: `disable-model-invocation`, `disallowed-tools`, `paths`, `hooks`, `context`, `agent` and `background`. A refused key answers before any other.
  - Anything else still fails closed with `UNKNOWN_FRONTMATTER_DIMENSION`: a key no list names, a `metadata` that isn't an object, or a `metadata` key no list names.

  After the frontmatter, the review refuses a dialect skill whose SKILL.md holds a Claude Code shell line anywhere in the file, code blocks included, with `SKILL_RUNS_SHELL_COMMANDS`: an inline `` !`command` `` anywhere (its body may span lines), or three or more backticks or tildes followed by `!`. The patterns lean wide, so a skill that only shows that syntax is refused too. Only SKILL.md is read for this, as it is the only file of a plugin skill put into the model's context; a skill reviewed without the dialect isn't scanned for these lines, as GoatCitadel never runs them. The review keeps the skill's exact bytes: no file is rewritten, renamed or normalized, and the left-out keys stay in the kept SKILL.md, where nothing in GoatCitadel reads them. A dialect review records `frontmatterDialect: "claude_code"` and `ignoredFrontmatterKeys` (sorted, `metadata.<key>` for metadata) in the check's provenance, and the finding codes `CLAUDE_CODE_DIALECT_APPLIED`, plus `CLAUDE_CODE_KEYS_IGNORED` when a key was left out and `CLAUDE_CODE_USER_INVOCABLE_WIDENED` when `user-invocable` widens. The review policy revision stays 1, and a native skill's review records what it did before. The inspection answers either refusal as a blocked skill with the review's code and its own line: `CLAUDE_CODE_SETTING_NOT_KEPT` "This skill uses a Claude Code setting that limits it, and GoatCitadel can't keep that limit.", `SKILL_RUNS_SHELL_COMMANDS` "This skill runs shell commands before it starts. GoatCitadel never runs them."; the review's own message is neither shown nor logged, only its code is kept. Claude Code's `shell` key, which picks the program for those lines, is no listed key, so it is refused as unknown.
- Claude Code format (experimental). `readSnapshotPluginManifest` (`plugin-snapshot-manifest.ts`) picks the manifest: `goatcitadel-plugin.json` always wins, and a plugin holding both is read as GoatCitadel's own, with nothing left out. Without it, a plain `.claude-plugin/plugin.json` is translated by `translateClaudeCodePlugin` (`claude-code-plugin-translator.ts`, `CLAUDE_CODE_TRANSLATOR_VERSION` 1); without either, the manifest is `MANIFEST_MISSING`. A built-in plugin is never translated. The translator only reads the snapshot (portable paths only, no links, each JSON file within the 64 KiB manifest limit) and writes the text of a GoatCitadel manifest, which goes through the same `parsePluginManifest`:
  - `name` must be a plugin id as written (else `CLAUDE_CODE_MANIFEST_INVALID`); `displayName` or `name` is the name; a description the schema refuses becomes "No description was provided."; a missing or unusable version becomes `content-<first 12 hex of the tree hash>`; `author` and an `https` `homepage` are kept when the schema takes them.
  - Pieces: each folder holding a `SKILL.md` under `skills/` or a path plugin.json's `skills` names, and each remote server in `.mcp.json` or plugin.json's `mcpServers` whose `https` address and transport exactly match a shipped connector template the Capabilities install can use (`claude-code-mcp-match.ts`), asking first for changes. Nothing from a server's entry is copied; its own sign-in settings are dropped, and the piece says so.
  - Left out, each with a plain reason in `ignored` (`CapabilityPluginIgnoredPart`: path, kind, label, reason): commands, subagents, hooks of every kind, output styles, language servers, monitors, `bin/` programs, settings, themes and workflows, a local (stdio) server or one that isn't matched, a second server for the same app, a top-level `SKILL.md`, `userConfig`, `dependencies` and every other plugin.json key. A path that points outside the plugin is left out and never read.
  - More than 32 pieces is `TOO_MANY_PIECES`, none is `NOTHING_TO_INSTALL`, and an unreadable plugin.json is `CLAUDE_CODE_MANIFEST_INVALID`. A refused translation is kept and answered like a refused manifest, with `sourceFormat: "claude_code"` and its `ignored` list.
  - The inspection records `sourceFormat: "claude_code"` and `claudeCode` (`translatorVersion`, the SHA-256 of plugin.json, and `coverage`: pieces, of pieces plus left-out parts that aren't plugin.json keys). Each skill is reviewed with the dialect above, and its piece's `warnings` say what behaves differently: settings that aren't kept, placeholders such as `$ARGUMENTS` passed as written, other files kept but never read, and instructions that mention left-out commands, connector tools, subagents or scripts (`claude-code-skill-warnings.ts`). A native plugin records no `sourceFormat`, which reads as GoatCitadel's own.
  - Trust is always Unverified, whatever marketplace the plugin came from.
  - Install translates the verified snapshot again, both when the install is asked for and when its plan binds and applies (`readSnapshotManifestParse`), with today's translator and connector catalog. A generated manifest whose hash differs from the checked one is the plain "This plugin changed since it was checked. Check it again."; nothing trusts a manifest kept from the inspection. The installed record keeps `sourceFormat: "claude_code"` and `claudeCode` (`StoredClaudeCodeImport`: the translator version, the plugin.json hash, the generated manifest text it installed, within the 64 KiB manifest limit, the left-out list and the coverage), and each piece's `warnings`. An inspection never keeps the text. The detail, the uninstall's labels and the uninstall scope's view of other plugins' kept connectors read an installed plugin's manifest through `readInstalledPluginManifest`: the record's kept text first, whose hash must still be the record's `manifestSha256`, else the snapshot. So a later release that changes the translator or the catalog doesn't change what an installed plugin reads. The list answers `sourceFormat`, and the detail `ignored`, `claudeCode` (without the text) and each piece's `warnings`. Uninstall is unchanged: skills are revoked, matched connectors are removed when the plugin owns them, and the hosts it allowed stay allowed.
  - The import is experimental. Mission Control's plugin panel reads "Claude Code format · Unverified" with a neutral Experimental label, says how many of the plugin's parts GoatCitadel can use (the Gateway's `coverage`), lists "What it leaves out" grouped by the `kind` the Gateway wrote (on a refused check too), and shows each piece's `warnings` under it; paths, the translator version and the plugin.json hash appear only in Technical details. The panel counts, groups by reason and decides nothing itself.
- Beyond those records, the snapshot (with its temp copy) and the inspection itself, inspecting writes nothing: no connector, hook, prompt pack, tool switch, network or hooks allowlist or approval changes, and nothing is written under `skills/`, the workspace folder or `config/`.
- Answers: `201` with the inspection (`CapabilityPluginInspection`). A source that can't be fetched answers that refusal's own status: `400` for an address, folder path or id GoatCitadel won't read (a Git host other than the four included), `403` for a folder on `remote_hardened`, `404` for a missing folder or built-in id, `413` past the size limits, `422` for a commit that can't be fetched, an unsafe tree or a host that isn't public, and `502` when the host's name can't be looked up (`HOST_NOT_FOUND`), or when Git fails or the host sends something other than what was asked for, such as a different commit (`GIT_FETCH_FAILED`). A refused manifest is a `422`. Each of these is `PLUGIN_REFUSED`, with plain words and the reason in `details.code` (`CapabilityPluginRefusal`); a refused manifest's inspection is kept, and `details.inspectionId` reads it back. A plugin that is already installed is a `409`. Any other fault (any other Skill Hub review conflict included) is a `503` ("Plugins can't be read right now."), with its detail in the server log only. No server path is ever sent.
- The `Idempotency-Key` names the attempt. The route is one of the idempotency plugin's canonical replay routes, and the kept inspection is found in that plugin's own scope for the key (the signed-in actor, or one shared scope without sign-in): the same key in the same scope with the same request gets the first answer again (the same `201` inspection, or the same refused-manifest `422`) from the kept inspection, with nothing fetched or checked; the key with another request is a `409`; and once that inspection is no longer kept (24 hours, or 50 newer ones) the retry is a `409` too. A source refusal keeps nothing, so its key can be tried again.
- The list is install-wide, and so is the detail. A plugin reads `uninstalling` while its record is, `install_not_finished` while its record is `installing` or any piece reads other than added or kept (a skill not switched on yet, say), and `installed` only once every piece reads added or kept. Each skill piece is read by its check's id, in the workspace the plugin was installed in; a check that can't be read reads as not finished, never as installed. `builtIn` lists every folder in the built-in plugins folder whose name is a plugin id, whose manifest names that same id, and that isn't installed (the first 64 by name), from the manifest alone: nothing is fetched or checked, and a folder whose manifest is missing, too large or refused is left out. Today it holds one plugin, Browser checks (`browser-checks`): the `playwright` connector template (Playwright Browser) with `asksFirst: "everything"`, then the `browser-qa` skill, whose tags place it in Coding. On a fresh install its inspection is installable, with the connector adding `registry.npmjs.org` to the network allowlist. Each installed plugin names the workspace it was installed in (`workspaceId`, where its uninstall, its skills' steps and its approvals belong) and its `sourceKind`. The list also answers `operatorApprovalSkip` (whether the operator's skip applies, by `allowsOperatorApprovalSkip`: never on `remote_hardened`, and off when the setting can't be read), `folderSourcesAllowed` (false on `remote_hardened`, the folder fetch's own rule) and `issues`, one plain line each when a workspace's skill checks can't be read (only that workspace's plugins then read as not finished), when reading the built-in plugins folder fails, and when the install has no built-in plugins folder it may read (above).
- The detail answers each piece with its state and a link to its own item, all written by the Gateway: `added`, `kept`, a skill's own step (`check_passed`, `waiting_for_approval` with `pendingApprovalId`, `installing`, `installed_off`), `removing`, `removed`, `failed`, or `unknown` when it can't be read, which is never read as added. Reading writes nothing and publishes no events; a plugin that isn't installed is a `404`. Beside the list item's fields it carries the author, the pin, the hash of the manifest it was installed from (`manifestSha256`), the install plan's id and when it was installed.
- Records: a plugin's record is `installing` from the moment its install starts applying until that plan has added every non-skill piece, then `installed` (an install that stops leaves it `installing`), and `uninstalling` from the moment its uninstall starts applying until the record is deleted. Each piece is `owned` (the install added it, and only it is removed by the uninstall) or kept (`owned: false`: it was already there, such as a connector already saved under the template's label or a group the operator had already switched off, and the uninstall leaves it). An owned piece names what it became (`ref`: a server, group, hook or prompt pack id); a skill piece names its Skill Hub check (`skillSnapshotId`). Any record, whatever its state, blocks a new install of the same plugin (`409`), so a failed install is uninstalled before it is installed again.
- Ownership: a plugin's pieces are read-only to every other editor. Each piece's own owner refuses with a `409` `PLUGIN_OWNED`, "From <plugin>. Uninstall it to remove this.", unless the plugin pass is given: the plugin's id and its install plan's id, which only the plugin's own install and uninstall send. The operator can still switch a plugin's skill, connector or hook on and off, and connect a connector and sign it in.
  - A connector the plugin added carries a `pluginOwner` stamp (`{ pluginId, name, installPlanId }`) on its saved record. Any edit other than switching it on or off, its approval setting included, and its removal are refused.
  - A hook carries no stamp: the hooks owner looks the hook's id up in the plugin records (see [docs/HOOKS.md](./HOOKS.md)).
  - A prompt pack's id is `plugin-<pluginId>-<pieceId>`. An import or a reset of such an id is refused; only the install's guarded create-if-absent writes one.
  - A skill's check (source provider `goatcitadel_plugin`) takes no Skill Hub step without the plugin's pass (below).
  - The Skills and Connectors lists mark a plugin's piece `fromPlugin`, and the Tools list marks a held group `heldOffBy`, with the plugin's id and name.
- Holds: an owned `tool_group_off` piece is the plugin's own deny-wins hold on that group. The holds are read from the plugin records (`pluginToolGroupHolds`) and handed to the policy engine (`ToolPolicyEngine.setPluginToolGroupHolds`) at startup and after every store write; a read that fails keeps the holds last read. Until a read has landed, the engine fails closed instead (`ToolPolicyEngine.setPluginToolGroupHoldsUnavailable`): every tool in a switchable group is denied, as if each group were held, with `plugin_tool_group_holds_unavailable` next to `tool_group_off`, and the reason says GoatCitadel can't read which tool groups plugins keep off. Core, MCP and mesh tools are untouched, and the operator's own switch still reads as theirs. Setting the holds, from any read that lands, ends it. A hold never writes `toolPolicy.tools.disabledGroups`, so the operator's own switch stays separate. A held group reads off in Settings and on the Tools tab (`RuntimeSettings.pluginToolGroupHolds`), and the policy's reason names the plugin. Switching a held group on is refused with the plugin's `409` before any plan or approval exists; switching it off is the operator's own switch, which stays after the hold is released. A hold lasts while the record names it, through `installing` and `uninstalling`, until the uninstall releases it. A group the operator had already switched off when the plugin was installed stays their switch and is no hold.
- Skills: the install plan lists each skill piece with its check and installs nothing of it. Each skill then follows its own Skill Hub steps, `install_inactive` and then `activate`, each with its own `skill_hub.lifecycle` approval (HX-402), through `POST /api/v1/capabilities/skills/operations` and the operator's skip, as any install from Capabilities does (see Skill installs from Capabilities). That route gives a plugin's check the plugin pass only while the plugin's record, in the same workspace, is `installing` or `installed` and lists that check; otherwise it is a `409` `PLUGIN_OWNED`, "This skill came with a plugin. Install the plugin to use it.". The route reads the record again once the step's approval exists: when the plugin was uninstalled, or began uninstalling, meanwhile, it declines that approval as the operator, with the note "Declined for you: the plugin this skill came with was being uninstalled when this step was asked for.", and answers the same `409`. The old Skill Hub routes refuse every step on a plugin's check.
- Install: `POST /api/v1/capabilities/plugins/install` makes every check before it stores a secret or makes a plan:
  - Change Plans must be on (`503` otherwise), and the workspace must exist (`404`).
  - The check must be kept and current (`404`), this workspace's and installable (`409`), and its snapshot's bytes and manifest unchanged (`409`).
  - An unverified plugin can't take the id of one that ships with GoatCitadel (`409` `PLUGIN_ID_RESERVED`), and the plugin must not be installed (`409`).
  - Every hook needs its own signing secret, and no other piece takes one (`400`). Each secret goes into the key store; the plan holds only its reference. An unusable key store is a `503`.

  Apply then reads every piece from the checked snapshot, never fetching it again, and saves each piece's `ref` right after its step. In order: the record (`installing`, every piece listed); the hosts, when there are any to add, in one revision-fenced settings write (the network allowlist gains the connector hosts it doesn't cover; the hooks allowlist gains a hook's host only when that list is non-empty and doesn't cover it); the connectors, each saved switched off with its `pluginOwner` stamp, set to "Reading is free" or, when the manifest asks, to ask first for everything; the tool-group holds; the hooks (observe-only, event details only, in the plan's workspace); and the prompt packs. The record then reads `installed`. The plan binds the hosts it lists, and apply adds no host it didn't list; the hosts write only adds, so when another settings save lands first it is made again, at most twice, on the newer settings; a plan is refused when a piece the check found already there is gone, or when the hosts it would allow don't all fit in its text; and when a settings save under way still refuses the write, the record is dropped too and the install says to try again in a moment. A step that fails leaves the record with what was added, and the summary says to uninstall the plugin and install it again.
- Uninstall: `POST /api/v1/capabilities/plugins/uninstall` refuses a plugin that isn't installed (`404`) or was installed in another workspace (`404`, "Uninstall it there."). It accepts every record state, as the plan removes only what is left. Apply writes `uninstalling` and the plan's id on the record, then removes owned pieces only, each through its owner with the plugin pass, in this order:
  1. Hooks: each hook is deleted, and its signing secret with it; then every signing secret the install stored that no hook in the workspace holds.
  2. Prompt packs: each pack is deleted with all its tests, runs, scores and benchmarks, in one transaction (`PromptPackRepository.deletePackCascade`). Its export file is removed first, unless another saved pack writes the same file.
  3. Tool-group holds: released in one record write. No setting is written.
  4. Connectors: each is disconnected and deleted. One that another installed plugin keeps is handed to the operator intact: only its stamp is cleared, so it keeps its connection, tools and approvals, and the plan says so. One whose stamp is already gone is the operator's, and is left as it is.
  5. Skills: below.

  Kept pieces, the operator's own switches and every host in either allowlist are never touched. Each removed piece is marked, so an uninstall run again goes on from where the last one stopped. The uninstall also removes what an interrupted install left that its record doesn't name: a saved connector stamped with this install, a hook that holds a signing secret this install stored (and, when the manifest can be read, sends to that piece's host), a stored secret no hook holds, and a prompt pack under the id the install gives it (see the known limits). A hook that holds such a secret but isn't one the install made stops the hooks step, keeps both, and says what to change in Hooks. When the last skill is settled the record is deleted, with its kept inspections, and its tombstone is written in the same write.
- An uninstall's skills: a switched-on skill is revoked. The uninstall asks Skill Hub's owner for the check's `revoke` approval with the plugin pass, and the Skills tab's service resolves it as the operator at once (see [docs/EVOLUTION_CONTROL_PLANE.md](./EVOLUTION_CONTROL_PLANE.md)), except on `remote_hardened`, where it waits for its own approval. A skill counts as removed only once its check reads revoked. One that was installed and never switched on is left installed and inert (its candidate stays, with no runtime record and no folder) until the operator removes it from a new check of the plugin (the removal below), and one never installed is settled. A revoked skill stays installed and unusable until the operator removes it in Capabilities › Skills (the removal below). While a skill's revoke waits, is still being applied, or the skill's own step still waits or applies, the record stays `uninstalling`: the uninstall answers `waiting` and its summary says what is left. Uninstalling again goes on from there, and never asks for a second revoke while the first still waits or is being applied. The uninstall never declines a skill's own waiting step.
- The tombstone: `CapabilityPluginStore.remove` keeps `{ pluginId, name, skillIds, removedAt }` for the newest 100 uninstalled plugins (`MAX_REMOVED_PLUGINS`). The Capabilities Skills list marks a skill one of them names, once the AI can't use it, with `removedWithPlugin: { name }`, for the words "Removed with <plugin>", and sends `switchable: false` for it, so the Skills tab offers it no switch. A revoked one also carries `removable: true`, which the Skills panel reads for its **Remove skill** button.
- Reinstall: inspecting the plugin again after an uninstall reads each skill's check by its id. A plugin skill named like a bundled GoatCitadel skill is blocked with "GoatCitadel already has a built-in skill with this name." That is checked first, so it is the line even for a skill of that name an earlier install of the plugin added before the rule, rather than "A skill with this name is already installed.". Past that, a skill of the same name that is installed and not revoked blocks it with "A skill with this name is already installed."; otherwise a source that is already installed, or a revoked skill of that name, blocks it with "This skill was left behind by an earlier install. Remove it in Capabilities › Skills, then check the plugin again." (a left-over skill that was installed and never switched on has no row in Skills, so it reads "This skill was left behind by an earlier install and was never switched on. Remove it here, then this plugin can be installed.", and its check carries `removableSkillId`, which the plugin panel reads for its **Remove skill** button beside that line; that is offered only when the removal request's own rule would accept it, and otherwise the line reads "This skill was left behind by an earlier install and was never switched on." followed by why GoatCitadel can't remove it from here, with no button); a check that can't be read blocks it with "GoatCitadel can't check this skill.". A blocked skill makes the inspection not installable, so a plugin whose skill was installed can't be installed again until that skill is removed (in Capabilities › Skills, or from the plugin's check for one never switched on).
- A skill's removal: `POST /api/v1/capabilities/skills/removals` (`{ workspaceId, skillId }`) asks Skill Hub's approval owner for a `remove` step on the check the skill's runtime record names, with the same `skill_hub.lifecycle` approval (risk `danger`, so the two-step review stays) and no operator skip: whatever the operator's setting or the deployment profile, a removal waits for the operator's approval. It is refused with a `409` before any approval for a skill that is not a revoked Skill Hub install a plugin uninstall left behind (`not_removable`), one added in another workspace (`other_workspace`), and one an installed plugin still lists (`PLUGIN_OWNED`); a plugin skill whose plugin was uninstalled passes that plugin's id as its pass. Skill Hub's guard allows the step only for a revoked runtime record that names this check, whose candidate versions are all revoked. Only the approved intent's effect removes anything: it re-checks that, and refuses (`blocked`) an intent whose candidate lineage already has an applied removal, then moves the skill's folder in the runtime skills root aside only when it still matches the check's files (a folder that doesn't, or a link, is left alone and the step settles `manual_reconciliation`; when the folder is already gone, a staging or recovery folder of an earlier, unfinished operation that holds exactly the check's files is taken over instead), reloads skills so the skill leaves the loaded list (nothing that lists `skills/extra` reads `.skill-hub-*` scratch folders, and each one skipped is logged at debug level by its folder name only, the reload that started last decides the loaded list, and nothing writes a record, a skill state or a runtime fence for an imported skill with no record whose folder is gone), deletes the `skill_lifecycle` row, the `runtime_skill` revision fence and the skill's saved state (its `skill_state` row with on, paused or off and its note, its entry in the skill metadata setting with pinned and its stored counter, and its curator idle-archive snapshot; the uses Capabilities › Skills shows are read from Chat history and still count after a reinstall under the same id) in the same transaction as its settlement, and then deletes the moved folder and reloads skills again. A cleanup that fails after the settlement is recorded once as a Journey event and retried. While such a removal's staging or recovery folder is still there, the health summary (`GET /api/v1/observe/health`) carries `skillRemovalCleanup: { leftFolders }` (one install-wide Journey read of the recorded failures, then a read-only look at each one's folders, never creating the skills folder; kept for a minute, or until a removal's cleanup runs or fails; one scan at a time, shared by callers that come while it runs; left out when it can't be read within 2 seconds, and a failing scan is logged at warn once per run of failures), and System › Health lists one "Removed skill cleanup" check that needs a look; it clears as soon as the folders are gone. The Skills panel reads a removal's outcome by the approval it tracks, `GET /api/v1/capabilities/skills/removals/:approvalId?workspaceId=`, which answers that approval's status and, once the effect has settled, the settlement of that approval's own operation (disposition, reason code, and how many temporary folders it left); any other approval is a `404`. When an applied removal left temporary folders it couldn't confirm were its own, the skill's panel says how many once the skill has left the list. The check, its artifact, every approval, intent, settlement, evidence envelope and Journey event, and the revoked candidate rows and their fence stay. A later install of the same source starts lineage generation n+1, with candidate and version ids that append `-r<n>` to the earlier ones. A lineage never switched on (no runtime record) is removed the same way, asked for by its skill id, and only under one rule the removal request, the plugin check and Skill Hub's guard share: the name is not a bundled one; the skill has no record; exactly one of its lineages was never removed, and the request binds that lineage's candidate and its newest version's check; that check came with a plugin that is uninstalled now (no record of it in any state) and whose uninstall tombstone names the skill; and every version is a candidate or revoked. The intent expects the runtime record absent (the intents CHECK lets a `remove` expect it absent, as `install_inactive` and `activate` already could; a `revoke` and the update and rollback steps still need it present). The effect re-checks under the plugin store's lock: the same plugin binding, no runtime record (checked before the revisions, `runtime_record_present`), the lineage not already removed and at most 100 versions, no version ever switched on (`version_switched_on`), and nothing at the skill's folder, read without creating the skills folder (`runtime_folder_present`, or `skills_folder_unreadable` when it can't be read); any of them settles `blocked` with nothing changed. Its commit advances the candidate's revision fence, so every older step on that lineage is stale, and settles `applied`, which marks the lineage removed. No step but a removal applies to a lineage marked removed (`lineage_removed`), so an activation asked for before the removal can never make it callable. Nothing is deleted: candidate rows, bundles, the check, approvals, intents, settlements, evidence and Journey events stay.
- Known limits:
  - With the operator's skip off (the default), uninstalling a plugin with a switched-on skill takes two passes. The approved uninstall runs inside the approval worker, where the revoke's own work runs only afterwards, so the record stays `uninstalling` with "The skill <x> is being removed. Once it's off, uninstall <plugin> again to finish.". Uninstall again, and approve again, once the skill is off; the cockpit's plugin panel offers "Finish uninstalling" for this and never starts the second pass by itself. With the skip on, the request waits up to about 10 seconds for the revoke to take effect, and asks for the same second pass if it hasn't.
  - Hooks carry no owner stamp. The record lists a plugin's hook by its id, and a hook an interrupted install made before its record named it is recognised by the signing-secret reference minted for that install (and its host, when the manifest can be read).
  - An uninstall that can't decide stays `uninstalling` and says so. For a plugin with hooks, when the hooks list or the install plan can't be read, or the workspace has 1,000 or more hooks, it removes nothing: "Couldn't tell whether its hooks still use the signing secrets it stored, so they were kept.". For a plugin with a connector to remove, when another installed plugin that kept a connector has a manifest that can't be read, it removes no connector. Uninstalling again once they can be read goes on from there.
  - Prompt-pack export file names can collide for similar plugins' packs. The uninstall keeps a file another saved pack also writes, and keeps every export file when 1,000 or more packs are saved.
  - A skill's own waiting step is found through the paged read of waiting approvals, 200 a page and at most 25 pages. With more waiting approvals than that, the read fails and the uninstall stops at its skills.
  - A prompt pack an install created in the moment before its record named it (a crash, or a record write that failed right then) is found by the uninstall under the id the install gives it (`plugin-<pluginId>-<pieceId>`), and deleted only when its source label is `Plugin <name>` and no other plugin's record lists that id, because two plugins' ids can make the same pack id. A pack that fails either test is left as it is.
  - If the plugin records can't be read at startup (after two retries), startup goes on with every tool in a switchable group kept off (see Holds), and the failure is logged as an error. The records are read again in the background, after 5 s, 15 s and then every minute, until a read lands or the Gateway closes; a store write whose read lands ends it too. Each background read that fails is logged. While it lasts, Settings and the Tools tab still read a group no plugin is known to hold as on, though its tools are denied; the Tools list adds one issue line that says so.
  - The cockpit's install panel follows a plugin's own plan only in the app session that confirmed it. Reloaded while that plan's approval still waits, the panel shows the check as ready to install again, and the approval waits in Inbox until it expires (15 minutes after the plan was made). Installing again makes a second plan; the first to apply wins, and the other stops at its record step. Once the plan has applied, the plugin's record is there, and the plugin's address carries the install on after a reload.
  - Prompt packs carry no plugin mark in their list, so their tab shows no "From <plugin>" and keeps Reset and Delete; pressing either on a plugin's pack shows GoatCitadel's refusal, "From <plugin>. Uninstall it to remove this.". The hooks list does name the plugin: its answers look each hook up in the plugin records (when those can't be read, the hooks are listed without a name), and the cockpit's Hooks page then offers only the switch. The Classic Hooks page doesn't show the name and keeps Delete, with the same refusal. The plugin's own panel links to both.

### Chat Workspace Exploration and Delegated Scope

Definition:
A single persisted Chat delegation specialized for read-only exploration of the current server-owned filesystem scope.

Authority:
- Public report and scope-candidate contracts: `packages/contracts/src/chat.ts` and `packages/contracts/src/agentic-runtime.ts`
- Delegation/profile owner: `apps/gateway/src/services/chat-delegation-service.ts`
- Scope candidate, enforcement, and approval-request owner: `apps/gateway/src/services/delegated-work-result-service.ts`
- Canonical run/step state: `chat_delegation_runs` and `chat_delegation_steps`

Notes:
- `Explore workspace` creates exactly one sequential `workspace-explorer` child. Its server-owned permission profile admits only `fs.read`, `fs.list`, `fs.stat`, `file.read_range`, `file.find`, `code.search`, `code.search_files`, and `submit_work_result`; write, shell, Git, browser, network, MCP, notification, memory/retrieval, and further delegation paths are unavailable.
- The explorer report is derived from persisted delegation truth and contains the answer, evidence references, approved searched paths and scope hashes, partial-result state, and explicit gaps. Secret projection removes delegated host roots and resolved host paths.
- Additional scope is available only for active `workspace-explorer` or `coder` steps. Chat receives opaque IDs for bounded, server-discovered eligible paths; it cannot submit an arbitrary path. Selected IDs re-enter `submit_work_result` as the existing scope-expansion approval wait.
- Approval application rechecks the exact step, approval, dispatch generation, and prior scope hash. Approval expands only that step's server-owned approved paths, computes a new scope hash, and resumes through durable execution; rejection, expiry, or stale binding retains the prior scope and fails closed.

### Workspace Skill Choices

Definition:
Which installed skills a workspace's turns may load or call. A Citadel and each of its workspaces can choose skills. A workspace that has not chosen inherits its Citadel's choice, a workspace's choice only narrows its Citadel's, and with no choice at either level every installed skill counts as chosen (`"ALL"`).

Authority:
- Selection: `capability_scope` assignments with `resourceType: "skill"` (`packages/storage/src/capability-scope-repo.ts`), changed through `apps/gateway/src/routes/capability-scope-routes.ts`
- Resolution: `resolveWorkspaceSkillChoices` in `apps/gateway/src/services/workspace-turn-skills.ts`, over `CapabilityScopeResolver.resolveSkills`. `CapabilityScopeRouteService.resolveEffectiveSkills` (the skill list and catalog routes) uses the same function.
- Turn-time reads: `WorkspaceTurnSkills` in the same file. Chat and scheduled turns read every skill through it: the capability profile freeze, skill selection, activated and admitted skill instructions, feature and mesh admission, `capability.discover` and skill reads, the base prompt's skill index and the runner's live callable check. Remote workers revalidate against it too.

Notes:
- A skill the choices leave out is never auto-loaded, selected (even by name), readable through skill discovery or callable in that workspace's turns. A turn frozen before the choice changed is checked against the current callable set before dispatch and fails closed.
- A workspace's own approved self-authored skills (`extra:reviewed-*`, loaded only in the workspace that captured them) always count as chosen: no selection can name them, and approving one was already a choice for that workspace. `CapabilitySystemService.listSkills` adds them after the choice filter, so the scoped catalog route lists them too. Their own switch and lifecycle, including revocation, still apply.
- The choices narrow what lifecycle, each skill's install-wide switch, deny-wins policy and approvals already allow; they never widen it.
- Reads without a workspace stay install-wide: the operator's `POST /api/v1/skills/resolve-activation`, Library and the skill management views. The base prompt's skill index reads the turn's workspace: its chosen skills plus its own approved self-authored ones, which come first. Up to ten of its twenty places are kept for installed skills. A skill that switched on by itself is left out of the index, skill loading and discovery unless the session is the operator's private chat or a schedule.
- A fault reading the workspace's Citadel or its choices leaves no installed skill chosen. `reportCapabilityScopeFault` logs it and records a `capability_scope.read_failed` diagnostic carrying the error's name only. A fault listing integrations or MCP servers never hides a skill. `GOATCITADEL_CAPABILITY_SCOPING_DISABLED` switches the choices off, so every skill counts as chosen.

### Chat Trusted Automatic Fan-Out

Definition:
A default-disabled, Chat-native durable aggregate for up to three independently delegated child tasks. It is not a second orchestration runtime or a separate Cowork surface.

Authority:
- Grant and policy contract: `packages/contracts/src/autonomy.ts` and `packages/contracts/src/chat-fanout.ts`
- Canonical aggregate state: `chat_fanout_invocations`
- Canonical child run/step state: `chat_delegation_runs`, `chat_delegation_steps`, and durable child watchers
- Admission, freeze, cancellation, and recovery owner: `apps/gateway/src/services/chat-durable-fanout-service.ts`

Notes:
- The feature is gated by `durableChatFanoutV1Enabled`, which is on by default. With the gate turned off, automatic fan-out fails closed and does not fall back to the historical in-memory automatic path.
- Admission requires both the Chat autonomy selection `auto_when_useful` and one active, expiring, exact-project `subagent_fanout` grant in the same workspace. The grant is Chat-only, carries an explicit child-activation limit and budget ceiling, and can be revoked immediately. A legacy, wildcard-workspace, or projectless grant cannot authorize this kind.
- Before any child starts, the Gateway atomically reserves all requested child activations and the conservative aggregate cost ceiling. The maximum is three children. Insufficient quota or budget rejects the whole aggregate; a durable reservation ID makes duplicate tool delivery/recovery idempotent.
- The parent durable Chat run waits on the canonical fan-out invocation. Each child retains the existing frozen policy/capability context, per-child limits, approvals, effects, and non-recursive delegation boundary. The parent wakes only after child terminal state/result materialization reaches canonical delegation storage; synthesis uses only committed child output plus explicit failure or approval truth.
- A changed session project, archived project, project binding, expiry, revocation, changed frozen grant binding, or policy block prevents later dispatch/recovery. Parent cancellation or grant revocation requests durable child cancellation and leaves unresolved effect posture explicit; it never retries ambiguous effects.
- Chat exposes only inspect, continue-in-background, and **Stop aggregate** controls, plus **Stop** for one background helper. Stop is session-bound and cancels the canonical aggregate plus its active durable children, or the one child; it does not expose per-child retry or manual rewiring.
- With `background: true` the parent turn does not wait: the tool returns `started` and the turn ends while the children work. The same admission, grant, limits and approvals apply. `chat_background_helpers` records which invocations run this way and whether their results were posted; a chat has at most one group whose results are still to come. After the parent run ended, `apps/gateway/src/services/chat-background-helpers-service.ts` posts the children's own committed outputs, failures and stops as one assistant message, side by side, with no model-written synthesis. The post and its delivery mark commit together, wait while the chat has an active turn or is archived, and resume from storage after a restart. If the parent turn fails, is cancelled or is undone, or the chat is archived or deleted, its helpers are stopped; an undone turn or a deleted chat gets no message. Later turns on the same branch read the message as a report, not as instructions.
- **Compact now** in Chat stores an operator request bound to the exact older turns and their content. History builds on that branch honour it across models. A request that relies on smaller local groups or the shorter local tail has a separate dimension hash and waits for a local route with a known context window. Neither kind shortens protected turns, changes the transcript, or bypasses a tripped compaction breaker.
- For each new local compaction window, the Gateway checks completed turns in the background. It looks for corrections, fixes, causes of mistakes and repeatable procedures in the operator's own words. It skips turns with memory off, requires an active private chat and checks the source against the stored message. Corrections get first consideration within the existing limit of five proposals per window. The review keeps a short excerpt, references to the turn and message, and hashes of the message and window. Approving a workflow requires the reviewed version and a fresh check of the source and memory policy. The approved workflow becomes eligible for scoped recall in future chats. Compaction never runs an extra model call or activates a skill.
- Compaction receives a bounded secret-free agentic state capsule. It preserves active parent tail, child/approval waits, capability/grant hashes, committed-result references, and citations; it does not promote child output into memory or treat stale grant authority as current.
- The two-host remote-worker promotion remains a separate parity milestone. This Chat aggregate does not claim remote-worker runtime parity.

### Chat Work in Progress

Definition:
Short-lived records of what the running Chat turns of a workspace search for and which files they change. Two chats can then share one search, and each can tell the operator what the other is doing. The records are not a lock, a queue or an approval, and nothing waits for permission from them.

Authority:
- Records: `chat_work_claims` (SQLite 299 / PostgreSQL 253) through `packages/storage/src/chat-work-claim-repo.ts`
- Reporting, after a call is admitted and before its tool runs: `packages/policy-engine/src/tool-executor/chat-work-hooks.ts`
- Sharing, notes and the read: `apps/gateway/src/services/chat-work-coordination-service.ts`
- Read contract: `packages/contracts/src/chat-work-coordination.ts`, served at `GET /api/v1/chat/sessions/:sessionId/work-coordination`

Notes:
- Whether a record counts is read from its owners each time, so there is nothing to renew or expire. Its durable run must be running under a live lease, and its chat must be an active mission chat that the chat list shows. A turn that ended, was stopped, or waits for an approval or an answer stops counting at once. Archiving a chat also deletes its records in the same transaction, and unarchiving brings none back.
- A search record names the lease it was made under. After another worker takes the turn over, the old worker can neither answer nor keep that search, and it can only remove its own record.
- Shared search: a `browser.search` call through the official providers (Brave or Parallel), under a standing permission that no call uses up, joins an identical search that another chat in the workspace is running. Identical means the same query, mode, providers, result limit and freshness. The chat waits inside its own tool call, so its durable run, call identity, clock and limits stay as they are and the call gets exactly one result.
- The wait ends with the other chat's answer when every provider that was asked answered. A provider without a key is never asked, so it doesn't count. The wait also ends when that search fails, when the other chat stops counting (noticed within half a second), when the waiting turn is stopped, and after 15 seconds, the longest an official search can take. Without an answer the chat searches for itself; when several chats waited, one of them searches and the others wait for it. The permission and the provider hosts are checked again after any wait. An answer is handed over only while the waiting chat has a key for each provider that gave it; otherwise that chat searches for itself.
- Answers pass between chats in the memory of one Gateway process and are never stored. A finished search is not reused by a later one, and two Gateways that share a PostgreSQL database each search for themselves.
- File and topic records: `documents.create`, `presentations.create`, `artifacts.create`, `fs.write`, `fs.patch`, `fs.copy`, `fs.move` and `fs.delete` record a hash of the resolved path of each file they are about to make or change, and the file's name. So do `browser.screenshot` and `browser.interact` when the call says where to save. The shipped rules deny the `fs.*` tools, so those count only once the operator allows them (Settings › Safety › Errands and files). `project.files.save` and `project.files.delete` record a hash of the project and the file's name in it, so the same name in another project, or on disk, is another file. `browser.search` records a hash of the query's words.
- Notices: while two running chats have the same file or topic record, each chat's Cockpit transcript says so and links to the other chat. It names a shared file when the name is safe to show, and never the topic. Only a chat that waits for another chat's search says that it waits; the chat that runs the search isn't told. This never blocks, delays or changes a call and adds nothing to what the model reads. Only a shared answer says so, in its warnings: "This answer came from the same search in another chat."
- The read returns the other chat's ID and title, the kind of overlap and the file's name, never a folder, query or result. Secrets in the title are hidden as they are in the chat list. The Cockpit asks every two seconds, and only while the newest reply is being made. Queries that look private or hold a secret are neither recorded nor shared.
- Not covered: helper, side, scheduled, hidden and channel chats; files that change in any other way, such as through shell commands, Code Mode, git, a desktop errand or an MCP server; edits that a chat only proposes (`document.propose_patch`); and a folder that is moved or deleted as a whole, with the files in it. Not even such a folder's name is recorded. The search with which Chat itself starts a web turn is recorded as a topic but never shared.
- Trouble with these records is logged and never fails a call. A search that can't be checked within 300 milliseconds goes ahead on its own.

### Chat Tool Effect Truth

Optional OpenCode CLI delegation remains a `shell.exec` invocation within the
canonical Chat turn. Its bounded `externalAgent` result is a derived projection
of redacted external JSONL, retained when raw output is virtualized into an
artifact. Agent session IDs, tool steps, and reported file diffs are external
evidence, never Gateway run identities, approval effects, or verified file
receipts. The shell exit code and Chat lifecycle remain separate from the
agent's claimed completion. See [OpenCode integration](./OPENCODE_INTEGRATION.md).

Chat planning freezes a server-authored `effectPotential` of `none` or `unknown`, one secret-safe binding for every enabled `tool.call.before`, `tool.call.after`, `tool.call.error`, and `after_tool_call` hook, and the built-in runtime-owner binding into the immutable capability profile (a stored `plugin` owner is read from old records only and never matches). `chat_tool_runs` owns recovery `effectDisposition` plus operator-facing `effectOutcomeKind`/`effectEvidence`; the runner durably crosses an auxiliary-effect fence immediately before hook delivery/materialization and a separate main-executor fence immediately before the admitted built-in, MCP, or browser-fallback owner. This separation preserves a legitimate approval reached after a hook as `approval_wait_after_auxiliary_dispatch` while suppressing an approval reported only after the main executor crossed its boundary. Only a proven pre-dispatch block, approval wait, skip, reuse, or trusted built-in safe read may settle `none`; opaque legacy invokers, hook or owner drift, browser/shell/MCP/plugin/remote/mutating paths, interruption after either effect boundary, approval-resume execution, and post-dispatch output rejection remain `unknown`/`uncertain`, carry inspect-before-retry guidance, and are never automatically replayed. A `concrete` outcome requires a typed out-of-band receipt whose Chat tool-run, tool, scope, and idempotency correlation exactly match a completed canonical owner; result payload IDs are never evidence. Chat tool cards, expanded trace detail, ordinary decision traces, and trusted Ops Run Detail project the same fields but withhold raw receipt IDs until a dedicated server-verified owner projection exists; expert raw JSON is explicitly diagnostic and non-canonical. These internal classifications are stripped at the shared complete/stream provider-send boundary.

MCP requester context is an app-private branded handle derived from the frozen
Chat capability profile. Ordinary Chat and worker execution pass it through
runtime options; request DTOs and pending-action payloads cannot carry that
authority. Ordinary approved MCP replay restores the profile only through an
exact join of the retained request, approval, Chat tool run and admitted actor
scope. Worker approval continuation uses its protected execution-owner checks.
The MCP dispatch owner revalidates the profile and requester connection before
calling the remote tool, awaits the execution/effect boundaries, and applies the
canonical approval policy's redaction decision. Named-tool placement additionally
requires the explicit static or requester binding and its current Gateway owner,
as described below.

The policy engine has a process-local named-MCP mapping to the registered
`mcp.invoke` definition. It preserves the exact native name and arguments in
pending approvals and audit records while inheriting MCP risk and untrusted-input
restrictions. Deny patterns and Citadel Wards match either identity, and the
active permission ceiling must cover the native name or its MCP policy owner.
Scoped allow grants retain the existing selection and consumption rules. A grant
whose pattern covers `mcp.invoke` counts all mapped MCP calls; a native-only grant
counts that exact tool. SQLite 217 / PostgreSQL 162 persist this shared accounting
identity without changing historical records. Inspection and dry-run rows do not
consume the limits. The mapping is neither requester authority nor a credential,
and approved replay requires a fresh process-local mapping as well as the exact
retained approval request. Generic MCP wrappers project their target from the
same trimmed server/tool fields used by transport and evaluate the actual nested
arguments. Both forms record the canonical native target plus the shared MCP
identity in access decisions; approvals and audit retain the original invocation
form and arguments. Historical generic rows continue to count toward MCP-wide
limits without invented native-target attribution. This projection cannot create
a named dispatch handle or requester authority. Direct MCP policy checks use the
same Gateway context normalizer as generic Chat calls, including canonical
workspace/Citadel resolution, while retaining the exact target and arguments sent
to transport. Both forms reject a native target that collides with a registered
tool.

A saved static server's per-connector approval setting (`policy.approvalPosture`)
can let one call skip its ask. The Gateway decides it from the saved setting and
the tool labels stored in the `mcp_tools_v1` inventory, and passes the policy
engine a process-local relief bound to that one canonical target. The relief
clears only the tool-level ask, the approval mode's ask and the server's first-tool
approval for that call; Wards, risky arguments, outside-folder access, deny rules,
quarantine and the first-mutation check still apply, and it is never granted to a
remote A2A peer or on a `remote_hardened` install. A server that can move money is
decided as `reads_free` even when `nothing_asks` is saved.

A change to only this setting is still a reviewed edit: the server takes a new
revision and the change is audited. It keeps the server's connection, so the
status, connection revision, configuration binding, stored tools, first-tool
approvals and live stdio session stay as they were; the setting is not part of a
stdio session's binding, so the next call reuses the running process.
Capability-pack ownership bookkeeping, which every operator edit clears, does not
count as another change. A server that is mid-connection is disconnected
instead, because the attempt in flight holds the pre-edit record: its stored
tools are cleared, but its configuration binding and first-tool approvals are
kept. Any other edit disconnects the server and removes its stored tools; one
that changes the saved configuration also rotates its configuration binding,
which removes its first-tool approvals. A Chat turn that admitted the server
before the change asks for a new turn, because the static admission receipt binds
the server revision.

The policy engine also has a process-local mesh mapping for exact `mesh_tool`
and `mesh_mcp_server` publication identities. Its private `mesh.invoke` policy
template is absent from the public tool registry and cannot be invoked as a
generic tool. It supplies conservative network, secret and mutation posture;
MCP permission does not grant mesh access. Denies, Wards, permission ceilings and
scoped grants consider both the publication and shared mesh identity. Approved
replay retains the exact request and requires a fresh mapping plus current policy.
SQLite 219 / PostgreSQL 164 widen the constrained accounting column while
preserving recorded values and the existing index. Mesh and MCP counters remain
separate. This mapping grants no publication or transport authority.

Chat schema admission now reads mesh descriptors through the digest-verifying
publication repository and binds them to current activation authority. Tool
publications retain their exact input schema. MCP-server publications expose an
explicit advertised-tool selector and argument envelope; their native schema
digests are not treated as schema bytes. A bounded inventory interleaves nodes,
shares immutable manifest reads, and batches current activation checks. Private
schema handles carry the policy mapping, while persisted profiles retain only
the exact provider definition, alias and publication binding. Profile freeze
rechecks selected activations after policy inspection. Current mesh policy
probes require a process-local context and reload the exact profile/catalog,
actor, scope, schema and activation. Cloned handles and drift fail closed.
Chat mesh calls enter the canonical invocation coordinator and retain its hooks,
policy and Ward redaction. Ordinary invocation cannot
execute an approval replay inline. The approved-effect owner recovers the exact
Chat approval/profile join and supplies a fresh mapping to approved policy and
dispatch. The shared dispatch adapter rechecks identity after execution/effect
fences, and the invocation service rechecks activation and deadline before
exposure. Node polling exposes only its own exact, confirmed replication
envelopes through `/api/v1/mesh/capabilities/invocations/pending`. The bounded
transient input vault owns discoverability; generic replication events cannot
mint a delivery, and a restart cannot fabricate lost arguments. Neither pending
delivery nor arguments are exposed before the transport confirms the exact
envelope. Input reads recheck admission/certificate, current activation, health,
lease, deadline and terminal settlement. Polling is not an execution claim.
The destination worker's optional `WorkerMeshCapabilityRuntime` binds deliveries
to constructor-supplied local owners and verifies complete manifest, entry,
descriptor, permission and input hashes. The worker process's state lock owns
its local execution journal. An execution marker precedes local authority
checks and the effect; after disk/progress awaits, a fresh input read rechecks
origin admission and activation. The local owner enforces its schemas,
permissions, path/network policy and execution limits.
The exact bounded result precedes settlement transmission. A confirmed receipt
replaces transient output with a permanent invocation/hash tombstone. Recovery
resends a retained settlement, or settles an interrupted execution as unknown;
it never re-enters the local owner. A retained unknown receipt also prevents
fresh work after another process restart; restart is not reconciliation. Both
local authority checks and effect entry obey the invocation's cancellation and
deadline. One budget starts before the first input read and includes subsequent
disk/progress waits, input revalidation and local execution. Transport receives
the same cancellation signal; checks after awaits use both wall and monotonic
time so a delayed timer or backwards clock cannot admit late work. Expiry before
the execution marker leaves no effect claim; expiry after the marker but before
the owner records a known timeout. A late result after owner entry is unknown
and requires reconciliation. Retained settlement reporting does not inherit the
expired execution deadline. An active journal without room for its terminal
receipt is rejected.
After retained recovery, the process can drive one assignment and one serialized
mesh cycle concurrently. This allows an assignment to await a mesh effect on the
same worker. Normal assignment completion stops polling and drains the current
mesh cycle; failure cancels both branches and awaits their coordinators before
returning. The local execution adapter still owns OS process termination and
resource enforcement. This coordinator is not a native isolation boundary; the
shipped protected host still needs its local capability adapters and custody.
Worker lease/control refresh tolerates at most two raced control-read rejections
by renewing from its newly retained lease before another authenticated read.
Each renewal re-enters current assignment, credential and parent authority.
Persistent rejection, malformed receipts and ambiguous renewal still stop work;
the helper never retries a model/tool operation. Cancellation may proceed only
to the existing terminal-settlement path.
The native `CellWorkspaceDirectories` helper verifies the admitted parent's
exact owner/group, protected DACL and integrity label before walking its path,
then reopens and pins its NTFS ancestry and rechecks the admitted identity and
security. Creation uses that retained parent handle. Later verification rejects
parent permission or label drift as well as cell-root drift; closing releases
handles without deleting partial or completed directories. The descriptor grants
SYSTEM and the frozen controller full control and suppresses implicit owner
DACL rights. This is internal parent/root custody, not volume provisioning,
quota enforcement, AppContainer profile storage confinement or installed-service
authority. Those remain required before native backend activation.
The internal `CellVirtualDiskFile` owner creates only a new fixed VHDX backing
file under the verified controller directory. It takes a frozen nonzero disk
identifier and explicit virtual/file-byte reservations. The file preserves the
controller's owner, group, protected access rights and medium no-write-up label;
inheritance flags are normalized for a file before kernel creation. Verification
checks the retained NTFS identity, exact file descriptor, single unnamed stream,
actual physical/allocated bytes, VHDX provider/type, fixed subtype, identifier,
sector size and unattached state. It never adopts an existing image or ordinary
file. Cancellation and provisioning expiry cancel and join submitted I/O; a slow
driver may delay that join. Closing releases handles without deleting disk state.
This helper verifies allocation after creation and requires reserved metadata
headroom. It does not provide a transient allocation limit, attached/formatted
volume, disk/file-count quota, AppContainer profile confinement or installed
service authority. Native backend readiness remains gated on those owners.
The internal `CellVirtualDiskAttachment` operation retains an already-created,
verified backing-file identity before opening the SDK handle for attachment.
It checks the effective thread token's existing volume-management privilege;
process-token fallback occurs only without an impersonating thread token. The
production helper neither enables privileges nor grants account rights. Attach
requests no drive letter and permanent lifetime. A lost controller handle thus
does not silently detach an uncertain workload. Cancellation/expiry joins a
submitted asynchronous attach, and any uncertain result remains `unknown`.
Verification rechecks the exact file/disk identity and SDK-reported attached
device path. That path is diagnostic data, not authority to format a numbered
disk. Explicit detach rechecks current identity and privilege, with cancellation
and deadline checks before and after the synchronous Windows operation. The
outer service watchdog remains required for a stalled driver. The caller must
establish canonical provisioning and zero-workload authority; this helper does
not implement those owners, volume formatting, quotas or recovery admission.
The local native lane exercises rejection and records attachment as unexecuted.
`verify:remote-worker:windows-cell-attachment` is the separate administrator-run
attachment/detach lane, with a privilege preflight before any fixture image is
created. Its successful physical attachment path remains unverified on the
current non-elevated host. These helpers do not enable native backend readiness.
The internal Windows `RunVerifiedRuntimeJob` adapter consumes the admitted
`goatcitadel.worker-runtime-bundle.v1` manifest and its expected root identity.
It verifies exact runtime inventory, sizes and content hashes and holds the
verified file/directory handles through the existing AppContainer/job lifecycle.
An entry executable outside that inventory is rejected before process creation.
The job and complete-bundle entrypoints reject input above the explicit allowance
or the internal 1 MiB ceiling before copying request bytes. Empty input remains
the default. A private first-instance pipe gives the child only a read handle;
the controller pumps bounded writes alongside output and cancels and joins any
pending write on termination. Early closure cannot report complete delivery.
Recorded byte counts describe pipe delivery, not tool acceptance or effect
completion; the invocation owner must still verify its result and settlement.
The shared contract owns the domain-separated binary manifest digest. This
adapter does not establish package trust or protected volume authority: the
caller must supply governed publication, immutable root custody, quotas and
assignment authority. The native backend remains unavailable without all its
existing readiness requirements.
The internal `PinnedCellRuntimeBundle::InstallTo` operation copies an already
pinned source into an empty, verified protected runtime root. It creates names
exclusively relative to held parent handles, applies the root's exact security
descriptor, copies from verified source handles, flushes the files and verifies
the installed inventory before returning retained output pins. Cancellation or
failure preserves partial files and exact creation/byte counters; another call
refuses to adopt a nonempty destination. This is a serialized internal copy
operation, not governed publication or recovery authority. Filesystem admission
and job launch share literal drive-root and volume-GUID path validation and
recheck the actual fixed NTFS volume and file identities. Directory index growth
is permitted; alternate streams and unsafe metadata remain rejected. Controlled
native proof launches the installed executable inside the existing AppContainer
and verifies both complete and interrupted copying. Protected volume provisioning,
quotas and installed service/assignment composition remain required.
Native node settlements carry the authenticated worker's exact M3 authority
fence into storage. Both first submission and replay recheck current worker,
credential and mesh admission in the committing transaction. Activation
withdrawal alone still permits an admitted node to report a dispatched outcome;
worker or mesh-authority revocation rejects that node's submission and replay.
The protected Windows listener exposes these owners through the fixed POST
`/api/v1/remote-workers/mesh-capability-exchanges` route (PoP-v2 code 13).
Its closed actions publish/list publications, discover pending deliveries,
read input, report progress and settle. Current M2/M3 authority supplies node
identity; caller-supplied node identity, activation and arbitrary targets are
rejected. Each exchange requires governed-tool scope, exporter-bound proof and
a durable fresh nonce. Read responses recheck admission before disclosure;
publication and settlement retain their canonical transaction fences. This
transport does not grant execution, retry or capability-activation authority.
Recovery requires the retained intent's exact session, turn, run, approval, execution
profile and publication identity; matching tool-run and input hashes alone are
insufficient. Uncertain delivery retains manual-reconciliation truth and is not
presented as a successful tool result. Worker placement requires current mesh
authority, composed effect/approval owners and the worker's governed-tool
capability. Worker effects resolve the exact actor/profile/schema binding before
creating a Chat tool run and carry a fresh private context into the coordinator
and approved continuation. Protected lease and spending checks remain in force.
Gateway dispatch now validates exact published tool input schemas before retaining
an intent or entering its execution fence. The destination validates the same
hash-bound bytes before recording execution, and checks successful tool output
against the published output schema. Invalid post-execution output remains unknown
and cannot authorize a retry. Gateway settlement separately checks the immutable
descriptor, declared byte limit, digest and output schema; missing manifest
authority cannot widen its response limit. Successful node submissions require
output bytes, captured with their settlement metadata before asynchronous work.

The Node-only contracts schema validator uses draft 2020-12 validation in at most
four temporary worker threads, with bounded JSON size/depth, V8 resource limits,
a five-second deadline and joined termination. It does not coerce values, insert
defaults, remove properties or resolve remote schemas. This contains expensive
schema work without claiming a hostile-code sandbox. MCP manifests expose only
native schema digests, so this layer validates their selector names and envelope;
the destination registry owner enforces the actual native tool schema.
The stock worker entrypoint now loads an optional digest-pinned local tool
registry independently of remote publication. Its filesystem reader and Windows
NTFS writer require exact native schemas and permission envelopes, bound file and
response bytes, recheck local configuration/root identity and preserve relative
paths in output. The writer launches only a fixed digest-pinned native helper,
pins directory ancestry, and compares previous contents before replacing a file
through an exclusive handle. Failures after mutation require reconciliation;
replacement is not an atomic rollback transaction. The destination HTTP MCP owner
pins an exact endpoint and native schemas in the local registry, validates fresh
discovery and rechecks Gateway admission/activation plus identical input bytes
immediately before sending a tool call. Its network-only permission and unknown
effect posture grant no worker filesystem or process authority. Lost replies and
invalid output after dispatch require reconciliation. The owner supports
anonymous and bearer-authenticated Streamable HTTP JSON/SSE responses. The bearer
file is independent of Gateway credentials, pinned by exact bytes and rechecked
before every send. An authenticated descriptor binds the endpoint, native schemas
and credential reference through an opaque configuration digest. Changes require
new publication/activation authority. Credentials must remain outside destination
filesystem roots; the operator owns their file permissions. OAuth, stdio and
protected process/custody hosting remain unfinished. Registry content is never executable
code or approval. Omitting the registry still recovers retained mesh work and
refuses unknown outcomes, while never polling for new invocations. Additional
destination tools, native cell/service composition and physical two-machine/live
acceptance remain unfinished. Installed service configuration now uses an
administrator-owned immutable registry and atomic selection, guarded by the
expected prior selection, a writer lock and stopped-service checks. The native
host derives the two registry settings from protected files and pins them for the
child lifetime; the worker cannot change them. This source composition has
temporary-file proof, not installed lifecycle/custody acceptance. Setup is documented in
`testing/REMOTE_WORKER_MESH_TOOLS.md`.

For a native tool already selected with an explicit requester binding, Gateway
dispatch re-reads the durable profile through the branded Chat context and checks
its actor, turn, workspace, catalog, profile hash and binding integrity. The exact
stored server ID identifies the native tool suffix, including dotted names; tool
arguments cannot redirect that mapping. Last-moment Chat policy probes and ordinary
approval replay use the same native policy identity. Approved replay retains one
context for its policy and dispatch checks and preserves the reviewed native
request and uncertain-after-send result. A changed connection mode, missing
binding or substituted runtime owner blocks dispatch. Server tool allowlists,
denies and first-use consent apply to both static and requester-scoped modes.
Chat now enumerates requester-scoped native schemas through the authenticated,
secret-scanning discovery owner. A second connection per server revalidates the
selected descriptors against the final catalog before native schemas enter the
frozen profile. Private policy handles remain outside persistence. Enumeration
is bounded to 16 servers and 256 candidate tools, shared across servers; final
Chat selection retains its existing count and token limits. Both discovery
passes use four concurrent connections and a shared 30-second deadline per pass.
New provider aliases encode the complete SHA-256 identity in 48 characters.

Runtime catalog checks revalidate the native requester/server authority and the
shared MCP capability without adding requester tools to the global catalog.
Missing process-local discovery outcomes can be reconstructed only from the
exact retained profile, binding and provider alias, with current scope, auth and
server checks before fresh credential resolution. Changed schemas cannot replace
that alias. Recovery remains before the existing effect boundary and never
authorizes replay of an uncertain effect. Credentials and discovery outcomes are
not persisted. Requester-scoped worker placement and effect execution use these
same Gateway owners, including approval continuation and current identity checks.
Controlled built-application process restarts now prove discovery reconstruction,
one MCP effect and final Chat materialization, before dispatch and across an
approval wait. The fixture supplies synthetic resolvers through `buildApp` and
the runtime factory to the service constructor. Stock startup keeps the default
empty registry; no environment, route or skill can register a resolver.
Installed-service custody and physical/live acceptance remain unfinished. See
`docs/testing/COMPARISON_IMPLEMENTATION_STATUS.md` for the exact process and
transport boundaries.

Static native tools use `McpStaticChatService` for bounded, authenticated discovery
and current-configuration checks. Server-supplied metadata is normalized and
secret-scanned before it enters Chat. Generated catalog names are excluded from
connection-material scanning so a public `mcp.` prefix cannot collide with an
endpoint path segment. The immutable binding retains the exact native target,
definition, final catalog, actor/turn scope and opaque configuration identity;
endpoint, environment and credential material stay private. Static and requester
tools share the 256-tool candidate limit and collision rejection.

`McpServerStore` records superseded OAuth and environment references in the
private `McpCredentialRetirementStore` within the publication/removal transaction.
Reconciliation checks all current auth/environment bindings before claiming a
retired slot, performs keychain deletion outside the database transaction, and
retains a permanent tombstone that bars republication of that version. Failed or
unacknowledged deletion remains pending; a lost completion acknowledgement does
not restore authority. A bounded index holds at most 4,096 pending retirements,
while completed tombstones remain individually indexed in storage. Cleanup runs
after critical startup, acknowledged credential publications and maintenance ticks. Its failures
do not make a completed OAuth request retryable, and diagnostics contain counts
rather than credential references or values. Windows deletion requires explicit
absence/removal acknowledgement and rejects other PasswordVault failures.
`McpCredentialStagingStore` registers each fresh immutable OAuth/environment
reference before the synchronous keychain writer runs outside the transaction.
Its private journal stores no credential values or value hashes. An acknowledged
writer becomes ready for ten minutes; canonical publication consumes that
readiness in the same transaction as auth/environment state. Expired ready
versions cannot publish, and bounded reconciliation transfers unreferenced
versions to the retirement owner. An owner-bound write that fails, encounters
an occupied slot, or loses its terminal acknowledgement remains `writing`: it is
unpublishable and is never automatically deleted based on age alone, because a
suspended writer may still resume. The staging index holds at most 4,096 entries;
each pass defaults to 32, permits at most 256 and rotates retained entries to
avoid starvation. Reconciliation checks all current bindings, including corrupt
cross-server aliases. Journals use existing settings transactions on SQLite and
PostgreSQL; no schema change is required.

Version 2 private staging/retirement records preserve an opaque Windows custodian
binding from the original write. The helper derives it from the native registry's
machine identity, current Windows SID and GoatCitadel resource namespace. Only
the domain-separated digest enters the journal. Each Windows mutation checks its
own current identity before constructing PasswordVault. Immutable writes reject
occupied slots and verify the saved value; credentials travel through stdin.
Production cleanup requires a matching original custodian plus an explicit
absence/removal receipt. Unknown or foreign custody stays pending, and retirement
passes rotate retained entries so they cannot starve this host's cleanup.
An unfinished writer supplies no retirement authority even if a corrupt canonical
binding references it. Version 1 records remain readable with unknown custody;
they are never silently rebound to the current host. Other keychain backends
remain usable, but automatic retirement lacks a supported custody owner there.

This is a local OS identity check, not installed service custody, hardware
attestation or clone-resistant identity. Unacknowledged writers, older unindexed
credentials and custodian migration/rebinding still require inventory and recovery
authority. Neither owner discovers or deletes arbitrary secrets.

Static invocation reads fresh `tools/list` metadata on the same connection as
`tools/call` and requires the frozen provider definition to match. A one-use
process-local authority checks the current profile, scope, actor, shared MCP
capability, configuration and captured environment before the effect marker,
then rechecks authority after its asynchronous storage work. Failure after that
marker is conservatively retained for reconciliation, never automatically retried.
Worker placement, inference and approved continuation use the same static owner.
Two stock built-Gateway/Windows-worker cases prove restart before dispatch and
across approval with one MCP call and one Chat reply, using loopback services and
synthetic worker custody. No constructor resolver is needed for the static path.

### Work Passport

Definition:
A server-authored, operator-correctable task-boundary and review contract for one Chat turn.

Authority:
- Contract shape: `packages/contracts/src/work-passport.ts`
- Baseline owner: workspace-scoped operator profile facts under the reserved `work-passport:` source namespace
- Classification owner: `apps/gateway/src/services/work-passport-service.ts`
- Per-turn canonical record: `ChatTurnFeatureReferences.workPassport` for new turns (with `chatWorkPassportV1Enabled`); `ChatTurnCapabilityProfileSelection.workPassport` for historical profile-bound turns

Notes:
- The workspace baseline is created or replaced only by an explicit operator route. The runtime does not infer or learn a person's occupation.
- The current task classifier is local, deterministic, versioned, bounded, and secret-free. Its reasons describe generic cues rather than copying task text.
- For new turns the complete Work Passport is part of the turn's immutable feature references and their reference hash; durable replay reuses it and never reclassifies. Historical passports are covered by the capability profile's immutable JSON, selection hash, preflight fingerprint, profile hash, and persisted integrity verification.
- A passport is rendered as an advisory system instruction. It is not part of the compaction dimension and never changes the callable catalog.
- Mission Control may project and correct the baseline (Settings › General › Your work), but the Gateway owns persistence and classification. A correction applies from the next turn; admitted turns keep their record.
- `GET /api/v1/chat/sessions/:sessionId/turns/:turnId/work-passport` projects one turn's record, checked against the reference hash the turn was admitted with. It returns `null` when nothing was recorded, and never rebuilds a passport from the current baseline.
- Review and action posture are advisory governance context. They do not grant tools, bypass deny-wins policy, satisfy approvals, or prove that review occurred.
- Profiles created before Work Passport remain valid with the optional field absent.

### Agents In Admitted Work

Canonical ownership:
- Saved settings and their versions: `agent_profiles` and `agent_profile_revisions`
- Which agent a chat uses next: `chat_session_prefs.agent_id`, set by the preferences request and copied to a fork or a replay
- What a Chat turn runs with: `ChatTurnFeatureReferences.agent`, instructions included, bound once with the turn admission
- What a delegated worker runs with: `instructionSnapshot.specialist` on its immutable step
- Which version each admitted turn or step used: `agent_executions`, written in the same transaction
- Resolution owner: `apps/gateway/src/services/agent-runtime-resolver.ts`, for Chat, delegation and the preview

Notes:
- Recovery reads the frozen copy. It never reads the live profile, so an edit, archive or deletion affects only new work.
- Feature references can't be updated or deleted, so a frozen copy stays in the database after its agent and its chat are deleted.
- A chosen agent that is archived, missing or unsafe stops a new turn. The Gateway does not answer without it.
- An agent supplies guidance, limits and a preferred model. It grants no tool and satisfies no approval.
- A chat's model stays `chat_session_prefs`. Choosing an agent writes the agent's model, thinking level and fallbacks there in the same revision (`agent-model-runtime.ts`). Nothing reads the agent's model for a chat after that.
- A worker's model is planned once, in `provider_id` and `model` of its `chat_delegation_steps` row, when it uses its agent's own. When they are empty at dispatch, it uses the run's model (`chat_delegation_runs`). Its thinking level comes from the agent version recorded for the step, or else from the plan's level kept in the step's instruction snapshot.
- Run limits (cost, minutes, tool calls) are the `run` part of a ceiling layer. The turn runner reads the lowest value of all layers, also where Chat reply limits don't apply, and ends the turn as `partial` with `replyStop: "agent_limit"`.
- Saved limits live in `agent_profiles.access_json` and in each version. A turn freezes them in `ChatTurnFeatureReferences.agent.limits`. A heartbeat freezes only the limits, in `agentCeiling`. They travel as one layer of `agentCeiling` in the policy context, beside the layers of a parent. Each layer only narrows, and a value that can't be read denies tools, skills and memory.
- A worker gets its parent's layers plus those of the agent version recorded for its step in `agent_executions`. Work a chat starts without a turn uses the limits of the chat's current agent.
- `chat_turn_traces.memory_mode` is what the turn used. `read_only` comes only from an agent's limits; it is never a chat setting or a request value. Learning, consolidation, maintenance, commitments and the flush before compaction skip turns marked `read_only` or `off`.
- `skippedSkills` in the feature references names each skill the turn went without because of its agent's settings.
- An `agent_executions` row proves admission, not success. Read the outcome from the turn or step. Rows are removed with the chat and outlive the agent.
- A worker whose profile this release can't read runs without a named version and has no `agent_executions` row.

### A2A Task Binding

Definition:
A peer-scoped external A2A task identity mapped into GoatCitadel session, task, and durable-run truth.

Authority:
- Contract shape: `packages/contracts/src/a2a.ts`
- Binding persistence: `a2a_task_bindings`
- Inbound/outbound Gateway owner: `apps/gateway/src/services/a2a-route-service.ts`

Implementation status:
- A2A v1.0 is the external agent-to-agent standard at the Gateway boundary, not the internal mesh protocol.
- Callable A2A v1 support includes JSON-RPC over HTTP/S, peer-authenticated HTTP+JSON task routes, peer-configured task push notification delivery, authenticated extended Agent Cards, and Gateway-owned gRPC task transport when the `GRPC` binding and loopback/default gRPC listener are explicitly configured.
- The Gateway gRPC listener binds to loopback. Remote access requires a TLS-terminating gRPC proxy on the Gateway host. Configure the calling peer's `grpcUrl` as the proxy's `grpcs://` address when the peer's remote Agent Card advertises only its local listener. The caller still requires the network allowlist and validates the proxy certificate.
- Outbound gRPC task subscriptions fail and cancel the stream if it exceeds 10,000 events or 16 MiB of event JSON.
- Public Agent Card discovery at `/.well-known/agent-card.json` is disabled by default; operator diagnostics remain available at `/api/v1/a2a/agent-card`.
- Inbound A2A uses configured peer credentials through the `a2a-peer` route-access class. It must not reuse operator auth as peer auth.
- Inbound `SendMessage` creates or reuses a peer-scoped hidden chat session, creates a visible TaskLifecycle task, dispatches through `agentSendChatMessage`, and stores an A2A-to-local binding with idempotency by peer/context/message identity.
- Outbound A2A uses configured peers, Agent Card discovery, optional configured `grpcUrl` fallback for gRPC peers, the network allowlist, the replay-safe external side-effect runner, and durable audit records.

Notes:
- A2A is external interoperability. GoatCitadel mesh remains native runtime coordination for readiness, leases, ownership, replication, failover, and LAN/WAN/tailnet state.
- A2A events are projections from canonical session/task/durable state plus binding sequence state. They are resumable operator signals, not a replacement for task or run persistence.

### Approval

Definition:
A durable human decision point for risky or policy-gated work.

Authority:
- Contract shape: `packages/contracts/src/approvals.ts`
- Persistence: `packages/storage/src/approval-repo.ts`
- Follow-on effect persistence: `packages/storage/src/approval-effect-repo.ts`

Canonical linkage fields:
- `sessionId`
- `turnId`
- `taskId`
- `workspaceId`
- `durableRunId`
- `correlationId`
- `traceId`
- `connectorId`
- `tokenId`
- `toolName`
- `actionType`

Notes:
- Approval payloads may still contain legacy nested values, but operator surfaces should prefer explicit `linkage`.
- Replay snapshots may expose a top-level `durableRunId`, but the approval linkage is the canonical association.
- Runtime lifecycle responses must expose per-field provenance for `sessionId`, `turnId`, `runId`, `approvalId`, and `taskId`.
- `RuntimeLifecycleResponse.canonical` is the operator-facing canonical field set. For approval-scoped reads, `canonical.sessionId`, `canonical.taskId`, and `canonical.runId` must prefer `approval.linkage` over turn-trace, execution-plan, delegation, or wait-run inference.
- `RuntimeLifecycleResponse.linked` is the related/inferred set. It may include alternate runs, sessions, turns, and tasks, but those values do not overwrite the canonical field set.
- Approval resolution follow-on truth is owned by `approval + approval_events + approval_effects`.
- `approval_wait_runs` remains a canonical wait mapping, but it is not canonical execution truth. Mission Control should label it as wait mapping, not canonical run ownership. Post-resolution wake, pending action execution, inbox finalization, and after-hooks are tracked through effect rows.
- An approval with no `linkage`, or an `auth.device_access` or Citadel Ward (`citadel_ward.*`) approval whose `linkage` names no workspace, is install-wide: it belongs to the operator, not to a workspace (`isInstallWideApproval` in `packages/contracts/src/approvals.ts`). The Inbox projection (`apps/gateway/src/services/inbox-projection-service.ts`) lists each pending one in every workspace's Inbox as an approval item with `source.installWide: true`, and `source.workspaceId` is then the Inbox it is listed in. It is read without a workspace, because a workspace-scoped read of it still answers not found, and it is decided once for the whole install.
- For every other kind, a `linkage` that names no workspace (for example one with only a `toolName`) does not make an approval install-wide. The general approval creation saves such an approval in the workspace whose approval hooks run for it: the one its payload names, else its chat's, else the default workspace. That workspace's Inbox lists it. One saved without a workspace by an earlier version stays out of every Inbox, and the runtime repair check reports it (`approval.no-inbox`).
- These kinds are created install-wide: every `skill.lifecycle` approval, a `capability.lifecycle` approval for a legacy candidate that never recorded a workspace, every `auth.device_access` approval, and a Ward approval for an outbound A2A send or for an integration connection that belongs to no workspace. The first two are written straight to the approvals repository, with no `linkage`. An approval made through the Gateway's general approval creation (`createApproval` in `apps/gateway/src/services/approval-lifecycle-service.ts`, used by `POST /api/v1/approvals`, `auth.device_access` and `verification.approval.wait`, among others) gets a wait-run link (`durableRunId`) while the durable kernel is on, which it always is, and may get request `correlationId`/`traceId`; so even without a `linkage` in its input it has one. A device access request or a Ward approval that names no workspace is install-wide all the same, by its kind; any other gets a workspace, as above.
- An approval whose own binding seals its linkage is the exception to that: today the Skill Hub's `skill_hub.lifecycle` approval (`hasSealedApprovalLinkage` in `packages/contracts/src/skill-hub-lifecycle.ts`). The approvals owner stores its linkage exactly as its creator gave it (the workspace, plus the session and turn when given), with no request `correlationId`/`traceId` and no `durableRunId`, because the Skill Hub's operation intent is bound to that exact linkage in TypeScript and in the database. Its wait run is still reserved in `approval_wait_runs` and is found through that reservation: wakes and wait-run materialization read it there, and the runtime lifecycle read still reports the run, labelled as an approval wait run (`approval_wait_run`) rather than as approval linkage, so it ranks below a run id taken from the linkage. The cost is that its Inbox item, which takes its run link from `linkage.durableRunId` only, shows no run link, and that it carries none of the request ids other approvals do. Such an approval is decided in GoatCitadel only: issuing a remote action token for it (`POST /api/v1/approvals/:approvalId/remote-token`) is refused with a `400` (`assertApprovalIssuable` in `apps/gateway/src/services/approval-remote-action-service.ts`), because resolving through a token adds the token's `connectorId` and `tokenId` to the linkage, which the sealed binding refuses: the approval would commit as approved while its operation could never settle.
- A tool request waits up to 24 hours for a decision. Approving it shortens its pending action's expiry, in the same transaction and on the database clock, to at most 15 minutes: an approved action that has not started by then does not run. Approvals with their own lifetime (Code Mode, capability and skill changes, browser errands and others) keep it.
- Approved actions run side by side, up to 4 at once. One approval's effects keep their order, and two approved actions for the same Chat session never overlap. All other approval effects run one at a time.
- A worker holds a running effect under a 15-second lease on the database clock and renews it every 5 seconds. A running browser errand gets 60 seconds, so that a Gateway held up by a slow keychain read does not lose it. When a lease runs out, another attempt may claim the effect, but an approved action whose start is on record is never started again: it is recorded as failed, with a note that it may already have run. The earlier attempt can no longer settle that effect.

### Realtime Event

Definition:
A retained operator signal emitted onto the live stream for Mission Control and related consumers.

Authority:
- Contract shape: `packages/contracts/src/monitoring.ts`
- Persistence and retention: `packages/storage/src/realtime-event-repo.ts`

Canonical classification fields:
- `eventClass`
  - `domain_fact`
  - `operational_signal`
  - `ui_notification`
- `eventAuthority`
  - `retained_stream`
  - `durable_history`
  - `derived_projection`
- `links`
  - `sessionId`
  - `turnId`
  - `runId`
  - `approvalId`
  - `taskId`
  - `workspaceId`
  - `connectorId`
  - `tokenId`
  - `messageId`

Notes:
- Realtime events are not the authoritative historical record for sessions or runs.
- The stream is retained and pruned. Consumers must treat it as an operator signal lane, not complete history.
- Producers for approval/run/session/task/proactive events must populate `eventClass`, `eventAuthority`, and `links` explicitly.
- Repository inference is legacy compatibility-only. Protected approval/session/task/orchestration/auth-device event types must fail loudly when explicit metadata is omitted.
- If a compatibility shim remains for non-protected legacy callers, it must emit diagnostics and be removable without changing the protected producer contract.

Publishing rules:
- A read never announces itself. A `GET` route publishes only after it persisted a real state transition (for
  example an expired Code Mode run settled on read). `apps/gateway/src/get-routes-publish-sweep.test.ts` injects
  every registered `GET` route twice on a fresh runtime and fails if any publishes.
- Runtime-status events publish only when the observable status changes. `GET /api/v1/llamacpp/status` keeps
  probing, but `llamacpp_refreshed` is published only when the status signature differs from the last announced
  one; per-probe fields (`updatedAt`, `lastError`, the lease probe timestamp) are excluded.
- llama-server process output (`llamacpp_stdout`, `llamacpp_stderr`) is not published to the stream; the runtime
  keeps it for its own status (`lastError`).
- The mobile capability heartbeat is audited on every call and published only when a device's capability set
  changes.

Consumers:
- The cockpit maps each event to the readers it affects through an explicit table keyed by the event's `source`
  (`apps/mission-control-next/src/cockpit/data/event-map.ts`). An unmapped source falls back to a throttled topic
  refresh (at most once every 5 s per topic) with a development warning, and health and directory readers refresh
  at most once every 5 s. Tests fail when a contract event type or a Gateway publish source is neither mapped nor
  explicitly ignored.
- Runtime settings have no event of their own. A governed settings change is announced through its change plan
  (`evolution_control_plane` events whose `targetOwnerId` is `runtime_settings…`), and the cockpit refreshes every
  settings reader on those. A settings save that does not go through a change plan publishes nothing.
- Shared fallback polling (`useRefreshSubscription`) waits at least ten minutes between polls while the event stream
  is open. The stream triggers refreshes, and replay gaps refresh every owner. Repository-backed reads remain authoritative.

## Linkage Rules

When a runtime action emits multiple records, link them explicitly instead of recovering relationships from nested payloads.

### Approval creation

Approval creation should attach explicit linkage before the approval is surfaced to UI or replay:

- preserve inbound linkage from the caller when present
- attach request attribution (`correlationId`, `traceId`) when available
- attach `durableRunId` from approval-wait lifecycle linkage when a durable wait/run owns the resolution path

### Caller-supplied policy scope

Chat send, retry, edit, route-preflight, delegate, delegate-accept, command-parse, and research routes accept an optional `policyRunId` and `policyTaskId`. Tool policy matches task-scoped grants on the task id and links approvals to the run id, so the Gateway binds both to the request's Chat session before any work starts:

- a run id must name a delegation run of that session (a turn's orchestration run is one), or a `chat.turn.execute` durable run whose payload passes `readDurableChatTurnExecutionPayloadAuthority` and names the session and its workspace;
- a task id must be the task of one of the session's delegation runs, or a task in the session's workspace whose agentic context names the session as parent or child;
- when both are sent, they must name one delegation run and that run's own task;
- anything else, including an id that names no record, is a `409` conflict.

Server-side callers that set these ids themselves, such as orchestration phases and delegation children, do not pass through these routes.

A delegation always needs a durable parent turn. When `policyRunId` is missing or names a delegation run, `apps/gateway/src/services/chat-delegation-parent.ts` resolves the parent from the active branch: the newest turn with a verified `chat.turn.execute` payload for this session, workspace, session incarnation and operator, whose run is active or completed. If that turn's tool use was closed by a denial, the delegation is refused rather than moved to an older turn. Child admission (`chat-local-delegation-authority.ts`) verifies that parent again. A turn can own several of these operator-started delegations; they are separate from the single plan a durable run owns when it is named explicitly. Child admission also requires a Git filesystem scope to be intact and bound to the parent chat's current project, and a confirmed plan (`chat.confirmed-delegation.v1`) to match the proposal the operator accepted on the parent turn.

## Read Precedence

Operator-facing runtime lifecycle reads should follow this order:

1. explicit stored linkage / explicit realtime envelope links
2. canonical side-table relationships
3. durable/task/session canonical references
4. compatibility fallback inference from payload, preview, or metadata

Fallback reads remain temporary compatibility behavior. Mission Control should label inferred relationships as inferred, not canonical.

For approval-scoped lifecycle reads, apply the precedence per field:

1. query `approvalId` and approval existence
2. `approval.linkage.sessionId`, `approval.linkage.taskId`, `approval.linkage.durableRunId`
3. explicit turn-trace / execution-plan / delegation linkage
4. wait mapping display via `approval_wait_runs`
5. compatibility fallback inference

### Approval-related realtime events

Approval events should carry `links.approvalId` and any known related identifiers such as:

- `sessionId`
- `taskId`
- `runId`
- `connectorId`
- `tokenId`

### Session-derived realtime events

Session stream events should carry `links.sessionId` and related `taskId` when known.

### Prompt-pack outcomes

Prompt-pack status must preserve `approval_paused` separately from `failed`.

### Memory Context

Definition:
A distilled or composed context pack drawn from memory items, learned memory, and workspace knowledge for use in prompts and reasoning.

Authority:
- Context pack cache: `packages/storage/src/memory-context-repo.ts`
- Memory items: `packages/storage/src/memory-item-repo.ts`
- Learned memory: `apps/gateway/src/services/chat-learned-memory-service.ts` via `packages/storage/src/chat-learned-memory-repo.ts`
- Read policy and learned-memory admission: `apps/gateway/src/services/memory-lifecycle-service.ts` and `apps/gateway/src/services/memory-context-service.ts`
- Canonical message provenance: `chat_messages.source_authority` through `packages/storage/src/chat-message-repo.ts`

Implementation status:
- QMD composition, distillation, and caching: complete.
- Memory maintenance (retention, compaction, recommendations): feature-flagged behind `memoryMaintenanceV1Enabled`. Recall reads the latest `/dream` summary (`memory/maintenance/latest.md`) and skips its dated snapshots, which stay on disk as history.
- Learned-memory promotion, dedupe, workspace scope resolution, maintenance recommendation suppression, memory item list/edit/forget/history, and shared write-policy decisions now route through lifecycle-owned policy helpers coordinated by `MemoryLifecycleService`.
- Memory reads use server-owned access policy `1`, derived only from canonical `sessions.kind`. A canonical `dm` receives `workspace_private`; `group`, `thread`, missing, or inconsistent session truth receives `session_only`. Session-only composition reads only the current transcript with relation scope `self`; it cannot read workspace/global memory items or files. Explicit routed context applies the same boundary, rejects `memory_item` and `personal_note` identifiers before source reads, and admits attachments, external attachments, and generated artifacts only through current-session storage predicates. The access receipt is part of cache identity, memory quality, and the turn context manifest.
- Every new canonical Chat message has server-owned authority: `operator`, `external_channel`, `agent_proposed`, `trusted_lifecycle`, or fail-closed `unknown`. Learned-memory rebuild reads canonical `chat_messages`; caller hints cannot override stored authority or mismatched role/content. `external_channel` and `unknown` messages can create only redacted, deterministically deduplicated trace candidates. They never create active learned memory until an operator promotes the candidate; operator rejection is durable and prevents retry/rebuild recreation. Secret-like content is blocked before proposal persistence.
- SQLite migration 190 and PostgreSQL migration 133 backfill source authority, add trace-candidate dedupe, record reconciliation counts, and reversibly disable legacy learned-memory items whose authority cannot be trusted. Rollback does not automatically re-enable quarantined items.
- Memory context citations carry retrieval strategy and match-signal provenance. Current retrieval is native hybrid ranking. With a local or remote embedding model it combines vector similarity (weight 0.7) with BM25-style text scoring (weight 0.3), keeps matches scoring at least 0.35 before decay, applies MMR diversity (λ 0.7) and a 30-day recency half-life (pinned items exempt), and searches at most 10,000 stored vectors per workspace and session scope by exact cosine, falling back to word match beyond that. Memory items and trusted saved learnings carry vectors, and learnings saved before this release are embedded by the background reindex; the first recall after a restart or a memory write can be word match while the index refreshes. Without an embedding model, Settings and Chat say "Word match only" and ranking uses BM25-style lexical scoring that also matches other forms of an English word, operator-visible semantic hints from memory item metadata, recency, and source diversity. Provenance distinguishes `lexical_recency`, `semantic_hints`, `semantic_vector`, and `hybrid_rank` rather than hiding them behind a generic semantic-search claim.
- QMD distillation receives a budgeted selected subset of ranked candidates. Context-pack quality metadata records the available candidate count/token estimate, selected candidate count/token estimate, dropped count, and evidence-token budget while preserving the existing context-pack cache and quality JSON storage boundary. When no distiller provider or model is configured and every ranked candidate already fits the context budget, the pack carries those candidates as written without a distiller call; its quality status is `fallback` and its reason says the distiller was skipped. Context that matches the prompt-injection filter is still withheld, and the reason is then `prompt_injection_detected_in_memory_context`. Events of the current conversation whose text the request already carries are not candidates; events of other conversations that peer or project scope adds are not checked for this.
- Memory context insertion preserves leading system/policy messages and places retrieved non-authoritative memory immediately before the final user message when one exists, otherwise after the leading system-message block. Context manifests record the placement metadata for operator inspection.
- Library Memory may display the explanatory memory-engineering taxonomy `working`, `episodic`, `semantic`, and `procedural` over existing context packs, trace candidates, memory items, structured facts, decisions, and learnings. The taxonomy is presentation metadata only; it is not a new write authority, permission gate, graph/vector store, or hidden promotion path.
- Trace-derived memory capture creates proposals only. Durable run/chat/tool traces can create `agent_proposed` trace memory candidates behind `MemoryLifecycleService`, but promotion into trusted memory still re-enters operator authority (or `LearnedFactService`, below), write-gate policy, browser-content guard, and evidence-envelope rules. Raw logs, raw tool outputs, and secret-like payloads are rejected.
- Explicit recall modes are part of the memory route layer: targeted recall, broad summary recall, and post-compaction resume context. These return inspectable context/quality/provenance records and open memory quality issues to callers; they are not invisible automatic prompt injection.
- Background memory and skill reviews use the selected review endpoint, which may differ from the Chat endpoint. Loopback reviews and scheduled memory consolidation allow up to 120 seconds per model request. A shorter explicit review limit, cancellation or a parent deadline still takes effect. The learning queue yields to foreground Chat on shared local models. Hosted reviews retain the existing 15-second default and 60-second subscription allowance.
- During scheduled consolidation, a local review model can make one additional comparison of up to five drafts from the same source window. It sees only numbered lesson text, without categories or workspace history. A confirmed paraphrase keeps the first proposal and its source, or the matching wording already on file. Inconclusive comparisons leave distinct drafts for review. Earlier workspace entries still use word overlap. Hosted reviews keep their existing behavior.
- Memory quality feedback records track useful, stale, missing, and irrelevant recall outcomes for Library/Memory and Ops diagnostics. Memory quality issue records queue scanner findings for source drift, stale low-value records, near duplicates, likely contradictions, and retrieval gaps until an operator resolves or dismisses them.
- Structured learnings remain canonical in `memory_learnings`. Typed claim identity and exact-target hashes govern correction and supersession; current trusted rows feed derived recall/profile readers without creating a second editable profile copy. Forget, quarantine and supersession are rechecked for fresh admission. Frozen historical manifests remain unchanged.
- Natural private operator memory intent is captured by `MemoryLifecycleService.captureNaturalChatMemoryIntent` in the existing durable post-commit stage after a completed turn. Canonical source authority, workspace, completed trace and full source bytes are rechecked. Output is an inactive review proposal; capture itself saves nothing. Quoted/external content cannot acquire operator authority through its wording.
- `LearnedFactService` owns saving without asking and the Chat notice. After the same post-commit stage, and after a background review commits its proposals, it promotes an eligible proposal through `MemoryLifecycleService.promoteTraceMemoryCandidate` as `system:learned-memory-auto-save`. The `memory_learnings` row then has authority `trusted_lifecycle`, and a `memory_write` evidence envelope records `automatic: true`. A proposal that repeats a saved lesson is set aside under the same actor. Proposals carry `learnedFact` metadata, so ones made before this existed keep waiting for the operator. The system setting `learned_facts_open_since_v1` holds since when saving has been available without a break; it is checked at the start of every turn, and a fact said before then keeps waiting, however late its review runs and also after a restart. It adds no table: undone facts are forgotten learnings, and turned-down ones are rejected proposals. Maintenance retries proposals from the last 24 hours that a stopped Gateway left. The notice is a projection of those records, read per chat.
- The indexed corpus selects eligible sources before final context limits when Memory library search is enabled. Its lexical and bounded semantic lanes retain source hashes, scope, generation and strategy evidence. Retrieval quality requires measured query results.
- `OperatorProfileService.composeFrozenProfileContext` supplies the actual rendered standing digest and full-hash learning references from one current read. `chat-learning-memory-manifest.ts` validates actual system text, current canonical private scope and current eligibility before provider dispatch. Memory off omits learned profile additions. The learning receipt reads successful accepted operation/generation evidence; an available item or hash marker alone is insufficient.
- `BackgroundLearningQueueService` persists bounded job/lease/source/budget records through existing SystemSettings transactions. Parent post-commit progress and queue publication share the transaction; notifications follow commit. Pending compatible sources may coalesce; dispatched generations are frozen. Readiness, scope, source hashes and cost admission are rechecked at dispatch and commit. An interrupted unknown dispatch is not automatically refunded or retried.
- Typed Chat continuity records preserve decisions, constraints, outstanding questions and canonical effect/artifact references through compaction. Assistant claims are not effect authority. If bounded rendering omits critical evidence, the caller must retain/expand source context instead of treating a shortened ledger as complete.

Notes:
- `MemoryLifecycleService` is the operator-facing lifecycle owner for context composition, explicit recall, trace-candidate proposal, recall-quality feedback, memory quality scans/queueing, learned-memory entry points, maintenance policy/run orchestration, memory item list/edit/forget/history, and shared dedupe/scope/write policy decisions.
- `MemoryContextService`, `ChatLearnedMemoryService`, and `MemoryMaintenanceService` remain focused collaborators behind that owner.
- `ChatLearnedMemoryService` is storage-repo backed for learned-memory item persistence.
- Remaining direct-SQL owners in core runtime-adjacent code no longer include `GatewayService` for `memory_items` lifecycle flows; selected migration and ops services may still touch adjacent stores outside the memory lifecycle owner boundary.

### Governed Skill Instructions

Definition:
Model-facing instruction bytes contributed by bundled, imported, generated, learned, staged, or activated skills.

Authority:
- Canonical scanner: `apps/gateway/src/services/assembled-prompt-injection-guard.ts`
- Shared draft admission: `apps/gateway/src/services/skill-content-validation.ts`
- Import and lifecycle enforcement: `apps/gateway/src/services/skill-import-service.ts` and `apps/gateway/src/services/skill-hub-lifecycle-service.ts`
- Provider-bound runtime assembly: `apps/gateway/src/services/governed-skill-instruction-service.ts`

Implementation status:
- `goatcitadel.promptware-scan` version `1.0.0` scans bounded whole sources for instruction hierarchy override, privileged prompt exfiltration, approval/policy bypass, unapproved tool execution, and role/identity override. It preserves original line positions and hashes, recognizes narrow protective negation, returns bounded structured findings, and does not exempt quotes or code fences.
- Chat delegation (`apps/gateway/src/services/chat-delegation-service.ts`) screens each completed step output with the same scanner, as source `delegated_output`, before a dependent child's first message includes it. A clean output goes in as a fenced data block labelled with its step and role, and the block's end marker carries a digest of its body. A finding withholds that whole output behind a placeholder and records a `diagnostic` task activity with the rule ID and evidence hash.
- Skill imports scan every canonical-UTF-8 `.md` and `.txt` file in the exact content-integrity tree. Oversized, malformed, unreadable, truncated, or otherwise unscanned model-facing content is a hard blocker. Generated and self-authored drafts enter through the same `validateSkillContent` admission path.
- Skill Hub snapshots carry a versioned immutable scanner audit. Promptware findings, incomplete coverage, or stale scanner policy cannot be cleared by high-risk confirmation or lifecycle approval; non-revoke lifecycle operations rescan the exact hash-verified artifact.
- Chat scans every exact activated instruction after receipt/hash verification and scans the final rendered bundle. A finding fails turn preparation as `skill_security_blocked` with recovery action `review_skill_security` before any provider call. Stored failure evidence is limited to skill IDs, rule IDs, scanner version, and hashes. Clean results are cached only by scanner version plus instruction SHA-256. Workspace `PRODUCT.md` / `DESIGN.md` context documents appended by a skill route are scanned before injection and fail as `guidance_security_blocked` with recovery action `review_workspace_guidance`; the receipt carries the file name, rule IDs, scanner version, and hashes only.
- Each activated-skill receipt in the frozen capability profile lists the injected `modules` (name, relative path, SHA-256, bytes) and, only when the route appended workspace guidance, `contextDocuments` with `docType` (`product` or `design`), `scope` (`workspace`), the `sha256` and `bytes` of the full stored document, and `truncated`. The instruction bytes stay in the prompt; render-time re-reads must match these hashes or the turn fails closed. Profiles frozen before context documents existed omit the field and remain canonical-JSON-equal.

## Derived Views

The following are explicitly derived projections, not canonical truth:

- Mission Control session summaries and timeline rollups
- dashboard refresh topic inference
- replay-gap banners
- UI freshness smoothing indicators

Derived views should prefer explicit `links`, `eventClass`, and `eventAuthority` over payload scraping or keyword heuristics.

## Trusted Ops Authority Envelope

Trusted Ops views consume the Gateway-owned `RuntimeAuthorityProjectionResponse` from
`GET /api/v1/ops/runtime-authority`. The endpoint is an additive read model over existing
owners; it is not a new write authority and Mission Control must not recreate its
classifications from browser-side joins.

Every item uses one explicit authority class:

- `canonical_record`: a durable record from the domain owner, such as a durable run,
  approval/effect settlement, backup manifest, release certificate, config generation,
  or unresolved external side-effect ledger row.
- `derived_projection`: a server-side calculation over canonical fields, such as
  lease/heartbeat freshness, runtime-owner reconciliation, or UI materialization posture.
- `retained_signal`: a retained realtime event used for operator awareness. A contradicting
  signal is labeled `contradictory`; the canonical repository still wins.
- `inferred`: a read-time observation such as current process/build/filesystem identity.
  Inference never upgrades release or backup evidence.
- `unavailable`: the canonical owner, valid row, or required evidence could not be read.
  Unavailable items do not receive an invented canonical reference.

The envelope is server-authored and bounded. Clients may select a workspace only; they
cannot submit authority, owner, source, basis, freshness, or deep-link metadata. Workspace
records fail closed to the selected scope, while Citadel-wide process, mesh, backup,
release, and config observations are labeled with Citadel scope. References are semantic
route kinds rather than arbitrary URLs, so Mission Control can link only to existing run,
approval, release-evidence, and reconciliation views.

Important failure modes and tradeoffs:

- malformed legacy rows are omitted from trusted state and produce an `unavailable`
  posture instead of being guessed into a valid record;
- stale or expired worker leases are derived health projections, not execution-state
  rewrites;
- approval decisions and follow-on effect settlement remain distinct from their Mission
  Control materialization;
- backup trust is verified against an isolated staged copy so semantic verification cannot
  mutate the published artifact, and filesystem presence alone is never labeled verified;
- the response is a bounded recent operational window, not a replacement for repository
  retention, audit export, or full historical detail APIs.

## Migration Guidance

When touching old code:

1. Prefer adding explicit linkage and classification fields over adding more payload inference.
2. Preserve backwards compatibility for older rows/events where practical.
3. Keep canonical writes close to the owning repository or contract boundary.
4. Treat UI scraping helpers as compatibility fallbacks, not the primary path.
