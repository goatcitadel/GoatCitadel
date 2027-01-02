# Agent templates, files and drafting (Milestone 8)

**Goal:** start an agent from a template, a file or a description, and take one agent to another installation, without anything being saved, switched on or allowed before the operator has reviewed it.

**Spec:** [Agent Management](../specs/2026-12-30-agent-management-design.md), sections 6.12, 8 and 9, and the Templates and Create views of its [mockups](../specs/2026-12-30-agent-management-mockups.html). Activity and feedback (Milestone 7) is a separate change.

## Rules

- Every starting point fills in the one editor and its one review. Only **Create agent** saves, through the ordinary `POST /api/v1/agents`, which checks everything again.
- A template holds a name, a title, a description, an icon and the five instruction fields. It holds no tools, skills, model, limits or credentials.
- The eight new templates are the ones the approved mockups name. They haven't been compared with Goatherder yet, and the page says so. That comparison is Milestone 9. Goatherder is the coordinator, so it isn't a template.
- A file is one agent as JSON: `format`, `schemaVersion`, `roleId`, `config`, `leftOut` and `sha256`. The fields of `config` are an allowlist, so a setting added later stays out until someone adds it here.
- The Gateway reads a file as text: size, JSON, strict schema, hash, secrets, unsafe instructions, in that order. It saves nothing. An unknown field is an error, never ignored, so a file can't ask for something the review wouldn't show.
- The hash finds damage and edits made outside GoatCitadel. It doesn't prove who made a file, and the docs say so.
- "Describe it" is one model call without tools or memory, on the default model or one the operator picks. It carries `wardActions`, so a Ward that keeps this workspace's chats local covers it. A description with a credential in it is refused before it is sent. The text is never logged or stored.

## Where this differs from the spec and the mockups

- **The composer preset stays out of files.** It can point at knowledge files of one installation, and the editor can't show it for review. The file and the page name it as left out.
- **Permission to move work from a local model to a cloud model stays out too.** It is the operator's consent for one computer. A file that asks for it is refused, because the schema has no such field.
- **Built-in instructions are written out** in an exported built-in role, so the file doesn't depend on the release that reads it.
- **Drafts suggest no tools.** A model would guess at names, and a suggestion does nothing. The editor is where tools are limited.
- **"Save an agent as a template" is left out.** It was not asked for, and copying an agent does the same.
- No database change. `agent_profile_revisions.source` is free text, and gains the value `imported`.

## Tasks

1. **Contracts.** `agent-templates.ts`, `agent-file.ts`, `agent-draft.ts`, and the `imported` source.
2. **Gateway.** `agent-file-service.ts` (export, review) and `agent-draft-service.ts`, with `routes/agent-sharing.ts`:
   `GET /agents/:agentId/export`, `POST /agents/import/review`, `POST /agents/draft`.
3. **Templates tab** at `/agents?view=templates`. It asks before it replaces an unfinished new agent.
4. **New agent.** Describe it, template, scratch, copy and file, with one review card for a draft and a file.
5. **Export** in an agent's menu and editor. It exports the saved version and says so when there are unsaved changes.
6. **Docs, design rule, version, and rendered checks** in both themes, on desktop and phone.

## Proof

- Round trip: export, review, create, export again gives the same configuration and hash.
- Hostile files: too large, not JSON, wrong format, newer version, unknown fields at each level, prototype keys, deep nesting, changed after export, unsafe instructions, and requests for more access.
- Secrets in any exported or imported field stop it, and the answer doesn't repeat them.
- A draft makes one call with no tools, obeys a Ward, leaves no text in the log, and saves nothing.
