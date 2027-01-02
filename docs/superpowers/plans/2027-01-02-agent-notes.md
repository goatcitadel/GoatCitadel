# Agents' Own Notes Implementation Plan

**Goal:** An agent can keep notes that no other agent, project or workspace can read.

**Architecture:** A new `access.memory` value, `own`, closes shared memory and opens a separate `agent_notes` table through the same memory tools. The Gateway takes the owner from the agent the message was admitted with, never from a request. Chats that contain notes are marked in `agent_note_chats`, so their text doesn't reach shared memory or other chats.

**Spec:** `docs/superpowers/specs/2026-12-30-agent-management-design.md` (6.8 Memory; Milestone 10)

## Decisions

- **A separate table, not an owner column.** Recall, vector search, consolidation, learning and memory files never read it, so none of them needs a filter that could be forgotten.
- **The same tools.** `memory.write`, `memory.upsert`, `memory.read` and `memory.search` use the notes. Policy, approvals, consent and the secret check stay as they are.
- **The chat decides the scope.** Workspace and project come from the chat, and a write is refused when either changed after its review.
- **Marked chats.** A note in a chat could leave through `session.search`, learning, consolidation, a side chat or a copy. Marking the chat closes all of them.
- **Workers have no notes.** A worker's answer joins another agent's chat, which would carry the notes with it.

## Tasks

- [x] Contracts: `own`, the layer's `memoryOwner`, `agentNoteAccess`, note records.
- [x] Storage: SQLite migration 308 and PostgreSQL 262, `AgentNoteRepository`, deletion with the agent. The same tests run on SQLite and on a new and an upgraded PostgreSQL database.
- [x] Policy: only the named owner gets the memory tools; approvals are bound to the agent.
- [x] Gateway: owner from admission, notes through `MemoryLifecycleService`, marks, learning off in marked chats, routes to list and delete.
- [x] Mission Control: the memory choice, the list of notes, and the summary of what the agent gets.
- [x] Leak tests through the running Gateway (`apps/gateway/src/agent-notes.integration.test.ts`): another agent, no agent, another project, shared memory, earlier-chat search, a copy of the chat, and a caller that names an owner.
- [x] Docs, changelog and version.
