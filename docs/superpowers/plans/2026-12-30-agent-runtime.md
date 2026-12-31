# Agents in Chat and delegation (Milestone 2)

**Goal:** a chat can use a saved agent, a delegated worker names the exact agent version it ran with, and work in progress keeps that version through a restart, an edit or a deletion.

**Spec:** [Agent Management](../specs/2026-12-30-agent-management-design.md), sections 6.1, 6.3, 6.7, 9 and 10.

**Architecture:** `agent-runtime-resolver.ts` is the only code that turns a saved agent into runtime input. Chat admission calls it once and stores the result in the turn's immutable feature references. Delegation calls it when it saves a plan and freezes the instructions in the step, as it did before. The storage layer writes an `agent_executions` row, which names the exact version, in the same transaction as each of those.

## Differences from the spec

- **Instructions only.** The resolver returns instructions and a reason for each saved setting that isn't used. Model, tool ceiling and limits join it in the milestones that enforce them.
- **A delegated step's version is stored only in `agent_executions`.** Its `specialist` entry already holds the full instructions. An older release refuses a step whose snapshot has a new key, so adding one would break its delegation history after a rollback.
- **The agent for a chat is a chat preference**, `agentId`. The composer picker is Milestone 9. Until then it is set with the existing preferences request.
- **Tone is not in the configuration yet**, so the default personality still applies beside the agent.

## Rules

- A chat's agent applies from the next message. A message already admitted keeps its frozen agent.
- An archived, deleted or unsafe agent stops the turn with a reason. The Gateway never quietly answers without it.
- Setting a chat's agent checks it the same way, so a bad choice is refused at once.
- The agent does not apply to heartbeats, delegated workers in their own chats, or older turns with a bound capability profile.
- Instructions are guidance. They add no tools, grants or model settings, and the request to the policy engine is unchanged.
- An `agent_executions` row says that work was admitted. It never says that it succeeded. Rows go when the chat is deleted, and stay when the agent is.

## Review focus

1. An agent edited, archived or deleted between admission and a recovery: the frozen instructions are used.
2. A chat's agent cleared or changed between admission and recovery: the admitted agent is used, including on short lookup questions, which get a cut-down prompt.
3. A turn with an agent and no provider route that can be verified: admitted without pinning a route.
4. A small local model: the compact prompt must not drop the agent, and the agent must not change which tools are offered.
5. An agent name with line breaks: it cannot start a section of its own.

## Tasks

1. **Contract** (`packages/contracts/src/agent-runtime.ts`): `AgentReferenceSchema`, `FrozenChatAgentSchema`, `renderChatAgentInstructions`, `AgentRuntimePreview`. `agent` in `chatTurnFeatureReferencesSchema`. `agentId` in the chat preferences.
2. **Storage:** SQLite migration 301 and PostgreSQL 255 (`agent_runtime`: `agent_executions` and `chat_session_prefs.agent_id`). `AgentExecutionStore`, called by `bindFeatureReferences` and by the delegation step's `create`. Tests on SQLite, new PostgreSQL and upgraded PostgreSQL.
3. **Resolver** (`apps/gateway/src/services/agent-runtime-resolver.ts`): `resolveChatAgent`, `resolveDelegatedAgents`, `previewAgentRuntime`. `GET /api/v1/agents/:agentId/effective` returns the preview.
4. **Chat:** the preference check, admission, and the instruction layer beside the personality.
5. **Delegation:** the agent reference with each new step.
6. **Proof through a real Gateway:** provider requests captured for a chat with an agent, a changed agent, a cleared agent and an archived one, and a durable replay after an edit and a deletion.
7. **Docs, version and checks:** specialist guide, runtime state model, changelog, version bump, `verify:durable:recovery`, migration parity, architecture metrics.
