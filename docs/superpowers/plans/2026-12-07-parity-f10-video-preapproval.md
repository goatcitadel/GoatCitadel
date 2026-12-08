# F10 Video Preapproval Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement these steps in order.

**Goal** — Let an operator explicitly authorize a small number of follow-up video jobs in the conversation, with visible cost limits and durable audit evidence.

**Architecture** — The video approval card offers a dedicated, authenticated decision. The Gateway records a revocable, time-limited tool grant derived from the canonical approval and allocates its two follow-up slots through deterministic durable-run IDs. The policy engine still evaluates every invocation and the video workflow rechecks the recorded authority before submitting to a provider.

**Tech stack** — Fastify, TypeScript, existing Tool Grants and durable run repositories, SQLite and PostgreSQL, React Cockpit, Vitest, Playwright.

**Spec** — [1.0 parity program, F10 Task 10.4](./2026-12-03-parity-1-0-program.md).

## Scope and limits

- Work in the existing F10 worktree. Use low process priority, at most two Vitest workers, and one heavy local job at a time.
- Keep the tool at caution. One-click per-job approval remains the default and the fallback.
- Offer two follow-up videos for one hour in the current workspace and conversation. Each estimate must be at or below the approved quote, with the same provider and model. Display the aggregate estimate for the current and follow-up videos in the decision.
- Only current, directly initiated, trusted Chat turns qualify. Maintain deny-wins, Ward and other applicable review floors, provider selection, usage and budget checks, and remote-hardened restrictions.
- Expose revocation through the existing Tool Grants owner. Log creation, use, expiration evidence and revocation against the source approval and durable job identifiers.
- Review the approval card mockup before editing its visual controls. Use the same F10 PR for this work.

## Task A — Bind the operator decision to the quoted terms

- [ ] Add a route and service test for the authenticated opt-in. With the $3.20 OpenRouter quote, the server owns the two follow-up slots, the one-hour expiry, a $6.40 estimated follow-up total and a $9.60 estimated total including the current video. Assert the normal approval routes still approve only one video. Assert rejection for a stale decision, cross-chat replay, caller-provided terms, remote-hardened and untrusted context.
- [ ] Run the focused Gateway tests with one worker and confirm the missing decision is the failure.
- [ ] Add the dedicated operator decision to `apps/gateway/src/routes/llm.ts`. Resolve the ordinary one-time approval for the current video through its existing owner. Derive the grant terms server-side from its canonical quote, bind the grant to its approved source and workspace/session, and make retries idempotent by source approval. If grant creation fails after the current one-time approval, report the grant failure without reapproving that video.
- [ ] Bind the new grant to the existing revocation owner. Ordinary or wildcard grants and caller-supplied IDs must fail to qualify as video preapproval.
- [ ] Rerun the route and governance tests. Verify the initial video and the grant each have inspectable evidence.

## Task B — Claim and audit follow-up jobs

- [ ] Extend `apps/gateway/src/services/media-generation/video-generation-governance.test.ts` with eligible use, exhaustion, expired or revoked grant, mismatched scope/provider/model, an estimate above $3.20, untrusted/autonomous origin, Ward approval and deny grants. Run the suite and confirm that an otherwise eligible follow-up still requests per-job approval.
- [ ] Add tests in `apps/gateway/src/services/media-generation/video-generation-workflow.test.ts` for concurrent claims of the two slots and replay of one tool-run identity after restart. Three distinct attempts must yield at most two automatically authorized durable runs. An identical retry returns its own run. A competing request must never inherit the first request's reservation. Verify SQLite and real PostgreSQL serialization before closeout.
- [ ] In `video-generation-governance.ts`, verify grant scope, provenance, expiry and cents against the canonical quote. Preserve the policy-engine evaluation and use the explicit review path on mismatch. In the F10 video run owner in `gateway-service.ts`, claim a durable run ID derived from the grant ID and slot number. Validate the winning run's identity after an ID collision. Record the grant ID, slot and quote with the durable run and correlate usage with that run.
- [ ] Recheck scope, price, provider, revocation and approval floors immediately before provider submission. After dispatch, retain the existing durable mechanism for polling and saving an already-paid result. Never recycle a reserved slot after an ambiguous submission.
- [ ] Rerun the focused tests, including the existing video approval, usage budget, provider and restart regressions.

## Task C — Make the opt-in and remaining authorization visible

- [ ] Add an approval-card test in `apps/mission-control-next/src/cockpit/areas/chat/ChatBlockers.test.tsx` for default Approve once, opening without submitting the follow-up choice, and confirming the displayed limits. Cover failure and ambiguous response, and show the existing grant revocation affordance after success.
- [ ] Run the focused Cockpit tests and confirm the new choice is missing.
- [ ] Add the confirmation to the existing video approval card and use the authenticated decision endpoint. Display the provider, per-video estimate, estimated total, scope, and expiry before confirmation. After success, show remaining uses with a link to the existing revocation control.
- [ ] Rerun the tests and typechecks. Render both themes at 1440px and 390px. Check opening, cancel, confirming, exhaustion, revoke, and the ordinary approval path with fixtures.
- [ ] Update F10 evidence and contract in the parity closeout after verification. Publication stays in the F10 PR.
