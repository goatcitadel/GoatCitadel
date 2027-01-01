# Agent testing (Milestone 6)

**Goal:** give several agents the same assignment, compare what really comes back, and score it, without a test touching real work.

**Spec:** [Agent Management](../specs/2026-12-30-agent-management-design.md), section 6.11, and the Testing view of its [mockups](../specs/2026-12-30-agent-management-mockups.html).

## How a test is kept apart

- Each candidate gets a hidden chat (`origin: "system"`, not in history). That origin already skips learning, memory capture, follow-through, heartbeats, goals and search.
- The Gateway stores the candidate's frozen agent and the test level before it sends anything, keyed by that chat. Admission reads them by session ID, so no request can choose or change them, and a later message in the same chat stays limited.
- The level is one more `AgentToolCeiling` layer. Layers only narrow, and the policy engine checks every layer on every tool call.
- No grants are added. Prompt packs add two-hour grants, so nothing of theirs is reused here.

| Level | Ceiling layer |
| --- | --- |
| Answer only | no tools |
| Read only | a fixed list of reading tools; anything that would need an approval is refused (`approvals: "refuse"`, new) |
| Real tools | everything the agent may use, except delegation, messages, email sending, webhooks, schedules and questions to the user |

Every layer also says `memory: "read_only"`. Real tools needs `confirmRealTools: true` in each request.

Connected services (MCP) can send messages under names the Gateway can't classify. They are off in the first two levels. With Real tools they follow the normal approvals, and the page says so.

## Rules

- A result comes only from the saved turn: its answer, model, usage, tool calls and status. A finished turn reads "Finished", never "Passed". Missing cost reads "Unknown".
- Blind review is done by the Gateway. Until scores are saved, or the names are shown without scoring, it returns no name, model, cost or instructions for a candidate, and the order is shuffled.
- The unsaved draft lives on the test. It never becomes a version, and its run isn't recorded against the agent.
- A test doesn't count as a run of the agent. `agent_executions.origin` is `test` and the card's count leaves it out.
- Tests stay out of Work. A test's durable runs carry `agentTestRunId`, and the run history leaves them and their follow-up steps out.
- A tool that Read only doesn't offer leaves no record, because the model never sees it. Only a call that was made and refused is listed.
- A failed turn has an error and no answer. Chat's own failure notice isn't shown as what the agent wrote.
- No cap on the number of candidates or the length of a run. Three candidates run at a time and the others wait. When one of them uses a local model they take turns, because they share one computer.
- A Gateway restart must not leave a test "running" forever. A turn that survives is read from its saved record; a candidate that was never sent reads "Not run".

## Tasks

1. **Contracts.** `agent-testing.ts` (levels, candidates, runs, cases, reviews), `approvals: "refuse"` on a ceiling layer, `agentTest` in a turn's references. A test with no agent in that reference is a draft or has no agent.
2. **Storage.** `agent_test_cases`, `agent_test_runs`, `agent_test_results`, `agent_test_reviews` (SQLite 305, PostgreSQL 259), and the `test` origin.
3. **Enforcement.** The refusal in the policy engine and the binding at admission. Tests attempt a write, a send, a memory change and a delegation at each level.
4. **Service and routes.** Freeze candidates (saved, older version, draft, none), estimate, run, stop, read, score, model opinion, saved tests, delete.
5. **Testing tab.** New test, results, scoring, saved tests, recent tests, and the Test actions in the editor, history and cards.
6. **Docs, version, rendered checks** in both themes on desktop and phone, then one small real-model test with its estimate and recorded cost.
