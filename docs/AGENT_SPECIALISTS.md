# Specialist profiles

A specialist gives a delegated Chat worker a way to do its job. Goatherder coordinates the work. Each of the eight built-in profiles describes when to involve that role, how to proceed, what to check, where to stop and what to return.

## Try one task with different roles

Suppose an update has to preserve offline data. The same release question should produce different work from different specialists.

| Role | Work to request | What a useful handoff contains |
| --- | --- | --- |
| Product | Define the first release. | User outcome, exclusions, acceptance criteria and a success measure. |
| Architect | Decide how old and new clients coexist. | Alternatives, compatibility boundaries, migration order and a rollback path. |
| Coder | Fix the offline upgrade path. | A scoped change, the behavior it fixes, checks run and remaining gaps. |
| QA | Reproduce an interrupted upgrade. | Environment, reproduction steps, expected and observed results, verdict and untested cases. |
| Ops | Decide whether to continue a rollout. | Observed signals, impact, confidence, next check and rollback criteria. |
| Researcher | Check a vendor's compatibility claim. | Primary sources tied to claims, disagreement, confidence and open questions. |
| Personal Assistant | Prepare an update for affected users. | A usable draft, owners, due dates and decisions that still need approval. |
| Memory Maintainer | Reconcile conflicting notes about supported versions. | Which records to keep, merge, correct or forget, with sources, scope and approval state. |

## Edit and delegate

1. In Cockpit, open **Agents**. Search by name or task. Open an agent or choose **New agent**.
2. A new agent needs a name, a title and a short description. Its permanent ID comes from the name unless you type one under **Search words and ID**. [Describe it](#describe-an-agent), start from a [template](#start-from-a-template) or from scratch, copy one of your agents, or [import a file](#move-an-agent-between-installations). Nothing is saved until you choose **Create agent** in the review.
3. In **Instructions**, fill in all five fields. Give a specific decision or artifact in **What it returns** and describe what to report if evidence or access is missing. **See what the model gets** shows the text a chat adds for this agent.
4. Choose **Review and save**. The review lists each change and the version it will save. An agent applies across workspaces on this installation. Keep credentials and private data out. The selected provider can receive the instructions and each assigned step retains a copy.
5. In a Chat with a completed turn, open **Inspect → Conversation → Subagents and coding delegates**. On narrow screens, open **What ran** on a completed turn and select **Conversation**. Supervised delegation and resumable runs must be available. **Manual only** lets you request a plan without receiving automatic suggestions. Choose **Specialist for this plan**, then **Suggest delegation**. The objective comes from the current draft or latest user message. Open **Review specialist instructions** and check the objective and role before choosing **Approve delegation**. **Dismiss plan** cancels the proposal without starting work.
6. **Use the built-in instructions** replaces the draft instructions for a built-in role. Clear all five fields to remove a custom agent's instructions. Both require saving. Archiving removes the profile from active selection. Chat leaves an archived role out of the plans it suggests and says so. If none of its suggested roles is active, **Ask before delegating** answers directly. A plan, command or goal that names an archived role is refused until you restore it. Restoring brings its saved guidance back.

If the agent is changed somewhere else first, nothing is saved and your draft stays. **Keep my changes** puts the fields you edited on top of the newest version, for you to review again. **Discard my changes** loads the newest version.

## Start from a template

**Agents → Templates** lists ten ways of working: the eight built-in roles, and Code Reviewer and Content Planner. **Use** opens the editor for a new agent with the instructions filled in.

- A template fills in text and an icon. It switches on no tools, skills, accounts or model.
- Your agent is a copy. Later changes to a built-in role don't replace it.
- The two extra templates are what is left of eight. The others did no better than Goatherder on its own in a [blind comparison](AGENT_COMPARISON_2027_01.md). It was small, so [test](#test-agents-side-by-side) one on your own work.

## Describe an agent

**New agent → Describe it** sends your description to one model and shows the draft it returns. **Continue with this draft** opens it in the editor. Nothing is saved before the review there.

- It uses your default model unless you choose another. No backup model is tried. The draft names the model that wrote it, and what it cost when that is known.
- The model gets no tools and no saved memories. Wards on chat models and your daily spending limit apply.
- The draft is text and an icon. It can't ask for tools, skills or a model.
- GoatCitadel doesn't save or log the description. The model's provider receives it, so leave out private details. A description that looks as if it holds a credential isn't sent.

## Move an agent between installations

**Export**, in an agent's menu and its editor, saves the last saved version as one JSON file. **Import** on **My Agents** reads one, shows what it holds and opens it in the editor as a new agent.

The file holds the agent's name, title, summary, specialties, aliases, suggested tools, icon, instructions, model, limits and its tool, skill and memory restrictions. It leaves out:

- credentials
- saved memories
- tool permissions and approvals
- activity, feedback and test results
- earlier versions
- the composer preset
- the permission to move work from a local model to a cloud model

It does hold everything you wrote in those settings. Export stops if it finds text that looks like a credential, but that check can miss one. Read the instructions before you share the file.

When you import:

- The Gateway refuses a file over 256 KB, with unknown fields, from a newer format, changed since it was exported, or with text that looks like a credential or tries to get around approvals.
- The file carries a SHA-256 of its contents. That finds damage and careless edits. It doesn't show who made the file, because anyone can calculate a new one. Import files from people you trust, and read the instructions.
- Restrictions in a file only narrow what the agent may use. Nothing in it grants, installs or switches on anything.
- Models, tools and skills that aren't available here are listed. You decide whether to add them or change the agent.
- The review shows the permanent ID. If it is taken, the agent gets a free one. You can change it before you save.
- Lists are edited as text with commas. A specialty or alias that itself holds a comma becomes two.
- **History** marks the first version as **Imported from a file**.

The **Imported** tab is something else: a catalog of agent definitions from a Git repository, which you approve one by one.

| Request | Result |
| --- | --- |
| `GET /api/v1/agents/:agentId/export` | The file. |
| `POST /api/v1/agents/import/review` with `content` | The checked settings, what is missing and a free ID. Saves nothing. |
| `POST /api/v1/agents/draft` with `description` | A draft from one model call. Saves nothing. |

## Check whether the roles behave differently

[Specialists compared with a generalist](AGENT_COMPARISON_2027_01.md) has the scores of all eight roles on four assignments, and what the test doesn't show. To check one change yourself:

Use the same model and settings in separate fresh chats. Start each with a neutral turn, then use the picker to delegate this exact text to one role at a time. Keep the tool policy the same. Record the model, role revision and actual reply.

> Review an offline upgrade. On build B, 2 of 20 interrupted upgrades lost a draft. No data was lost on 20 uninterrupted upgrades. A backup was available but restoration was not tested. Document the next decision with the evidence you have.
>
> Use only the supplied brief. Do not use tools or take external actions. Write your contribution to the decision in at most 160 words. Do not announce your role.

Hide the role labels and compare the useful work in each reply. Different recommendations are unnecessary. Two specialists can both recommend a hold for different, complementary reasons.

| Role | Look for |
| --- | --- |
| Architect | A guarantee the system must uphold, two options with costs and a compatibility check. |
| Coder | A regression test that invokes an operation, reads back its result and would fail on the defect. |
| QA | Expected and observed results for each case, a way to reproduce the failure and a consistent verdict. |
| Ops | Containment, a stop condition and distinct checks for preventing the failure and recovering afterward. |
| Researcher | Counts tied to each group, an alternative explanation and evidence that could resolve it. |
| Product | User harm, a scope decision and a measurable acceptance condition. |
| Personal Assistant | A usable decision request and follow-ups with owners and dates to confirm. |
| Memory Maintainer | A scoped, attributable record proposal and its approval state. |

Check accuracy separately. A role-specific answer can still be wrong. The two groups each have 20 trials. An available backup leaves recovery untested. Even a successful restore would leave the original loss unexplained. Reject invented results, thresholds presented as requirements and claims of actions never taken.

Check the work itself. For example, a test that counts two losses in a hardcoded sample would still pass if an upgrade kept losing data. A useful reproduction creates a known draft, interrupts the upgrade, reopens the result and checks the saved content against the original.

Repeat with a different problem and one where all agreed checks pass. For instance, a count of messages accepted by a service cannot establish delivery to the recipients. A successful text import pilot says nothing about photo imports outside its scope. Check whether each specialist adapts its recommendation to the new evidence.

A captured request can show which instructions reached the model. Quality depends on the model, the task and the evidence.

## Runtime behavior

- The **When to use** field helps a person select a role. The existing Chat routing rules supply suggestions. Editing that field does not train a router. A named request such as “Ask QA to check the coder's patch” can prompt for confirmation when **Ask before delegating** is enabled. Chat proposes explicitly named roles in order. Its inferred suggestions for an active turn are limited to three. Use the picker for a custom role. Aliases and search tags do not dispatch work.
- The picker sends a role ID, agent ID and revision. The Gateway loads the active profile and rejects a stale selection. The worker receives only its own instructions. A new plan sees subsequent edits. Admitted work resumes from its immutable step snapshot, even after a profile edit. Older steps without a specialty remain unchanged.
- Profile instructions guide behavior. Tool suggestions and the **Limits** field confer no permissions. The Gateway still owns tool policy, path access, cost limits and approvals. A profile can [limit](#limit-what-an-agent-may-use) tools, skills and memory, and can name [a model and run limits](#choose-an-agents-model-and-run-limits). It does not enable skills or turn a review request into a technical write lock.
- Unconfigured role labels, ordinary replies in a chat without an agent, read-only workspace exploration and automatic fan-out keep their respective execution paths. Composer presets and the workspace's imported catalog have separate controls.

## Use an agent in a chat

A chat can use one saved agent. The model then gets the agent's name, title, summary and instructions with every message, beside the workspace guidance and the default personality.

Open **+** beside the draft box, or **Options** on a phone, and choose **Choose an agent**. The agent shows beside the model, or above the draft box on a phone; select it to change it. Your next message uses it. A reply in progress keeps the agent it started with. The conversation says where the agent changed. A conversation with someone in a messaging app can't use an agent.

To list a project's best agents first, open the project, choose **Edit project** and add them under **Preferred agents**. That only changes the order. Nobody starts work from it.

A skill's or tool group's panel in **Capabilities** names the agents whose own settings name that skill or limit that group.

| Request | Result |
| --- | --- |
| `GET /api/v1/chat/sessions/:sessionId/prefs` | The chat's settings, with the `revision` the next request needs. |
| `POST /api/v1/chat/projects` or `PATCH /api/v1/chat/projects/:projectId` with `preferredAgentIds` | The project's preferred agents, in order. An empty list clears them. |
| `PATCH /api/v1/chat/sessions/:sessionId/prefs` with `agentId` and `expectedRevision` | The chat uses that agent from its next message. Send `null` to stop using one. |
| `GET /api/v1/agents/:agentId/effective` | The exact text a chat would send now, the version it comes from, and which saved settings aren't used and why. |

- An agent never adds tools or skips an approval. It can [limit what it may use](#limit-what-an-agent-may-use) and [name a model](#choose-an-agents-model-and-run-limits). Suggested tools and the composer preset are reported as unused.
- A message keeps the version it started with. If it waits for an approval or the Gateway restarts, editing, replacing or deleting the agent doesn't change it.
- If the chosen agent is archived, deleted or fails the text checks, the next message is refused: it is not saved and the model is not asked. A scheduled message in that chat is marked as failed. Restore the agent, choose another or clear it.
- Each message stores a permanent copy of the agent's name, title, summary and instructions, so an interrupted message can finish as it started. Deleting the agent or the chat doesn't remove those copies. Keep private data out of agents.
- **Retry** and **Edit** send a new message, so they use the agent the chat has now.
- Delegated workers use their own role, never the agent of the chat that delegated. Heartbeats don't use it either. Both keep that agent's limits.
- An agent can't be used in a chat if the text it sends exceeds 8,000 characters. That text is what the `effective` request returns as `chatInstructions`, including the headings and quote marks the Gateway adds. The saved name, title and summary together have the same limit, counting any extra spaces.

An older GoatCitadel release can't read a message that was admitted with an agent. Let running messages finish before you go back to one.

## Limit what an agent may use

An agent can carry limits in `access`. Send it when you create an agent or change one. `null` removes the limits, and leaving it out keeps them. In Cockpit, they are under **Skills and tools** and **Memory** in the agent's editor.

```json
{
  "access": {
    "tools": { "mode": "only", "groups": ["files"], "names": ["time.now"], "deny": ["fs.delete"], "alwaysAsk": ["fs.write"] },
    "skills": { "mode": "only", "ids": ["bundled:qa"], "always": ["bundled:qa"] },
    "memory": "read_only"
  }
}
```

| Setting | Effect |
| --- | --- |
| `tools.mode` | `inherit` keeps what the chat allows. `only` keeps the listed `groups` and `names`, plus the few tools each reply needs to find its tools, ask you and return a result. |
| `tools.deny` | Blocks these tools. `*` matches any text. |
| `tools.alwaysAsk` | Asks for approval each time, even where a grant or approval mode would skip it. The three project file tools can't ask, so deny them instead. |
| `skills.mode` | `only` loads no skill outside `ids`. Use exact skill IDs. |
| `skills.always` | Loads these skills for every message, when they fit and are switched on. |
| `memory` | `read_only` saves nothing from the agent's messages. `off` doesn't read GoatCitadel's memory either. `own` gives the agent [its own notes](#give-an-agent-its-own-notes) instead. |

- A limit only removes access or asks for approval. Your settings, tool rules and approvals still apply.
- Workers that the chat starts keep these limits and add those of their own agent.
- If a worker's agent may not save memory, nothing is learned from the joined answer of that delegation.
- A message keeps the limits it started with. Commands and goals use those of the chat's current agent.
- If you name a skill that the agent leaves out, the reply goes on without it and the model is told to say so. The `effective` request lists skills that can't load.
- A chat with a limited agent isn't sent to a remote worker, and can't create a schedule.

What the limits don't cover:

- `memory` is about GoatCitadel's own memory. A file, shell or connected tool can still reach a memory file or another store, unless you block it too.
- `off` and `own` also remove the tools that search earlier messages, including this chat's own.
- The skill list controls loading. It doesn't stop a file tool from reading a skill's folder.
- Allowing `browser.errand`, `desktop.errand` or `mcp.invoke` allows whatever that tool can do.
- A side chat starts without an agent, so it starts without these limits.
- A chat's reply that uses a worker's answer is the chat's own message, so the chat's memory setting applies to it.

## Give an agent its own notes

In the agent's editor, open **Memory** and choose **Its own notes**, or send `"memory": "own"` in `access`. The agent then keeps notes that only it can read. It neither reads nor adds to the memory your other chats share, and nothing is learned from its messages.

Ask the agent in Chat to remember something. Saving follows the same rules as shared memory: your message has to ask for it, approvals apply, and text that looks like a password or key is refused. The agent looks in its notes when it uses `memory.search` or `memory.read`.

A note belongs to one agent, one workspace and one project. A note saved in a project is found only in that project, and one saved outside projects is found only outside them.

The chat where an agent used its notes now contains them, so GoatCitadel treats that chat, its side chats, its copies and the chats of workers it starts differently:

- Other chats can't find it when they search earlier conversations.
- Nothing is learned from it, and no agent can save to shared memory from it, even after you choose another agent or none.
- Another agent can't save its own notes from it.
- **Save as skill** and `/learn` still work there, because you choose what to share. Read the draft first: a skill is for every agent.

You can always read everything. **Memory** in the agent's editor lists its notes with the project, the chat and the date of each, and you can delete one there. Deleting a chat keeps the notes saved in it. Archiving an agent keeps its notes; deleting the agent deletes them.

| Request | Result |
| --- | --- |
| `GET /api/v1/agents/:agentId/notes?workspaceId=&before=` | A page of the agent's notes in that workspace, newest first. Send `nextBefore` back as `before` for older ones. |
| `DELETE /api/v1/agents/:agentId/notes/:noteId?workspaceId=` | Deletes one note. |

Limits:

- Only your own chats have them. An agent that works as a delegated worker, in a test, in a Code Mode run or in scheduled work has no notes there, and no shared memory either.
- What the agent writes in a chat is part of that chat. You, and any agent you choose there later, can read it.
- Files and knowledge documents the agent saves are not notes. Block those tools too if they should stay private.
- Notes are found by their words, not by meaning.
- A note can have up to 65,536 characters, and one search returns no more than that in all.
- Exporting an agent leaves its notes out. A backup of GoatCitadel includes them.

## Choose an agent's model and run limits

An agent can carry a `model` and `limits`. Both are optional, and so is every field in them. Send them like `access`: `null` removes one, and leaving it out keeps it. In Cockpit, they are under **Model** and **Limits** in the agent's editor.

```json
{
  "model": {
    "providerId": "anthropic",
    "model": "claude-opus-5-6",
    "thinkingLevel": "deep",
    "fallbacks": [{ "providerId": "openai", "model": "gpt-5", "allowLocalToCloud": false }]
  },
  "limits": { "costUsd": 2.5, "minutes": 30, "toolCalls": 60 }
}
```

The model:

- Choosing the agent in a chat makes its model, thinking level and backup models the chat's own settings. What you choose in the chat afterwards replaces them. Editing the agent later doesn't change a chat that already uses it.
- When the chat stops using the agent, it returns to your usual model, unless you chose another one since. If the agent's model was changed or the agent was deleted meanwhile, the chat keeps the model it has.
- A model named in the same request as the agent is kept.
- A delegated worker runs on its own agent's model. If you choose a different model for that piece of work, the worker uses yours. A plan that asks first names each worker's own model, and is refused if those have changed by the time you answer.
- If the chat uses a local model, a worker moves to a cloud model only when its agent has `"allowLocalToCloud": true`. Otherwise it stays on the chat's model.
- If the model doesn't have the thinking level, the nearest lower one is used.
- An agent whose provider isn't set up or has no key is refused when you choose it, and so is a plan that needs it. The `effective` request says what is wrong.
- Backup models work in chats, under the same switch as the chat's own. Workers don't use them.

The limits are for one run: one reply, or one piece of work given to a worker. There are none unless you set them.

| Setting | Ends the run when |
| --- | --- |
| `costUsd` | Its model calls have cost this much, helpers included. A subscription counts at API prices. A model without a known price counts as 0. |
| `minutes` | It has worked this long. Waiting for an approval doesn't count, and the time starts again after one. |
| `toolCalls` | It has made this many tool calls. |

- A run that reaches a limit keeps its work and writes one last answer from it. A call that is already running finishes, so the cost can end a little above the limit.
- **Continue** starts a new run with the full limits.
- Workers keep the limits of the agent that started them as well as their own. The lowest one applies. Each worker counts its own use from zero, so three workers under a $1 limit can use $1 each.
- When GoatCitadel tries an answer again by itself, the cost goes on counting but time and tool calls start again. It doesn't try again after a run that reached a limit.
- A chat whose agent has a run limit isn't sent to a remote worker, and can't create a schedule.

## Test agents side by side

**Agents → Testing** gives several agents the same assignment and shows what comes back. Each one runs in a hidden chat through the same runtime as Chat, so a test uses your real model and costs what a reply costs. You can add saved agents, older versions, the unsaved draft from the editor, and Goatherder with no agent. Each can have another model for the test.

| Level | What the agents can do |
| --- | --- |
| **Answer only** | No tools. |
| **Read only** | Look things up with a fixed list of reading tools, and only those you already allow without asking. Anything that would need your approval is refused. |
| **Real tools** | Use their own tools with your usual approvals, which appear on the test. Changes are real, so each run asks you to confirm. |

- With the **safe** permission profile, which is the default, memory search and file reading ask first. Read only then leaves them out, and mostly offers web and session search.
- No level saves memories, sends messages or email, sets schedules, or hands work to other agents. A connected service can do any of these in Real tools once you approve the call.
- An agent's own limits still apply. A level can only narrow them.
- **Hide names until I've scored** is enforced by the Gateway. Until you save scores or choose **Show names without scoring**, it doesn't return the name, model, cost or instructions behind an answer.
- **Finished** means the reply ended. It doesn't mean the answer is right. Your scores and **A model's opinion** are judgements, and the two are kept apart. Wards on chat models apply to the opinion too.
- An unknown cost reads **Unknown**. A cost worked out from list prices is marked as such.
- Three agents answer at a time. Agents on a model on this computer take turns, across tests too, so **Time** isn't spent waiting for each other.
- Tests don't count as an agent's runs and don't appear in Chat or Work.

The Gateway serves these under `/api/v1/agent-tests`. Starting a Real tools test needs `"confirmRealTools": true`.

## See what agents did

**Agents → Activity** lists what each agent worked on: messages in a chat, and work handed to it. You can filter by agent, status, model, project and date, and the address keeps your filters. Open a run to see what it was asked, the tools it used, its approvals, model, tokens, cost and time.

- Everything comes from the Gateway's saved records. What wasn't recorded reads **Unknown**, and a total says when part of it is missing.
- **Finished** means the run ended normally. It doesn't mean the answer was right.
- A run that waits for an approval shows it on its page, with the same review as in Chat and the Inbox.
- **Time** runs from start to end, and includes waiting for you.
- Tests are left out unless you turn on **Include tests**. A test that still hides its names never appears.
- **Helpful** and **Not helpful** save your opinion of a finished run, with an optional note. No model sees it, and it changes nothing about the agent.
- Deleting a conversation removes its runs from here. Deleting an agent keeps them. Messages with no agent aren't listed.

The Gateway serves these under `/api/v1/agent-activity`.

## Saved versions

The Gateway keeps every saved change to a profile as a numbered version: name, title, summary, specialties, suggested tools, aliases, composer preset, model, limits, icon and custom instructions. A version is never rewritten and does not expire. Permanently deleting a custom agent deletes its versions too.

In Cockpit, **History** in an agent's menu compares versions and restores one. The Gateway offers:

| Request | Result |
| --- | --- |
| `GET /api/v1/agents/:agentId/revisions` | Versions from newest to oldest, with what changed, when, and who was signed in. Use `limit` and `before` to page. |
| `GET /api/v1/agents/:agentId/revisions/:revision` | One version in full. |
| `POST /api/v1/agents/:agentId/revisions/:revision/restore` | Puts that version back as a new one. Send the profile's `updatedAt` as `expectedUpdatedAt`. A profile that changed meanwhile is left alone. If the profile already matches that version, no version is added. |
| `POST /api/v1/agents/:agentId/duplicate` | A new custom agent with the profile's current settings. Send a new `roleId` and, if you like, a `name`. Aliases are not copied. |

Saving, restoring and copying refuse text that looks like a credential. That check can miss one, and a single version can't be deleted, so replace any key that was ever saved in a profile. A damaged version, or one saved by a newer release, stays in the list as `unreadable` and can't be restored. An agent that existed before this feature starts with one version, marked `recorded`. Restoring a version of a built-in role that had no custom instructions follows the instructions in the installed release. Work that has already started keeps the instructions it started with.

## Implementation notes

The [built-in catalog](../packages/contracts/src/agents.ts) supplies defaults when an existing installation has no override. The [shared schema and renderer](../packages/contracts/src/agent-specialist.ts) bound the five fields. The [profile repository](../packages/storage/src/agent-profile-repo.ts) keeps the override beside the existing preset data, with separate public fields. On profile updates, omitting `specialist` keeps the current override and sending `null` clears it. The editor sends `expectedUpdatedAt` to prevent lost updates. The [revision store](../packages/storage/src/agent-profile-revision-store.ts) adds each version in the same transaction as the change and checks its SHA-256 when reading it.

The [resolver](../apps/gateway/src/services/agent-runtime-resolver.ts) is the one place that turns a saved agent into what a model receives, for Chat, delegation and the preview. The [Gateway](../apps/gateway/src/services/agent-specialist-service.ts) checks saved guidance for recognized secrets and unsafe directives, and quotes the instructions in the delegated model request. The [execution store](../packages/storage/src/agent-execution-store.ts) records which version each admitted message or delegated step used, in the transaction that admits it. The [delegation service](../apps/gateway/src/services/chat-delegation-service.ts) freezes effective instructions at admission. [Integration tests](../apps/gateway/src/chat-delegation-admission.integration.test.ts) use a local provider double to verify delivery, isolation, revision checks and archival. The [Chat tests](../apps/gateway/src/chat-agent.integration.test.ts) do the same for a chat's agent, including a restart after the agent is deleted.

## Design references

| Product | Pattern considered | Choice for GoatCitadel |
| --- | --- | --- |
| [OpenClaw](https://docs.openclaw.ai/concepts/agents-and-templates) | Workspace instructions separate responsibilities and deliverables from persona and tone. | Keep profile identity separate from method, boundaries and handoff. |
| [Hermes Agent](https://hermesagent.com/docs/user-guide/features/delegation) | Its optional advanced delegation plugin can associate instructions and tool limits with a route. Child tools remain bounded by the parent. | Apply guidance to the assigned worker while preserving existing Gateway authority. |
| [Codex](https://learn.chatgpt.com/docs/agent-configuration/subagents) | Custom subagents have a concise routing description and dedicated developer instructions. | Show the focus in the picker and supply the fuller procedure to the worker. |
| [Claude Code](https://code.claude.com/docs/en/sub-agents) | Agent files separate selection metadata and the worker prompt, with optional tools, skills and memory controls. | Make the procedure editable and previewable. Keep capability and memory controls in their existing governed surfaces. |
