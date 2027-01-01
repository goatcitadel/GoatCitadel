# Agents area (Milestone 5)

**Goal:** agents have their own area in Mission Control, where the operator finds, creates, edits, reviews, copies, archives and restores them, and sees what each one will really get.

**Spec:** [Agent Management](../specs/2026-12-30-agent-management-design.md), section 8, and its [mockups](../specs/2026-12-30-agent-management-mockups.html). It uses the Gateway work of [agent limits](2026-12-31-agent-access-limits.md) and [agent models and limits](2026-12-31-agent-models-and-limits.md).

## Left out until its backend exists

A control appears only when the Gateway honors it. These parts of the mockups are not in this release:

- Templates, Testing and Activity tabs, and the Test, Export, Import and "describe it" actions (Milestones 6 to 8).
- Starting a chat with an agent from its card, and choosing one in the composer (Milestone 9).
- Tone, temperature, example tasks, reference documents, delegation targets, worker counts, and limits by workspace or project.

Run counts are real: they come from the saved run records, for Chat and delegated work. Work from before those records shows as "Used in earlier work". The sixth section is called "Limits", because teamwork settings don't exist yet.

Imported agent definitions already exist. They keep their page, now a second tab.

## Rules

- `/agents` keeps the query the old page used: `agentId`, `view=create`, `view=catalog`. `view=history` is new. `/library/agents` redirects with every parameter and its hash. Classic keeps its page.
- One editor. The Library tab and its files go away. Suggested skills and tools, and Prompt packs, used that tab as their parent, so the Agents page now links to them.
- The icon and its tint are saved settings: optional, versioned, restored and copied like the others, and left out when unset, so existing version hashes don't change.
- The editor sends only changed sections. Saving re-reads the agent and refuses when it changed, and the Gateway checks again.
- Unsaved work stays in memory for this session, as in every other Mission Control editor. It is not written to browser storage, so nothing typed can leak through it.
- "In effect" comes from the Gateway and describes the saved version. With unsaved changes it says so.
- Everything new loads on demand. The startup size limit doesn't change.

## Tasks

1. **Icon and tint.** `AgentAppearanceSchema` `{ icon?, tint? }`, `agent_profiles.appearance_json` (SQLite 304, PostgreSQL 258), versions, restore, copy and routes.
2. **Browser clients** for duplicate, effective settings, versions and version restore.
3. **Area.** Route, navigation, `g e`, search, title, redirects, visual and release manifests.
4. **My Agents.** Cards, compact list, search, filter, sort, archived agents, menu, and every loading, empty and failed state.
5. **Editor.** Six sections, one draft, "In effect", review with a diff, secret check by the Gateway shown in place.
6. **History.** Versions, comparison, restore.
7. **Design rules, docs, version, and rendered checks** in both themes, on desktop and phone.
