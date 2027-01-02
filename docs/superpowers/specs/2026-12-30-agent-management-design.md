# Agent Management: research, architecture and plan

Status: approved by the owner on 2026-12-30. Built one milestone at a time (section 10). Each milestone's plan records where the build differs from this text.
Baseline: `main` at `92e8175e9`. Mockups: [`2026-12-30-agent-management-mockups.html`](./2026-12-30-agent-management-mockups.html).

## 1. Summary

GoatCitadel already stores agent profiles, but on `main` a profile has almost no effect. No Chat turn and no delegated worker loads one. Default tools are saved and never read. A role reaches a worker only as the words "Assigned role: X".

The uncommitted specialist-roles work fixes the first part: it gives each role a five-part procedure and sends it to delegated workers. This proposal builds on that work. It makes an agent one versioned configuration which the Gateway resolves, freezes and enforces everywhere an agent runs.

Four choices carry the design:

1. **One record.** Extend `agent_profiles` and add revisions. No second agent store.
2. **One frozen reference.** Each admitted turn or worker keeps the exact revision and hash it started with.
3. **One ceiling.** An agent's limits are a server-written ceiling that can only remove tools. It is checked where tools execute.
4. **One evaluator path.** Tests run the real Chat runtime under a stricter version of the same ceiling.

## 2. Dependency on the specialist-roles work

That worktree has 39 modified files and 5 new ones, all uncommitted, based on `1818b8ffb`. It adds:

- `AgentSpecialistSchema`: when to use, approach, verification, boundaries and handoff, with length limits.
- Written procedures for all eight built-in roles.
- `specialist: null` to restore defaults, and `expectedUpdatedAt` to stop lost updates.
- Secret and unsafe-instruction checks on saved text.
- A frozen copy on each delegation step, and a specialist picker for supervised delegation.

It has no database migration. It also changes the version to `1.0.1-rc.10`.

This proposal reuses all of that unchanged. It should land first, because Milestones 1, 2 and 5 edit the same files (`contracts/agents.ts`, `agent-profile-repo.ts`, `chat-delegation-service.ts`, `chat-turn-agent-runner.ts`, `LibraryAgentEditor.tsx`). Milestone 3 (the tool ceiling) can start in parallel.

## 3. What the other products do

| Product | Worth learning from | Gap we can beat |
| --- | --- | --- |
| [OpenClaw](https://docs.openclaw.ai/gateway/config-agents/entries-and-multi-agent) | Per-agent model with an explicit fallback list, skill list, tool allow and deny, and delegation targets. Shared templates [leave out memory and credentials](https://docs.openclaw.ai/concepts/agents-and-templates). | No documented agent testing or version history. Some state is [shared by default](https://docs.openclaw.ai/concepts/multi-agent). |
| [Hermes Agent](https://hermesagent.com/docs/user-guide/profiles) | Clone levels, exports without keys, and [updates that keep user state](https://hermesagent.com/docs/user-guide/profile-distributions). Children [cannot widen tools](https://hermesagent.com/docs/user-guide/features/delegation). | Its docs say profiles are not sandboxes. No documented testing. |
| [OpenAI Codex](https://learn.chatgpt.com/docs/agent-configuration/subagents) | A short routing description kept apart from the instructions. An agent file cannot exceed its parent. | File-based. No documented versioning, templates or evaluation for agents. |
| [Claude Code](https://code.claude.com/docs/en/sub-agents) | The richest agent file. [Plugin evals](https://code.claude.com/docs/en/plugin-evals) repeat each case, compare with a baseline and cap cost. | Evals cover plugins rather than agents. History is left to Git. |
| [Copilot Studio](https://learn.microsoft.com/en-us/microsoft-copilot-studio/analytics-agent-evaluation-overview) | The strongest evaluation: graders, test sets made from real chats, [run-to-run pass and fail changes](https://learn.microsoft.com/en-us/microsoft-copilot-studio/analytics-agent-evaluation-results). | Results expire after 89 days. I found no agent-level restore or diff. |
| [CrewAI](https://docs.crewai.com/edge/en/concepts/skills) | Skills never grant tools. [Read-only memory slices](https://docs.crewai.com/edge/en/concepts/memory). | [Testing](https://docs.crewai.com/edge/en/concepts/testing) gives a 1 to 10 score with no documented method. Some [hook errors fail open](https://docs.crewai.com/edge/en/learn/tool-hooks). |
| [Dify](https://docs.dify.ai/en/cloud/use-dify/build/new-agent/build.md) | Draft by chat, then Apply or Discard. [Exports list what they leave out](https://docs.dify.ai/en/cloud/use-dify/workspace/export-import-apps.md). | Restore depends on the plan. The older app type compares models; I found nothing documented for new agents. |

"No documented" means it was absent from the pages read, not proof that it does not exist.

**What we adopt:** a separate routing description, an ordered fallback list, draft then apply, tests against a baseline, pass and fail changes between revisions, a warning when a test result predates a model or agent change, and exports that name what they leave out.

**Where GoatCitadel can be better:** show what an agent *asks for* beside what it will *actually get* and why, then prove it with a test through the real runtime, with history that never expires.

## 4. What exists today

| Area | Exists on `main` | Missing |
| --- | --- | --- |
| Profile | Create, edit, archive, restore, import from a Git catalog | Revisions, single-agent import and export, duplicate |
| Instructions | Nothing reaches the model. *Pending: specialist procedures for delegated workers* | Use in a direct Chat |
| Model | Provider, model, thinking and fallbacks per chat | Per-agent choice. All workers in a delegation share one model |
| Skills | Lifecycle, trust, workspace choices, instruction budget | Per-agent list |
| Tools | Deny-wins policy, permission-profile ceiling, group switches, grants | Per-agent narrowing. The existing `toolPolicy.agents[].allow` *widens* access, so it is unsuitable |
| Memory | Workspace and session scope, memory on or off | Any agent-owned memory |
| Delegation | Depth 4, up to 4 parallel workers, 600-second worker timeout, durable recovery. Workers cannot delegate by tool | Agent allowlists |
| Limits | Daily spending limit, reply limits, goal cost limit | Per-agent limits |
| Testing | Prompt packs and blind model comparison, through the real turn path | Agents as candidates, and isolation |
| Activity | Runs, steps, tool runs, approvals and usage by session | Any link to an agent identity or revision |
| Chat | Composer presets, applied as text in the user's draft | A chat bound to an agent |

**Two findings that shape the design**

- Main and delegated tool calls both use the literal agent ID `assistant`. Existing grants depend on it, so agent identity must travel in a new field.
- Prompt-pack runs are not isolated. They execute real tools and add two-hour *allow* grants, which can include file writes and shell commands. The testing playground must not reuse that behaviour.

## 5. Approaches considered

| Approach | For | Against |
| --- | --- | --- |
| **A. Extend `agent_profiles` with revisions (recommended)** | One source of truth. Keeps IDs, routes and user edits. Continues the pending work | Touches busy files, so it must follow that work |
| B. Files per agent, like Claude Code | Easy to share and diff | A second authority beside the database. Weak concurrency and audit |
| C. New agent tables with a migration | Clean schema | Competes with the pending work and breaks existing links |

## 6. Proposed architecture

### 6.1 Data

`agent_profiles` stays the head record. New migrations (SQLite 300 and PostgreSQL 254 at the time of writing, with matching names) add:

| Table | Holds |
| --- | --- |
| `agent_profile_revisions` | `(agent_id, revision)`, full configuration JSON, SHA-256, actor, source (created, edited, restored, imported), note, time. Never updated |
| `agent_executions` | One row per admitted turn or worker: agent, revision, hash, workspace, session, turn or step, origin (chat, delegated, test) |
| `agent_test_cases`, `agent_test_runs`, `agent_test_results`, `agent_test_reviews` | Saved assignments and criteria, runs, one result per candidate, human scores |

The head gains `revision` and `config_json`. Existing profiles are backfilled as revision 1 with their current values. Built-in agents that were never edited keep following the shipped defaults. Every save is a compare-and-set on `revision`, writing the head and revision row in one transaction. Restore creates a new revision from old content.

The saved revision keeps full instruction text, so restoring is exact. `agent_executions` is written with admission. Activity joins it to existing records and copies no metrics.

### 6.2 Configuration contract

`AgentConfigV1` is a strict schema. Every section is optional, and absent means **inherit**.

```ts
{
  identity:   { name, title, summary, icon, tint, specialties, tags, aliases, tone? },
  specialist: AgentSpecialist,               // pending work, unchanged
  examples?:  string[],                      // sample assignments
  model?:     { providerId, model, fallbacks[], thinkingLevel?, temperature?, maxOutputTokens? },
  skills?:    { mode: "inherit" | "only", ids[], always[] },
  tools?:     { mode: "inherit" | "only", groups[], names[], deny[], alwaysAsk[] },
  context?:   { workspaces?, projects?, documents[], memory: "inherit" | "read_only" | "off" },
  delegation?:{ enabled?, targets?, acceptsFrom?, maxWorkers? },
  limits?:    { costPerRunUsd?, minutes?, toolCalls? }
}
```

Limits are blank by default and take any amount.

### 6.3 Resolving an agent

A new `AgentRuntimeResolver` is the only code that turns a saved agent into runtime input. It returns the instructions, model request, ceiling, limits, and a reason for every setting that was dropped. The editor's "Effective" view, Chat, delegation and tests all call it, so the preview cannot disagree with the runtime.

The result is frozen in full, resolved instructions included, together with `{ agentId, revision, sha256 }`. The reference alone is not enough: a built-in role without custom instructions follows the installed release, and permanently deleting a custom agent deletes its versions. The frozen result is stored with the work, not with the agent:

- **Chat turn:** a new entry in `ChatTurnFeatureReferences`, which durable replay already reuses by hash.
- **Delegated worker:** beside the pending `specialist` entry in the step's instruction snapshot.
- **Test of an unsaved draft:** the full draft is stored on the test run and never written to the profile.

A retry or recovery reads the frozen result, never the live profile or its versions. A later edit, a new release or deleting the agent affects only new work.

### 6.4 Tool ceiling

The Gateway adds an `agentCeiling` to `ToolPolicyActorContext`. Clients cannot supply it. The policy engine checks it directly after the permission-profile ceiling, before Wards, grants and approvals. Denies and switched-off groups are checked earlier and still win.

- It can deny a tool or force an approval. It has no way to allow one.
- A local operator override, a grant or Code Mode approval cannot lift it.
- `alwaysAsk` follows the Ward rule that no grant clears it.
- Parent and worker ceilings are intersected.
- `agentId` stays `assistant`, so existing grants keep working.

Code Mode copies policy context through an explicit field list, so the field must be added there and tested. Remote workers were not traced. Until that is proved, a turn with an agent ceiling is not placed remotely.

### 6.5 Skills

The assigned list is intersected in `WorkspaceTurnSkills`, which every turn path already reads. `skills.read` gets the same filter. "Always use" feeds the existing explicit selection after filtering, so trust, activation and the instruction budget still apply. An assigned skill that is off or untrusted appears as "Won't load" with a link to fix it.

### 6.6 Model

Order: your explicit choice for the message or chat, then the agent, then the global setting. Workers get the agent's model per step, replacing one model for the whole run. Fallbacks run only if the global provider-fallback setting is on, and the receipt names the model that answered.

Thinking uses the existing capability data. Temperature needs a new per-model capability flag, because support is hardcoded per provider today. Output limit is ignored for ordinary turns today, so it appears only once the runner honours it.

### 6.7 Instructions in Chat

An agent's instructions become a separate system layer beside the personality layer, outside the 6,000-character guidance budget. The agent's tone replaces the global personality for that chat. The saved text passes the pending secret and unsafe-instruction checks on every save, import and use.

### 6.8 Memory

The first release offers **Inherit**, **Read only** and **Off**, enforced by both the session setting and tool denies.

**Agent-only memory (Milestone 10).** Memory rows have no owner column, and a namespace is supplied by the caller, so it cannot act as a boundary. This design first proposed an owner on items and learnings, with filters in recall, vector search, session search, memory files and consolidation. Milestone 10 uses a separate `agent_notes` table instead. Every one of those readers would have needed the filter, and one missed filter would leak. None of them reads the new table, so a reader nobody thought of finds nothing. The plan is in `docs/superpowers/plans/2027-01-02-agent-notes.md`.

### 6.9 Delegation

Goatherder stays the coordinator and is not in the agent catalog. `targets` and `acceptsFrom` must both permit an assignment. Workers still cannot delegate, which rules out cycles and runaway recursion. For that reason there is no depth setting: it would do nothing.

### 6.10 Limits

Tool calls and minutes take the lower of the agent's value and any existing limit. Cost is checked before each model call, using the usage attribution already passed there. A call's cost is known only when it ends, so a run can pass its limit by one call. The interface says so.

### 6.11 Testing

A test creates a hidden session per candidate and sends the assignment through the ordinary durable Chat path. The evaluation ceiling is intersected with the agent's own:

| Level | Tools | Approvals |
| --- | --- | --- |
| **Answer only** (default) | None | None |
| **Read only** | A fixed read-only list, within the agent's ceiling | Anything needing approval is refused and recorded |
| **Real tools** | The agent's effective tools | Normal approvals in place. Confirmed for each run |

Every level turns off memory writes, automatic learning, delegation, message sending and scheduled follow-ups. No grants are added.

- Candidates can be saved agents, old revisions, the unsaved draft, or Goatherder with no agent as the generalist baseline, each with an optional model.
- For blind review, the Gateway withholds identities until scores are saved.
- Each candidate shows what was available, what was called and what was refused.
- Cost is labelled "estimated" before a run and "recorded" after. Missing cost reads "Unknown".
- An optional model-based score names the judge model and criteria, and is labelled as an opinion.
- A result is marked "Older version" once the agent or model changes.
- Tests are excluded from normal activity unless the Tests filter is on.

Prompt packs keep their own page, reached from Testing.

### 6.12 Import, export and drafting

Exports are one JSON file with a schema version and hash, holding the configuration only. They name what was left out: credentials, memory, grants, activity and test results. An imported agent is checked, scanned and shown for review before anything is saved. Missing models, tools and skills are listed, never enabled. A clashing role ID must be renamed.

"Describe it" makes one tool-free model call that returns a draft for the same review screen. A draft cannot save itself.

### 6.13 Activity

Status comes from durable runs. A finished run reads "Finished", never "Succeeded", because a reply does not prove the task was done. Work before this feature has no agent link and is described that way, never as zero. Per-answer feedback is new: one optional rating and note on `agent_executions`.

## 7. Requested options left out of the first release

| Option | Reason |
| --- | --- |
| Agent-only memory, memory retention | No enforced ownership yet. Milestone 10 |
| Knowledge collections per agent | Current knowledge attachments only warn about missing IDs and never attach. Reference documents come first |
| Delegation depth | Workers cannot delegate |
| Expected handoff format as a schema | The `handoff` text covers it. `resultSchema` exists per step and can be linked later |
| Uploaded avatar images | Built-in icons first, which avoids an upload and moderation path |
| Granting extra access from the agent editor | Belongs to the existing grant flow. The editor links there |

## 8. Interface

**Navigation.** Agents becomes an area between Projects and Library, with My Agents, Templates, Testing and Activity as tabs. The shortcut is `g` then `e`. On a phone it sits under More. `/library/agents` redirects with its parameters intact, including Settings › Citadel council links. The Library tab goes away so there is one editor. Classic keeps its page.

**My Agents.** Row cards in two columns, or a compact list. Never-used agents say "Not used yet".

**Editor.** One page with six sections: Identity, Instructions, Model, Skills and tools, Knowledge and memory, Teamwork and limits. New agents show the first two, with sensible inheritance for the rest. An "In effect" panel lists what the agent will really get and why anything was dropped. Saving opens one review with a diff. Unsaved work is recoverable in the same browser and is checked for secrets first.

**Chat.** The composer shows the active agent only when one is chosen. Switching applies to the next message and leaves a line in the conversation.

**Projects.** A project can list preferred agents, which rank first in pickers. Nothing starts automatically.

### Two changes to `DESIGN.md` for you to approve

1. Allow the two-column row cards in the Agents area. Today only Capabilities may use them.
2. Add six muted agent tints, used only behind an agent's icon. Cyan stays the only interface accent, and green, amber and red still mean status only.

## 9. Security

| Risk | Control |
| --- | --- |
| Agent text tries to override rules | Existing scanner on save, import and use. Text never reaches the policy engine |
| Imported agent asks for more access | The ceiling has no allow operation. Imports are reviewed first |
| Worker gains more than its parent | Ceilings are intersected at admission and checked at execution |
| Stale edit replaces a newer one | Compare-and-set on revision |
| Secrets in an export | Allowlisted fields plus the existing secret scan. A finding stops the export |
| Test causes a real effect | Evaluation ceiling in the policy engine, with no added grants |

## 10. Milestones

Each is a separate change with its own tests. Version numbers are assigned when a change lands, above both the installed and published versions.

| # | Delivers | Proof |
| --- | --- | --- |
| 0 | Specialist-roles work lands | Its own checks |
| 1 | Configuration contract, revisions, restore, duplicate | Contract and storage tests, migration parity, PostgreSQL upgrade test |
| 2 | Resolver, frozen references, `agent_executions`, agents in Chat and delegation | Captured provider requests, recovery test, `verify:durable:recovery` |
| 3 | Tool ceiling, skills list, memory modes | Policy tests for MCP, discovered tools, Code Mode, workers and approved-action replay |
| 4 | Per-agent model, thinking, fallbacks and limits | Request capture per provider, limit tests |
| 5 | Agents area, library, editor, review, history | App tests, accessibility, visual checks in both themes and on a phone |
| 6 | Testing playground | Isolation tests that attempt writes, sends and memory changes |
| 7 | Activity and feedback | Query tests on both databases |
| 8 | Templates, import, export, describe-it drafting | Round-trip, hostile-file and secret tests |
| 9 | Chat picker, project preferences, capability links, live comparison of all eight roles | `verify:surface:regression`, paid model runs with recorded cost |
| 10 | Agent-only memory | Cross-agent, project and workspace leak tests |

The eight additional templates in the brief arrive with Milestone 8. Each must beat the generalist on at least two unrelated assignments in Milestone 9, or it is cut.

### Live comparison

All eight specialists and the generalist get the same assignment, on the same model, then at least three unrelated ones, repeated three times. Answers are scored blind. The report includes failures and any role that does no better than the generalist.

## 11. Decisions for the owner

1. **Specialist-roles work first?** Recommended. Otherwise two changes edit the same files.
2. **Agent-only memory as Milestone 10?** Recommended. Moving it into the first release delays everything after Milestone 3.
3. **The two `DESIGN.md` changes in section 8?** Recommended.

## 12. Limits of this research

The code was read, not run. Remote-worker propagation and the PostgreSQL behaviour of the new tables are unproven. Competitor pages were read on 2026-12-30 through an automated reader and can change.
