# Agent Tool Ceiling Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the Gateway a server-written agent ceiling that can remove tools or force an approval, and that no rebuilt policy context can lose.

**Architecture:** `ToolPolicyActorContext` gains `agentCeiling`, a list of layers. A tool must pass every layer, so combining a parent and a worker means joining their lists and can only narrow. The policy engine checks it after the permission-profile ceiling. One contracts helper carries it wherever the Gateway rebuilds a context.

**Tech Stack:** TypeScript, zod 4, vitest.

**Spec:** the agent management design (approved 2026-12-30, committed separately), section 6.4 and Milestone 3.

## Scope

This is Milestone 3's tool ceiling. Nothing on `main` creates a ceiling yet, so existing behaviour must not change. The skills list and memory modes from Milestone 3 need the resolver, so they move to Milestone 2's plan. Every other milestone gets its own plan when its dependency has landed.

## Global Constraints

- The ceiling can deny a tool or force an approval. It has no way to allow one.
- A grant, local operator override, bypass mode or approved Code Mode run cannot lift it.
- Clients cannot supply it. No route schema gains the field.
- `agentId` stays `assistant`, so existing grants keep working.
- A present but unreadable ceiling denies every tool.
- Do not edit any file changed in the `specialist-roles` worktree.
- No new dependency or migration. No commit without the owner's authorization.

## Review Focus

- An approved action is replayed after its context is refreshed: it must keep the ceiling it was asked under (Task 3).
- A saved ceiling is damaged or from a newer version: deny, never ignore (Tasks 1 and 2).
- An "always ask" tool is reached through a batch or a remembered grant: it must still ask on its own (Task 2).
- An agent schedules work for later, where its limits are not carried yet: refuse with a clear message (Task 4).
- A connected service is called as `mcp.invoke` with the real tool named in the arguments: rules for the real name must apply (Task 2).

### Task 1: Ceiling contract

**Files:** create `packages/contracts/src/agent-tool-ceiling.ts` and `agent-tool-ceiling.test.ts`; modify `policy.ts` (`ToolPolicyActorContext`), which also re-exports the new module so that `index.ts`, changed in the specialist-roles worktree, stays untouched.

**Interfaces, produces:**

```ts
interface AgentToolCeilingLayer {
  source: string;        // "agent:<id>@<revision>" or "test:<level>"
  allow?: string[];      // absent = inherit; [] = no tools
  deny?: string[];
  alwaysAsk?: string[];
}
interface AgentToolCeiling { version: 1; layers: AgentToolCeilingLayer[] }
readAgentToolCeiling(value: unknown): AgentToolCeiling | undefined       // undefined when unreadable
combineAgentToolCeilings(...values: unknown[]): unknown                  // absent values skipped
carryAgentToolCeiling<T extends object>(rebuilt: T, ...sources: unknown[]): T & { agentCeiling?: AgentToolCeiling }
```

- [ ] Write failing tests: a valid value round-trips; an unknown key, unknown version or empty `layers` is unreadable; combining keeps both layers and removes exact duplicates; one unreadable value makes the result unreadable; carrying adds no key when no source has one, and joins the ceilings of `rebuilt` and each source.
- [ ] Run `pnpm exec vitest run src/agent-tool-ceiling.test.ts` in `packages/contracts`. Expect a missing-module failure.
- [ ] Implement with a strict zod schema. Rerun and expect a pass.

### Task 2: Engine enforcement

**Files:** create `packages/policy-engine/src/agent-ceiling.ts` and `engine.agent-ceiling.security.test.ts`; modify `engine.ts`.

**Interfaces, produces:** `evaluateAgentCeiling(value: unknown, toolNames: readonly string[]): { denied?: { code: string; reason: string }; asks: boolean }`. Reason codes `agent_ceiling_deny`, `agent_ceiling_unreadable` and `agent_ceiling_requires_approval`.

- [ ] Write failing tests: a tool outside `allow` is denied; `deny` beats `allow`; two layers must both allow; an allow grant, an active override and an approved Code Mode run change none of these; the ceiling cannot allow a globally denied tool; `alwaysAsk` asks under bypass, a grant and an approved Code Mode run; an unreadable ceiling denies; MCP rules match the real tool name; an `alwaysAsk` member cannot join a batch review; with no ceiling the result is unchanged.
- [ ] Deny after the permission-profile check. Set `requiresApproval` after the last step that can clear it, and exclude the reason code in `isBatchReviewableAccess`.
- [ ] Run the new file and the whole package. Expect a pass.

### Task 3: Carry it through every Gateway rebuild

**Files:** `gateway-service.ts` (`enrichToolPolicyContext`, `enrichMcpInvokePolicyContext`), `gateway/pending-tool-approval-policy.ts`, `chat-turn-stream-service.ts` (`executeDelegatedPlanStep`), `capability-system-service.ts` (`serializePolicyContext`, `deserializePolicyContext`), and their tests.

- [ ] Write a failing test for each, asserting the exact ceiling survives. Cover ordinary and scheduled approval replay, and an unreadable value staying unreadable.
- [ ] Use `carryAgentToolCeiling` at each site. Rerun and expect a pass.

### Task 4: Refuse paths that cannot carry it yet

**Files:** `remote-worker-chat-admission-authority.ts`, `remote-worker-chat-placement-service.ts`, `gateway/schedule-tool-support.ts`, `media-generation/video-generation-preapproval.ts`, and their tests.

- [ ] Write failing tests: a turn with a ceiling is never placed remotely; `schedule.manage` create is refused with "This agent can't schedule work yet, because its tool limits wouldn't apply later."; a video request is not pre-approved.
- [ ] Implement and rerun.

### Task 5: Explain and document

**Files:** `chat-capability-scout.ts`, `mcp-admission-tool-policy-guard.ts`, `docs/ENGINEERING_HANDBOOK.md` only if the pending work does not touch it (it does, so the note waits for Milestone 1).

- [ ] Treat `agent_ceiling_deny` as an access denial in the scout, with a test.
- [ ] Run typecheck, lint, the affected suites, `verify:gateway:async-boundary` and the architecture metrics. Then get an independent security review.

## Added after the independent review

- A child turn can run without durable execution. `chat-turn-entry-service.ts` now passes the parent's ceiling to the first run, the reflection retry and the fan-out executor.
- A browser errand's own web search now runs under the ceiling of the agent that started it.
- An approval is no longer reusable by a caller whose ceiling differs from the one it was given under.
- The number of layers has no upper bound, so deep delegation cannot make a ceiling unreadable.

## Integration requirements

For the specialist-roles owner:

- `ChatDelegationService` resolves a fresh context for ordinary workers, so a parent's ceiling is lost there. The file is being edited in that worktree. Milestone 2 must carry the ceiling there before any agent can have one.

For Milestone 2, before it stamps a ceiling:

- Carry it through confirmed delegation, durable fan-out, research runs, goals and proactive actions (`chat-proactive-service.ts`). These pass ids and resolve a fresh context.
- Decide what the Agents editor offers for `browser.errand`. An errand browses with its own actions, so allowing it is wider than allowing `browser.navigate`.
- Do not offer "always ask" for `project.files.list`, `read` or `save`. Those tools refuse any separate approval, so the rule would block them.
- Allowing `mcp.invoke` admits every connected tool, as it does for permission profiles. The editor should list the connected tools by name.
- The resolver must add tool lookup and batching to an "only these tools" list, or the agent cannot find its own tools.
