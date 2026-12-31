# Agent configuration revisions (Milestone 1)

**Goal:** every saved change to an agent profile is kept as an exact, numbered version that can be read or restored, and an agent's current settings can be copied into a new agent.

**Spec:** [Agent Management](../specs/2026-12-30-agent-management-design.md), sections 6.1, 6.2, 9 and 10.

**Architecture:** `agent_profiles` stays the one live record and gains `revision`. A new append-only `agent_profile_revisions` table holds each version. The profile repository writes both in one transaction. The Gateway exposes history, restore and duplicate on the existing agent routes. The Agents screens arrive in Milestone 5.

## Differences from the spec

- **The configuration holds only what works today:** name, title, summary, specialties, suggested tools, aliases, composer preset and specialist instructions. Model, skills, tools, context, delegation and limits join the schema in the milestone that enforces them. Accepting them now would store settings that do nothing.
- **No `config_json` on the head.** The existing columns already hold these fields. A second copy could disagree with them.
- **History starts without an SQL backfill.** SQLite has no SHA-256 function. The Gateway records a first version for each existing profile when it starts, and an update records it if the start did not.
- **A profile changed by an older GoatCitadel** (after a rollback) no longer matches its newest version. The next start or edit records the profile as it is, as a new version marked `recorded`.

## Rules

- A version is never updated. Deleting a custom agent permanently deletes its history.
- `specialist: null` means "no custom instructions". For a built-in role it means the instructions shipped with the installed release, so restoring it follows today's defaults.
- Restoring writes a new version, unless the profile already matches the chosen one. It goes through the same secret and unsafe-text checks as an edit, and the same stale-edit guard.
- Archiving, unarchiving and saving without a change create no version.
- A copy keeps the settings and custom or built-in instructions as its own text. It gets a new role ID and no aliases, because aliases identify the original.
- The Gateway sets who made a change from the signed-in actor. A client cannot supply it.
- A version whose stored text does not match its hash is refused.

## Tasks

1. **Contract** (`packages/contracts/src/agent-config.ts`): `AgentConfigSchema`, `AgentRevisionSummary`, `AgentRevisionRecord`, `agentConfigFromProfile`, `changedAgentConfigFields`. `AgentProfileRecord.revision`.
2. **Storage:** SQLite migration 300 and PostgreSQL 254 (`agent_profile_revisions`), `AgentProfileRevisionStore`, and transactional create, update, duplicate and restore in `AgentProfileRepository`. The same tests run on SQLite, new PostgreSQL and upgraded PostgreSQL.
3. **Gateway:** `GET /agents/:id/revisions`, `GET /agents/:id/revisions/:revision`, `POST /agents/:id/revisions/:revision/restore`, `POST /agents/:id/duplicate`.
4. **Docs, version and checks:** specialist guide, changelog, version bump, migration parity, architecture metrics, focused and package tests.
