# Agents in Chat, Projects and Capabilities Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Choose a saved agent in Chat, see where a conversation changed agent, rank a project's preferred agents first, and reach agents from the skills and tool groups they name.

**Architecture:** The chat's `agentId` preference and the record of each admitted message already exist. The composer writes the first and the thread response reads the second, so the conversation names the agent that was admitted and never the one chosen now. Preferred agents are one new JSON column on `chat_projects`.

**Tech Stack:** TypeScript, Fastify, SQLite and PostgreSQL storage, React, TanStack Query.

**Spec:** `docs/superpowers/specs/2026-12-30-agent-management-design.md` (Chat, Projects, Live comparison; Milestone 9)

## Global Constraints

- "The composer shows the active agent only when one is chosen. Switching applies to the next message and leaves a line in the conversation."
- "A project can list preferred agents, which rank first in pickers. Nothing starts automatically."
- An agent only narrows. Choosing one grants nothing.
- New screens load on demand: startup JavaScript has about 1,200 bytes left.
- No new announcements: the live-region limit is full.
- A version above 1.0.1-rc.53.

## Review Focus

- The chosen agent was archived or deleted: the composer still names the problem and offers another choice.
- A reply is still streaming: switching changes the next message, and the running reply keeps its agent.
- A message whose agent isn't known yet must not show "No agent".
- An agent test hides its names: its chats must not reveal them through the thread.
- A project lists an agent that was deleted: the picker and the editor skip it.

## Tasks

### Task 1: Preferred agents on a project

**Files:** `packages/contracts/src/chat.ts`, `packages/storage/src/{chat-project-repo,sqlite}.ts`, `packages/storage/src/postgres/migrations.ts`, `apps/gateway/src/routes/chat.projects.ts`, the project services, `packages/mission-control-shared/src/api/chat.ts`.

**Produces:** `ChatProjectRecord.preferredAgentIds?: string[]`, accepted by create and update. Left out means unchanged; `[]` clears. SQLite migration 307 and PostgreSQL 261 add `preferred_agent_ids_json TEXT`.

- [ ] Failing repository test: saves, trims, removes repeats, keeps order, clears, and leaves the list alone when another field changes. Unreadable JSON reads as no list.
- [ ] Implement, rebuild `dist`, update the two exact-number tests and the migration baseline. Run both databases.

### Task 2: The agent of each message in the thread

**Produces:** `AgentActivityRepository.listTurnAgents(sessionId): Array<{ turnId: string; agentId: string; name?: string }>` for origin `chat` only, and `ChatThreadTurnRecord.agent?: { agentId: string; name?: string } | null`. `null` means no agent. The field is absent when the chat never used one.

- [ ] Failing storage test (chat rows only, name absent after deletion) and Gateway integration test (agent, switch, none).
- [ ] Implement in `chat-message-route-runtime.ts` and `chat-thread-utils.ts`.

### Task 3: Choose an agent in the composer

**Files:** threaded-surface-core composer props; `areas/chat/agents/{ChatAgentChip,ChatAgentDialog,ChatAgentLine}.tsx`, `chat-agents.ts`.

**Produces:** `currentAgentId?: string`, `onSetAgent?: (agentId: string | null) => Promise<void>` on the session surface props.

- [ ] Failing tests: the + menu opens the choice; project agents come first; the chip shows only with an agent; an unavailable agent is named as such; the line appears where the agent changes.
- [ ] Implement. The phone's Message options use the same row and dialog.

### Task 4: Project editor and capability links

- [ ] `ProjectEditor` gets a list of agents to prefer, and `ProjectDetail` names them.
- [ ] `SkillPanelDetail` and `ToolGroupPanel` list the agents whose own settings name that skill or limit that group, each linking to the agent.

### Task 5: Live comparison

- [ ] Run all eight roles, the eight extra templates and the generalist on one model: the shared assignment and three unrelated ones, three times each, scored blind. Record failures and cost in `docs/`.
- [ ] Remove each extra template that doesn't beat the generalist on two unrelated assignments.

### Task 6: Finish

- [ ] Docs, changelog, version. Full app, Gateway and storage suites, lint guards, metrics, `verify:surface:regression`, and rendered checks in both themes at desktop and phone width.
