# Agent tools, skills and memory (Milestone 3)

**Goal:** an agent can limit its tools, its skills and its use of memory. The Gateway enforces the limits in the chat, in every worker the chat starts and in work that runs after the answer.

**Spec:** [Agent Management](../specs/2026-12-30-agent-management-design.md), sections 6.2 to 6.5, 6.8 and 10. It builds on the [tool ceiling](2026-12-30-agent-tool-ceiling.md) and [agents in Chat](2026-12-30-agent-runtime.md).

**Architecture:** one carrier for all three. A layer of `agentCeiling` gains `skills` and `memory` beside its tool rules. The resolver builds a layer from the saved agent and freezes it with the turn. Every place that already carries the ceiling then carries all three, layers only ever narrow, and a damaged ceiling denies everything. Work that runs after the answer reads a mark on the turn's trace instead, because it has no request.

## Differences from the spec

- **Memory needs more than the chat setting and tool denies.** Learning, consolidation, maintenance, the flush before compaction and commitments all run later. They read the chat's current setting, which knows nothing about the agent. Each turn therefore keeps its own mark: the trace's memory mode can be `read_only`, which no setting or request can choose.
- **Skills are not filtered only inside `WorkspaceTurnSkills`.** It is asked by workspace and chat and can't see the agent, so callers pass the list to it.
- **"Always use" doesn't count as the user naming a skill.** A named skill that doesn't fit the budget stops the message. An "always" skill that doesn't fit is left out and reported.

## Rules

- A limit can remove access or force an approval. It never adds any.
- No section means inherit. An empty "only" list means none.
- A turn uses the limits it was admitted with. A retry or edit is a new message and uses the current ones.
- A worker gets its parent's layers plus the layer of its own agent.
- A heartbeat runs without the agent but keeps its limits. If the agent can't be used, the heartbeat doesn't run.
- Delegation started by a command or a request, with no turn behind it, uses the limits of the chat's current agent. A caller that forgets to pass limits gets those too, never none.
- Skills are stored by exact `skillId`. A name could match a skill from another source.
- An "only these tools" list always keeps the tools a turn needs to find its tools, ask the user and return a result. It never adds `mcp.invoke`, `code_mode.request`, `agent.fanout`, `browser.errand`, `desktop.errand` or `schedule.manage` without saying so.
- "Always ask" is refused for `project.files.list`, `project.files.read` and `project.files.save`, which can't take a separate approval.
- A turn with limits isn't placed on a remote worker.

## Limits to state in the guide

- Memory settings cover GoatCitadel's own memory. A file, shell or connected tool can still reach a memory file or an outside store unless it is denied too.
- "Off" also removes `session.search` and `session.history`, so the agent can't search the current chat's older messages.
- The skill list controls loading. It doesn't stop a file tool from reading a skill's folder.
- Allowing an errand or `mcp.invoke` is wider than allowing one browser or connected tool.

## Tasks

1. **Contract.** `agent-access.ts`: strict `AgentAccessSchema` with optional `tools`, `skills` and `memory`. `AgentConfigSchema` gains optional `access`, absent when unset so existing version hashes don't change. The ceiling layer gains optional `skills` and `memory`. Helpers: `agentSkillAllowed(ceiling, skillId)` and `agentMemoryAccess(ceiling)`, which returns `{ read, write }` and denies both when unreadable. `FrozenChatAgentSchema` gains optional `limits` (the layer) and `alwaysSkills`.
2. **Storage.** SQLite 302 and PostgreSQL 256: `agent_profiles.access_json`. The turn's mark needs no column. Versions, restore and duplicate carry `access`. An update that omits it keeps it.
3. **Policy engine.** `evaluateAgentCeiling` denies memory writers under "read only", and memory writers and readers under "off".
4. **Resolver.** Saved access becomes one layer named `agent:<id>@<revision>`. Tool groups expand here. The preview lists what applies, and each skill that won't load with its reason.
5. **The turn.** One helper joins the request's ceiling with the frozen agent's layer. The runner, the reflection retry, both fan-out paths, orchestration and the remote placement check use it. "Off" sets the turn's memory mode and leaves out the operator profile, without touching the chat's saved setting.
6. **Skills.** Filter selection, the prompt's skill list, `skills.read`, `capabilities.search` and `capabilities.explain`. Naming a skill the agent leaves out continues without it and says so.
7. **Workers.** `runChatDelegation` takes the parent's ceiling, adds the worker's own layer and stores both in the child's durable request, in a full policy context so that resume accepts it. Confirmed plans, durable fan-out, commands, research and proactive actions follow the rules above.
8. **After the answer.** The turn's mark stops natural capture, background review, learned skills, commitments, maintenance, consolidation, the flush before compaction and what a delegation run learns.
9. **Existing defect.** Workspace memory maintenance reads chats whose memory is off. It must skip those chats, and marked turns inside the others.
10. **Docs, version 1.0.1-rc.18 and checks.** Specialist guide, runtime state model, changelog, `verify:durable:recovery`, `verify:runtime:truth`, migration parity, PostgreSQL tests, architecture metrics and an independent security review.

## Tests that decide it

- A read-only turn, then the agent is removed from the chat, then every background job and a compaction run: no proposal, learning, skill, commitment or file comes from that turn. The same chat's other turns still teach.
- A chat limited to one tool delegates in each way there is: no worker can call another tool, including after a restart.
- A reflection retry keeps the limits.
- "Off": the captured model request has no memory, no learnings and no operator profile.
- A skill outside the list can't arrive by name, by trigger, as a dependency, through `skills.read` or through search.
- A damaged limit denies tools, skills and memory. It never falls back to inherit.
- With no limits set, requests, tool lists and existing version hashes are the same as before.
