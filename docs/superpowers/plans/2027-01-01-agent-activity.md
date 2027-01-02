# Agent activity and feedback (Milestone 7)

**Goal:** show what each agent worked on, what came of it and what it used, from saved records only, and let a person say whether a run helped.

**Spec:** [Agent Management](../specs/2026-12-30-agent-management-design.md), section 6.13, and the Activity view of its [mockups](../specs/2026-12-30-agent-management-mockups.html).

## Where each figure comes from

`agent_executions` has one row per admitted reply or delegated step. Everything else is joined when it is read, so nothing is copied and nothing can drift.

| Shown | Record |
| --- | --- |
| Assignment | The message that was sent, or the step's own objective |
| Status | The saved turn. For a worker, its step, and its turn while it waits |
| Time | From start to end, waits for you included |
| Tokens and cost | `model_usage_events` of the turn. For a worker, of its own chat, so a second try counts |
| Tools and approvals | `chat_tool_runs`, and the decision saved on each approval |
| Skills and version | What was frozen when the run was admitted |

## Rules

- A finished run reads "Finished", never "Succeeded". The page says what that means.
- A cost is complete only when every recorded model call has one. Otherwise the run reads "Unknown", or "At least" when part is known. A total never hides the runs it leaves out.
- Totals cover every run that matches the filters, not just the page on screen.
- A worker's cost is its own. It is not added to the run that started it.
- Work from before this feature has no agent link. The page says so and never counts it as zero.
- Tests stay out unless asked for. One whose names are still hidden stays out even then, because the row would say who answered.
- A rating is a person's opinion of one ended run. It changes nothing about the agent and is never sent to a model. Tests keep their own scores.
- Deleting a chat deletes its runs here too. Deleting an agent does not.
- No limit on how far back the page goes. It opens on the last 7 days and loads 50 runs at a time.

## Tasks

1. **Contracts.** `agent-activity.ts`: statuses, filters, a run, its details, totals, a rating.
2. **Storage.** Four rating columns on `agent_executions` (SQLite 306, PostgreSQL 260), and `AgentActivityRepository` with the same tests on SQLite, a new PostgreSQL database and an upgraded one.
3. **Gateway.** `GET /api/v1/agent-activity`, `GET /api/v1/agent-activity/:executionId`, `PUT /api/v1/agent-activity/:executionId/rating`.
4. **Activity tab.** Filters kept in the address, totals, the list, one run in a side sheet with its rating, and an Activity action on each agent.
5. **Docs, version 1.0.1-rc.41, rendered checks** in both themes on desktop and phone.

Milestone 8 is built at the same time on its own branch. It owns templates, import and export, and adds no migration.
