# Agent models and limits (Milestone 4)

**Goal:** an agent can name its model, thinking level and backup models, and can limit the cost, minutes and tool calls of one run. The Gateway applies them in Chat and in delegated workers.

**Spec:** [Agent Management](../specs/2026-12-30-agent-management-design.md), sections 6.2, 6.3, 6.6 and 6.10. It builds on [agent limits](2026-12-31-agent-access-limits.md).

**Architecture:** three carriers that already exist.

- **Chat model.** Picking an agent copies its model, thinking level and backups into the chat's own settings, in the same write. A later choice in the chat replaces them. Mission Control sends the chat's saved model with every message, so a hidden default would never apply, and the screen, the preflight and the answer now can't disagree.
- **Worker model.** The planned step stores its provider and model in the columns it already has when it uses its agent's own; otherwise they stay empty and the run's apply. The thinking level comes from the agent version the step was planned with.
- **Run limits.** A layer of `agentCeiling` gains `run`. Every path that carries tool limits then carries these too, and the lowest value across the layers applies.

## Differences from the spec

- **The model is copied when the agent is picked.** Editing the agent's model later doesn't change chats that already use it. Its instructions and limits still apply from the next message.
- **Temperature and maximum output are left out.** Many current models refuse a temperature while they think, and an ordinary turn continues a reply that was cut off, which would defeat an output limit. Neither would do what its label says.
- **Backup models don't run for workers.** The Gateway refuses backups for every delegated turn today. That rule stays.
- **A closing answer may follow the cost limit.** The run keeps its work and writes up what it found, as goals do. A run can therefore pass its limit by the call that reached it and one closing answer.

## Rules

- Both sections are optional and absent when unset, so existing version hashes don't change.
- Limits take any positive amount and are off by default. Tool calls are a whole number.
- Provider and model are always set together.
- Picking the agent the chat already uses changes nothing. A model named in the same request wins over the agent's.
- Leaving an agent, or switching to one without a model, returns the chat to the global default only if the chat still has the old agent's model. A model the user chose stays.
- When the agent sets no thinking level and the model doesn't support the chat's, the nearest supported lower level is used.
- For workers: a model that differs from the chat's saved one is an explicit choice and wins. The chat's own model, which Mission Control always sends, is not.
- A worker of a chat on a local model uses a cloud model only if its agent allows it (`allowLocalToCloud`). Otherwise it uses the chat's model. Wards still apply either way.
- Fan-out helpers and the workspace explorer keep the parent's model. They have no saved agent.
- A resumed step uses its stored request. Its siblings use the run's model and their own, never the resumed step's. A step stores a model only when it uses its agent's own; otherwise the run's applies.
- A confirmed plan names each worker's own model. If that model changes before "Run this plan", the plan must be requested again.
- Cost counts recorded cost, or tokens at the API price for a subscription, as goals do. A call without a price counts as 0.
- A run's cost includes the helpers it started. A worker is also held to its parent's limits.
- Minutes count from when the reply starts, or resumes after an approval, as the existing reply limit does.
- Run limits hold in Quick mode, in workers and in sustained coding, where reply limits don't all apply.

## Tasks

1. **Contract.** `agent-model.ts`: strict `AgentModelSchema` `{ providerId?, model?, thinkingLevel?, fallbacks?, allowLocalToCloud? }` (provider and model together, at most `MAX_CHAT_PROVIDER_FALLBACKS`, distinct) and `AgentRunLimitsSchema` `{ costUsd?, minutes?, toolCalls? }`, each refusing an empty object. `AgentConfigSchema` gains optional `model` and `limits`. The ceiling layer gains optional `run`. Helper `agentRunLimits(ceiling)` returns the lowest of each value.
2. **Storage.** SQLite 303 and PostgreSQL 257: `agent_profiles.model_json` and `limits_json`. Versions, restore and duplicate carry both. An update that omits one keeps it. A damaged value makes the agent unreadable, as `access_json` does.
3. **Resolver and routes.** Limits join the agent's layer. Create and update accept both sections. The preview reports a provider that isn't set up and a model or thinking level that isn't available.
4. **Chat settings.** `persistChatSessionPrefs` applies the rules above.
5. **Workers.** Route per step at planning, on resume and in confirmed plans.
6. **Run limits.** A clock for the agent beside the reply-limit clock, checked in the same places. `replyStop: "agent_limit"` with its own text, so nothing sends the user to the reply-limit setting. A cost check where the goal limit is checked.
7. **Docs, version 1.0.1-rc.20 and checks.** Specialist guide, runtime state model, changelog, migration parity, PostgreSQL tests, `verify:durable:recovery`, `verify:runtime:truth`, architecture metrics, Mission Control build and startup size, and an independent review.

## Tests that decide it

- Pick an agent with a model, send without naming one: the captured provider request has the agent's model and thinking level. Change the model in the chat: the next request has the new one, and the agent stays.
- Leave the agent: the chat returns to the global default. With a model the user chose, it doesn't.
- Two workers with different models: each captured request has its own. One waits for approval and resumes: the other still gets its own.
- Mission Control's request, which names the chat's model, still gives each worker its agent's model.
- A local chat with a cloud worker: the worker stays local without consent.
- A worker, a Quick turn and an ordinary turn each stop at the agent's tool-call, minute and cost limit, keep their results and name the agent's limit.
- The lower of the reply limit and the agent's limit applies, in both orders.
- With neither section set, requests, saved versions and hashes are the same as before.
