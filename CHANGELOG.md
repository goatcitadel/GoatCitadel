# Changelog

All notable changes to GoatCitadel are documented in this file.

## [Unreleased]

### Windows 1.0 candidate

- Setup verifies a backup before stopping the installation's own local PostgreSQL cluster. Direct upgrade proof targets 0.9.17 and 0.9.18 on both Windows architectures and both bundled storage choices.
- Gateway checks the requested host. Shared computers should require authentication even on loopback.
- Browser Errands requires ChatGPT (Codex). Recovery checks the durable Chat admission when there is no legacy profile. Shopping costs stay tied to one listing.
- Plain text can compact even when stored as text parts. A failed backup model can advance to another authorized backup before any output or effects.
- The Windows release controller can stage [unsigned Windows 1.0 Stable](./docs/windows-unsigned.md) for manual installation. Settings links to the GitHub instructions. In-app Stable downloads still require a signed release.
- A newer RC tag run no longer hides the latest release proof on `main` for the same commit.


### Added

- **Code review** on a project's page in Chat: up to six models of your choice read the uncommitted changes in the project's folder and list what looks wrong. The first reads the changes; each one after it checks what was found and adds what was missed. They have no tools and can't edit anything. Files whose names usually mean secrets, such as `.env` files and private keys, aren't sent, secrets that GoatCitadel recognizes in the other files are masked, and the review names every changed file they didn't read. Each finding offers **Fix it**, which opens a conversation with the request ready for you to send, **Make a task** and **Not a problem**. The folder must be a Git repository with a commit. There is no spending limit unless you set one; the daily spending limit still applies.
- **Your work** (Settings › General): describe what you do and choose the fields you know well. When a message is outside them, the model is asked to back up important facts with a source you can check and to say what it isn't sure of, and the reply's details name the field. Each workspace keeps its own. GoatCitadel already compared messages this way, but the Cockpit had no place to set the fields (see [Work Passport](./docs/WORK_PASSPORT.md)).
- **See the full output** on a tool call in Chat opens what the tool returned when it was too long to keep in the conversation, and saves it as a file. Values that look like secrets stay hidden. When the middle of a command's output was too long to keep, the tool call says so.
- A suggested improvement in the Inbox can wait: **Remind me in a week** takes it off the list until then. A version that was never checked can be checked right there before you decide.
- **Judge them myself** (Library › Prompt packs, under Compare models) compares two to ten models on a pack's prompts without showing their names. Each prompt runs once per model and the answers show side by side as Answer A, Answer B and so on. You choose the better one, and can rate them from 0 to 4 and add notes. When every prompt is judged, the result names the models, with how often each did best, its ratings, average time and recorded cost. You can fetch missing answers again, change a choice, or delete a comparison (`DELETE /api/v1/model-comparisons/:comparisonId`). The letters are now random: they used to follow the order the models were typed in. A comparison that a restart interrupted no longer says it is running.
- The experimental Citadel Vault can store and reveal secrets, runs can produce signed receipts, and a Ward set to ask for approval now asks for integration actions and outbound A2A sends instead of blocking them; a request that belongs to no workspace is listed in every Inbox. Interrupted Gmail sends, Trello cards and local-bridge writes can be rebuilt for a replay. Each needs a key that GoatCitadel creates in your computer's key store; where there isn't a usable one, they stay unavailable. If a key that saved data depends on goes missing or is replaced, GoatCitadel says which one and never makes a new one by itself. GoatCitadel's backups don't include these keys.
- **Work until this is done** (the + menu in Chat) gives GoatCitadel a goal it keeps working on, one reply at a time, in that chat. You can name a command that must pass; it runs after each reply, and Start allows exactly that command for that goal only. There is no limit unless you set one in dollars: any amount, with subscription use counted at API prices. A goal pauses when that limit is used, when the check fails the same way three times, when three replies in a row bring nothing new, when it needs you, or when you press Pause. Your own messages go first, other approvals still ask, and a goal carries on after a restart. Without a command it can finish, but says "not checked". A command needs **Shell commands in Chat**, and it can run project files the goal itself changed. A reply stops asking for more once the limit is used, but the model call and tools already running, its closing answer and helpers it started can still go over it. Models without a known price count as $0, so a limit never stops them.
- **Shell commands in Chat** (Settings › Safety › Errands and files, off by default) lets Chat ask to run commands on this computer, in your own chats only. Each command shows its exact text and folder and asks first. You can remember an exact command in its folder for that chat, or for the workspace for 30 days, and end either one from Settings › Safety › Tool rules. Commands that delete, run `git push`, start another shell or take code on the command line ask every time, and so do background commands. Chat can also read what a background command printed and whether it finished; because GoatCitadel now reads that output, a background command may stop when GoatCitadel restarts.
- Photos, documents and videos people send on Telegram, WhatsApp, Slack (signed web address) and Discord reach the turn as Chat attachments: 20 MB a file, up to 6 a message. They are downloaded only after the sender passes the connection's gates. A file that can't be received never drops the message; the text says which file and why. Slack needs the `files:read` scope, and Slack and Discord need their file hosts in the network allowlist.
- **Obsidian notes in Chat** (Capabilities › Connectors › Obsidian). Name your vault folder, and Chat can search and read your notes, add text to the end of one, or start a new one. You choose which folders it may use (the whole vault unless you list some) and whether it may only read. Adding follows your approval settings, and always asks once text from elsewhere can have reached the chat, such as a web page, an attached file, a channel message or a helper agent's reply; the approval shows the note and the whole text, with any password or key in it hidden. GoatCitadel never changes what a note already says and leaves out hidden folders such as `.obsidian` and `.trash`. It works with the files in the folder: it doesn't sync vaults or run Obsidian plugins. Settings made earlier through `/api/v1/integrations/obsidian/config` move into the connection, and that route now refuses a folder it can't use.
- Chat saves ordinary facts you state in your own private chats, such as "I prefer 24-hour times", without asking, and shows "Saved to memory" with **Undo** under your message's answer. Personal details, facts that may conflict with a saved one, and ones you removed before ask first, with **Save** and **Don't save** in the chat. Text that looks like a password or code is never saved from Chat, and facts from pasted or multi-line messages, or from chats that used a web page, a file or a connected service wait for review as before. Settings › Features has the switch, **Save ordinary facts automatically**, on by default; with it off, and on shared remote installs, every fact waits for review. The checks are English word lists: they miss some personal details and ask about some ordinary facts.
- GoatCitadel improves skills it learned from your chats. When a chat that used one shows a better way, such as you correcting the method, the background review can make up to five exact text changes to it. The new version passes the same checks as a new skill and can't change the skill's name, tools or settings. Chat shows what changed and why, and **Undo** puts the version before it back. If you switched the skill on yourself, or undid an earlier improvement, the new version waits for one click on **Use it**. Built-in, installed and your own skills, and learned skills whose files were edited, are never changed.
- Chats notice each other's work. When two running chats in a workspace change the same file or look up the same topic, each one says so, with **Open chat** for the other; both carry on as usual. Files are the documents, presentations and other files Chat makes, browser pictures it saves under a name, and a project's managed files. Changes by the `fs.*` tools count too, once you allow those tools in Settings › Safety › Errands and files. When two chats run the same Brave or Parallel search at the same moment, the provider is asked once and both get the answer, if both may search without asking. A notice goes away when either chat finishes, waits for you or is archived (`GET /api/v1/chat/sessions/:sessionId/work-coordination`).
- **Test this skill** in a skill's panel (Capabilities › Skills) shows whether a model does what the skill says. Write what you'd ask and what a good answer must mention, then press **Run the tests**. For each test the model gets the instructions Chat would give it for that request, and GoatCitadel checks its answer for everything you listed. Tests run without tools, so nothing is opened, changed or sent. A test is one model call, to the model a new chat would use or one you pick; Citadel rules and the daily spending limit hold for it. You can stop a run and keep what came in, and a result says when the test or the skill changed after it. **Suggest tests** has a model read the skill and offer some, and **Fix it in Chat** opens a new chat with the message ready for you to send. A skill that is off has to be switched on first (`/api/v1/capabilities/skills/tests`).
- When a browser errand compares listings, the answer ends with **Listing costs**: the item price, shipping, fees and subtotal of each listing as its page showed them, in the page's own currency. GoatCitadel writes this section itself, in Chat and on the errand card. A cost that no page showed is called unknown, and tax and delivered totals always are. Any other amount or "free shipping" in the answer is marked "(not confirmed)", unless you wrote it, it came from your files, attached context or memory, or it is a limit in the errand's goal. Such an answer appears when it is complete instead of word by word (see [Browser research](./docs/DESKTOP_AUTOMATION_SAFETY.md#browser-research)).
- An optional **Daily spending limit** in Settings › Safety › Budgets. Once today's recorded cost reaches it, no paid model call starts: Chat replies, helpers, images, video, embeddings and background work. Subscriptions and local models keep working and don't count. A reply that already has tool results stops there, answers from what it found, and can be continued. There is no limit unless you set one, any amount is allowed, and the day starts again at midnight UTC. The built-in `dailyUsdHardCap` of 50 never stops Chat; if you wrote another amount there by hand, it is your limit until you save one in Settings. A call's cost is known only after it ends, so calls already running can go a little past the limit. Calls with no known price and live voice with OpenAI are not counted, and Settings says so.
- **Automatic work** in Settings › Safety › Budgets is one switch for what GoatCitadel starts by itself: scheduled chats, goals, background checks, follow-ups, triggers, learning from chats and switching off unused skills. Pausing takes one click and no approval. Chats you send, timers, replies in channels, backups and other housekeeping keep running. Below the switch, **Undo recent automatic changes** lists what GoatCitadel changed by itself in the last hour, 24 hours or 7 days, and undoes exactly that list once you confirm it. It covers two kinds of change: skill files it wrote or rewrote from a suggestion you approved, and skills it switched off (`GET /api/v1/admin/autonomy/revert-preview`; `POST /api/v1/admin/autonomy/revert` takes `expectedAuditIds` and undoes nothing when the list has changed).
- **Calls to check** in System › Spend lists the model calls that may not have reached the provider. For each one you say what happened, with a short note: it never went out, it did but its usage is unknown, or a newer call replaced it. The page says what each answer changes. Only the first one takes the call out of the totals and releases the background budget held for it. An answer can't be changed later. Settings › Safety › Budgets and Chat's learning details link there (`GET /api/v1/ops/workspaces/:workspaceId/model-usage?unreconciled=true`).
- **Try shortening again** in Chat details › Context and above the message box. GoatCitadel stops shortening a conversation for a model when several attempts in a row didn't help. Chat now says so and why, and the button allows one more try: its approval opens in place, and your next message starts the try. An approval you give in Inbox, even after you reloaded or closed the page, counts as soon as the conversation is open again and while the approval is still valid. Nothing is deleted from the conversation. When the record of earlier shortening is damaged, a first approval sets that record aside. This works with sign-in off, the default, where the Gateway used to refuse it.
- The Windows app can start when you sign in to Windows (Settings › General, off by default). It starts in the tray without opening a window, unless the tray icon isn't available, so schedules and channels keep working. Uninstalling removes it (see [Packaging](./docs/PACKAGING.md#start-with-windows)).
- Chat details › Context shows how full a conversation is ("About 46,000 of 200,000 tokens (23%)"), with **Compact now**. From 75% full, the same button shows above the message box. Compacting shortens older messages for the model from the next message on, whichever model answers it; Chat still shows all of them. When a model's limit isn't known, only the size shows (`GET /api/v1/chat/sessions/:sessionId/context-usage`, `POST /api/v1/chat/sessions/:sessionId/compact`).
- An ordinary Chat turn keeps working while its tool calls return new results, instead of stopping after about seven calls or four minutes. There is no limit on its time or tool calls unless you set one: **Chat reply limits** in Settings › Safety › Budgets takes any number of minutes, tool calls or both, and counts from the next reply. At your limit, or when the model can't read much more, it answers from everything gathered and says what is left, and **Continue** picks it up from there. It still stops when its tool calls bring nothing new. Answers and files written in Chat also have more room before they are cut off. Quick web mode, scheduled jobs and helpers keep their short limits. Coding work on a local model follows your limits too, instead of stopping at 90 active minutes or 120 tool calls.
- When a plan's usage limit stops an answer, Chat names the plan and says when it resets. **Try again at** that time hands the retry to the Gateway, so the chat can be closed, and **Choose another model** opens the model choice. It works for ChatGPT and Claude subscriptions; when the provider gives no reset time, there is no timed retry.
- Windows app updates can wait for running work. If a chat, schedule or background job is still running, **Update and restart** lists it and offers **Update when they finish**; the update window and Settings show what it is waiting for and let you update now or stop waiting (see [Desktop updates](./docs/desktop-updates.md)).
- First run's "Choose what's on" offers **Find memories by meaning**, off until you choose it. Asking about your dog then also finds "puppy named Biscuit". It is part of the step's one approval, which names the 146 MB model it downloads; the model runs on this computer and memory text stays there. Setup carries on while it downloads, and the page shows the progress and says when it is in use. Without llama.cpp, which GoatCitadel can't install, the row says so instead of offering a switch. A remote service or environment variables already chosen for memory search are left alone. Existing installs can change it in Settings › Memory.
- Memory search matches other forms of an English word without any model, so "deployed" finds "deploys". The search index is rebuilt once when the database is upgraded; the memories themselves are unchanged.
- GoatCitadel can start up to three helpers in the background and end its reply, so you can keep chatting while they work. A card shows what each one is doing, with **Open**, **Stop** and **Stop all**; when they have ended, what they found is posted in the chat as one message, after any answer in progress. Helpers go on after a restart, and anything that needs your approval still asks. This needs a project chat with helpers set to automatic and an active helper grant.
- The Windows app starts or stops hands-free Talk from any program with **Ctrl+Alt+T**, or from its tray menu. It brings the window forward, presses Chat's own Talk button, and says why when Talk can't start. The keys can be changed or turned off (see [Packaging](./docs/PACKAGING.md#talk-shortcut)).
- A skill a plugin left behind can be removed from Capabilities › Skills (**Remove skill**, `POST /api/v1/capabilities/skills/removals`). It is a Skill Hub `remove` step that always waits for your approval, with the two-step review, even when "Apply my Settings and Capabilities changes without asking first" is on, and it deletes only the skill's runtime folder (when it still matches its check), its runtime record and its saved state (on or off, pinned, its saved note and stored idle snapshot), so installing it again doesn't bring those back. Its past use in Chat is still counted in Capabilities › Skills. The check and every approval, settlement and evidence record stay, and the same source can be checked and installed again afterwards.
- Channel setup warns when a channel's provider hosts aren't allowed on the network.
- A new connection's webhook address shows before Finalize.
- The diagnostic for a dropped message names the sender.
- Google Chat can finish setup in webhook mode without a thread key, and in Chat app mode with a note that no test message is sent.
- Discord and Slack are set up from Chat › Messaging, on pages like Telegram's. Each page checks every step with the provider, asks for no ID or environment variable, and ends with Turn on in place. Discord's page lets in only the person Discord names as the bot's maker. Slack's page makes an app named "GoatCitadel" from a manifest and takes the first person who sends it a one-time code. Settings › Channels keeps the other ways: a Discord webhook with no bot, a Slack webhook, and the Slack OAuth sign-in. The real-account checks for both pages are still to be run.
- Slack can receive over Socket Mode: GoatCitadel opens a connection to Slack, so receiving needs no public web address or signing secret. It takes an app-level token (`appToken`) and `receiveMode: "socket"`. Slack refreshes the connection every few hours and GoatCitadel reopens it without an error. Socket Mode always lets in only allowlisted senders, so an older Slack connection saved as open and switched to it is not open to the whole workspace, and it leaves voice messages out.
- Slack handles `app_mention` events, so a bot answers when it is mentioned in a channel it has been added to.
- A Discord bot's or a Slack Socket Mode connection's tokens can be changed from the channel's page in Chat (**Change the key**), with the same in-place approval as Telegram.
- WhatsApp is set up from Chat › Messaging, on a page like the others. You make a Meta app and paste five values (access token, Phone number ID, WhatsApp Business Account ID, App ID and App secret); GoatCitadel checks them with Meta with read-only calls, makes a verify token, shows the Callback URL and Verify token to paste into Meta, answers Meta's address check and hears a signed one-time code for a setup draft made on that page (it keeps only the check's time, the code and its sender, in memory for 15 minutes), offers one button that subscribes the app, and ends with Turn on in place. The person who sends the code is the only allowed sender. Pairing for other people is not on the page yet. Settings › Channels keeps WhatsApp's guide for the other ways. The real-account checks are still to be run.
- A public web address setting (Settings › Channels › **Public web address**, `publicWebAddress`). It must be a public `https://` address, is saved through a Settings change you approve in place, and is what the WhatsApp page and every channel's webhook address block build their full address from.
- WhatsApp's access token can be changed from the channel's page in Chat (**Change the key**) for a connection that keeps its Phone number ID, Business Account ID, App ID and App secret.
- WhatsApp's 24-hour reply window: in a WhatsApp conversation under Messaging, the Chat composer is off, with a reason, and GoatCitadel refuses (409) an operator reply sent 24 hours or more after the person's last message. A local or mission chat bound to WhatsApp is not checked, and neither are answers the agent writes.
- `@goatcitadel/extensions-sdk` 2.0.0, in the workspace and not published yet, checks plugin manifests (`goatcitadel-plugin.json`) with `parsePluginManifest` and `loadPluginManifest`, and ships the `goatcitadel-plugin-preflight` command and a reference plugin.
- Plugins can be inspected, installed and uninstalled through the Gateway's Capabilities API (`/api/v1/capabilities/plugins`) and Mission Control's Capabilities › Plugins tab. A plugin's trust reads Built in or Unverified; there is no Verified tier and no marketplace. A plugin runs no code. Its install is one Change Plan that adds its connectors (switched off), tool-group holds, observe-only hooks and prompt packs, and its skills then take their own two install steps. A plugin's skills, connectors and hooks can still be switched on and off, but only uninstalling the plugin changes or removes its pieces, and a group it holds off can't be switched on. Uninstalling is one Change Plan too: it removes only what the plugin added, deletes its prompt packs with their runs and scores, revokes its switched-on skills, and keeps what was already there and every host it allowed. A revoked skill stays installed and unusable until you remove it in Capabilities › Skills, and one that was never switched on stays until you remove it from a new check of the plugin, so a plugin whose skill was installed can't be installed again until then. While "Apply my Settings and Capabilities changes without asking first" is off (the default), uninstalling a plugin whose skill is switched on takes a second uninstall, approved again, once the skill is off.
- Capabilities › Plugins in Mission Control. It lists the plugins that ship with GoatCitadel (Browser checks, a Playwright connector and a browser QA skill) and the ones you installed, and adds plugins with **Install from Git** and **Add from folder** (not on a remote hardened install). A plugin's panel shows every piece and what it asks first before **Install**, follows the install in place through its approvals, and lists what it added with **Uninstall**. Skills and Connectors rows say "From <plugin>", and a plugin's pieces can only be changed by uninstalling it. Known limits: with "Apply my Settings and Capabilities changes without asking first" off (the default), uninstalling a plugin whose skill is switched on takes a second pass ("Finish uninstalling"), and prompt packs carry no plugin mark, so their list doesn't say "From <plugin>".
- A hook in Settings › Hooks can be turned off and on, and its label, priority, timeout, failure policy, endpoint and signing secret can be edited. The saved address and secret are never shown, and a field left empty keeps them. A plugin's hook says "From <plugin>" and can only be turned off and on.
- The scheduler review queue in Work › Schedules has **Retry** and **Dismiss**. Retry runs the schedule again, and only a run that finishes resolves the item. When it isn't known whether the earlier run finished, Retry asks first, because its work can happen twice. Dismiss closes an item you dealt with another way and records who did it and when. A failed run now gets an item, and so does a run nobody can confirm: its schedule used to stay blocked, and starts again once you retry or dismiss the item. Items that need you come first, and the rest is under "Finished and dismissed".
- The Citadel pages say what restricts anything. Rules (Wards) do. Charter settings, Chambers, Council seats, Passages, Members and Integration grants are saved records that don't restrict anything yet, and the access review now lists them apart from the rules. Citadel setup, templates and Blueprint imports say it too. A Citadel whose model policy says local models only now says when no rule enforces that, and adds the rule with one click: its chats then use a model on this computer, or stop with a message. The rule doesn't cover making images and videos, or memory maintenance on a cloud model.
- An experimental Claude Code plugin import in Capabilities › Plugins. A folder or Git repository that is a Claude Code plugin (`.claude-plugin/plugin.json` with a `name`) can be checked and installed: GoatCitadel takes only its skills and the remote connectors whose address exactly matches a template it ships, and lists every other part (commands, subagents, hooks, local servers and more) as left out, with a reason. The panel reads "Claude Code format · Unverified", marks it Experimental, says how many of the plugin's parts GoatCitadel can use, and shows each skill's warnings. Install translates the checked copy again and refuses when the result changed; the installed plugin keeps the translation it was installed from. A Git source must be the plugin itself.
- Nine bundled skills adapted from mattpocock/skills, obra/superpowers, addyosmani/agent-skills and ponytail. `debugging`, `tdd`, `grilling`, `codebase-design`, `receiving-code-review`, `secure-coding` and `source-driven-development` load when a message matches them. `ponytail` and `spec-driven-development` load only when named (`use ponytail`, `@skill spec-driven-development`). Each folder carries the upstream licence and an `UPSTREAM.md` listing what changed.

### Changed

- Browser errands confirm more of what they find on a page. They can save the price shown with a product's heading, and details from a product page that a read-only errand opened itself. Crossed-out and hidden text, and text the page marks as a review, comment or ad, no longer counts. When a listing shows rival prices, none is saved. While an errand runs, its card says how many details could not be confirmed.
- A browser errand uses the Codex model that its chat is using, also when that is the chat's backup model. Chats on another provider still use GoatCitadel's default errand model.
- Web search lists the results that match the search words first. When an engine has none, the next one is tried, and if none has any, the closest results are shown with a note that they may be off topic. When Firecrawl finds nothing, the built-in search engines are used. If only they find results that match, twice within two minutes in one chat, that chat skips Firecrawl for up to two minutes and asks it only when the built-in engines find nothing. Chat says why the backup was used.
- The impeccable design skill is refreshed to upstream `4f95649`: typesetting covers line breaks (`text-wrap: balance` and `pretty`), hardening covers Arabic script, ambition scales with the surface's mode (bold for marketing and experience pages, precise and restrained for operational and reading surfaces), and a brief can no longer override a craft-floor line marked as a ban. Upstream's new desktop-app and native-platform critique steps are not vendored.
- The `qa` skill asks for evidence from the current turn before saying something passes, is fixed, or is done, and says "not verified" when it cannot run the check. `agentic-skill-architect` now reviews how a GoatCitadel `SKILL.md` is written: trigger-only descriptions, one self-contained file, keywords that match as substrings, and text the promptware scanner accepts.
- A Slack post that arrives twice, as a message and as an `app_mention`, runs one turn. Slack events now dedupe on the post's channel and timestamp instead of the event id. A retry that straddles the upgrade may run once more.
- On a Discord connection that lets only allowlisted senders in, an owner who is also on the allowlist skips the pairing code in direct messages, and the default server channel answers only the allowlisted senders. The owner mark affects only that direct-message skip, so clearing it never opens the channel to everyone, and an owner mark without the allowlist entry changes nothing.
- The Slack tile in the channel picker no longer says receiving needs a public web address.
- The WhatsApp tile in the channel picker opens the new Chat page, at "About 15 min". WhatsApp's guide in Settings keeps the App ID and WhatsApp Business Account ID with the connection.
- Slack setups that only use an incoming webhook no longer need slack.com.
- A saved connection whose variable name breaks the channel's rule stops sending until you rename it. The setup check says how.
- The guides' content version changed, so a setup test run before this update runs again.
- The Citadel and workspace "Plugins" selection is now named "Integrations".
- Google Chat and Microsoft Teams connections keep working. They were tagged with a plugin id that nothing reads any more, and the Classic review no longer shows a "Plugin" row.

### Removed

- Controls that did nothing. Chat's command list no longer offers **Explore workspace**, whose helpers cannot start yet. Settings › Local AI no longer asks you to approve model downloads or servers that never ran, and shows old requests only if you have any. Settings no longer has a switch for replaying a run with changed inputs, which reported "no difference" without running anything, and the terminal menu no longer offers it. Such a replay is now refused.
- The skill evaluation workbench in Classic's Library › Skills. It counted words in the skill's own text without asking a model, and the proposals it made couldn't be approved anywhere. Classic now links to **Test this skill** in the Cockpit. The Gateway keeps its evaluation routes for API callers; nothing in GoatCitadel calls them now.
- The wake word switch. GoatCitadel has no wake word, but starting one reported that it was listening. Status now always says there is none, and starting one is refused with a pointer to Talk in Chat.
- The Signal (`channel.signal`) and iMessage (`channel.imessage`) channels, with the `signal.send`, `imessage.send`, `imessage.react` and `imessage.unsend` tools, the Signal event-stream inbound and both typing indicators. Signal sent through signal-cli and iMessage through a BlueBubbles server. Both are unofficial clients, and that kind of client can get the account banned. A saved Signal or iMessage connection stays listed so you can delete it. Sends, reactions and unsends through it are refused with that reason. Typing reports that the channel doesn't advertise typing, and a delivery queued for it fails with that reason. Approval deliveries to it are turned off, and its approval status gives that reason. It no longer receives messages or runs live probes.
- The Zalo Personal channel (`channel.zalouser`) and its `zalouser.send` tool. It sent through an unofficial personal-account client (a zca bridge), and that kind of client can get the account banned. A saved Zalo Personal connection stays listed so you can delete it, but sends, approval deliveries and live probes through it are refused with that reason. Zalo OA (`channel.zalo`) is the supported Zalo channel.
- Arena and the add-on machinery. If you installed Arena, its files and data stay in the `addons` folder in your GoatCitadel home folder. Arena ran as a background process on `127.0.0.1:3099`, and after this update GoatCitadel can no longer show or stop it. Before you update, stop Arena in Settings › Add-ons. If it is still running afterwards, end the process that is listening on port 3099, or restart your computer. Arena's last process id is in `addons/manifest.json` in that folder; check that the process is Arena before you end it. Delete the `addons` folder when you no longer need it. Plugins replace add-ons (see Added).
- Integration plugins. GoatCitadel no longer installs, lists, enables or disables them, and channel setup no longer shows an installed plugin's setup guidance. The saved list of installed plugins is deleted when you update. A plugin installed from npm left its package files in the `integration-plugins` folder inside your data folder (`data` by default). Delete that folder when you no longer need it. A plugin installed from a local folder was used in place and never copied, so its folder is wherever you kept it. Integrations you have connected, such as MCP servers, are not plugins and are not affected. A new plugin model replaces them (see Added).
- Most of the `@goatcitadel/extensions-sdk` package. Version 2.0.0, which is in the workspace and not published yet, keeps the effective-tool snapshot helpers and gains a plugin manifest check (see Added). It drops the add-on and integration-plugin helpers, the `goatcitadel-extension-preflight` command and the reference scaffolds. `@goatcitadel/extensions-sdk@1.0.0` remains the last published version until 2.0.0 is tagged, and it still carries those helpers.
- Capability packs. Plugins replace them. Settings › Advanced no longer shows Capability packs, Classic loses its Capability packs page, and the Gateway's `/api/v1/capability-packs` routes are gone. The packs page's old addresses open Capabilities › Plugins in the Cockpit, and Classic `?tab=addons` opens the default page. An old capability pack Change Plan stays readable in Chat and Inbox, and every action on it answers "Capability packs were replaced by plugins."
- The `verify:plugins:marketplace` check, which tested the plugin and provider marketplace boundary. The provider checks still run under `verify:agentic:proof`.

### Fixed

- Putting off a suggested improvement no longer throws it away. It was marked as rejected and never came back; now it returns to the Inbox on its date. Its link in the Inbox opens System › Improvement instead of the skill curator.
- GoatCitadel's own requests to Claude work with the Anthropic API provider. Before, a **Model council** with Claude in it stopped, and approval explanations, **Review answer**, plans for larger requests, learning from chats, follow-ups, background checks, memory summaries and prompt pack scoring went without Claude's answer. With OpenAI's GPT-5 and later models and with Moonshot's Kimi, the same requests no longer fail because of a temperature setting that those models refuse. Remote worker tasks no longer fail because of it on Claude models that can answer without thinking, such as Sonnet 5.5. Chat's thinking level now follows what each Claude model accepts: Haiku 5.5 and Opus 5 answered only when it was Off, Sonnet 5.5 and Sonnet 5.6 failed when it was Off, and Opus 5.5 and Opus 5.6 failed at Deep. Opus 5.5, Opus 5.6 and Sonnet 5.6 can't stop thinking, so they still think when it is Off.
- Live voice in Chat follows a Citadel's rules (Wards) for chats with OpenAI. A rule that denies them, or keeps chats on a local model, now refuses live voice before the microphone opens. Before, live voice started anyway and sent your speech to OpenAI.
- When a rule moves a chat to a model on this computer, a model whose server has listed it comes first. Before, the first local provider in the list was used, even when only another one was running.
- An approval that names no workspace, such as one another program asks for through `POST /api/v1/approvals`, now shows in an Inbox: its chat's workspace, or the default one. Before, it waited where nobody could see it.
- Web requests no longer fail with "fetch failed" after the browser has been used, until the next restart, when GoatCitadel runs from source on Node 26.
- A task's warning can be cleared in Work: open the task and choose **Dismiss warning**. Before, the Cockpit showed the warning with no way to remove it.
- On Linux, the browser that GoatCitadel starts for browser errands and web pages no longer sometimes crashes while it is starting.
- Live updates resume after an older database is restored. An open browser kept its old place in the event stream, so new events were skipped without any sign until the numbers caught up. The Gateway now tells it to start again.
- Talk ends your turn about 3 seconds after you stop, even with most fans running or a stray click. A turn that holds only sounds the speech model labels as noise, such as typing or a beep, is no longer sent as a message. Talk stops and says so when the microphone disconnects, and says what went wrong instead of "The request failed". A TV or other people talking nearby can still hold a turn open.
- A browser errand starts Chrome once more when the first start times out or breaks off.
- A running browser errand survives a Gateway that is held up for less than a minute, for example by a slow read of the computer's keychain. Before, 15 seconds ended it.
- When the computer's keychain can't be read for a moment, GoatCitadel reads the ChatGPT sign-in again. If that fails too, Settings, Chat and browser errands say that the sign-in could not be read instead of calling ChatGPT disconnected or asking for an API key. A stored sign-in that can no longer be used, and a computer without a keychain, now have their own messages, and Settings lets you renew or disconnect a sign-in that no longer works. On Windows, most checks of the sign-in no longer hold up the rest of GoatCitadel.
- Git tools act in the folder they are asked to use (`cwd`), or the project folder when none is given, instead of the folder the Gateway runs in. A folder is refused when it, or the repository around it, is outside the allowed folders. Every git approval names the folder that will be used. Checking status, reading a diff and creating a branch no longer run commands the repository defines, such as hooks or filters; changes inside a submodule are not listed.
- When you approve a Settings change where you made it, the setting shows the result at once and the keyboard goes back to it. Before, it could stay locked for up to 15 seconds, and the settings could disappear for a moment while the change was applied.
- Editing a channel keeps its saved key. Google Chat and the webhook channels asked for it again.
- A connection that is refused because a field is wrong (Capabilities › Connectors) can be corrected and saved again, and the reason stands beside the form's buttons. Before, the form stayed locked until the app was reloaded.
- Leaving the form for a new connection (Capabilities › Connectors) with **Save and continue** saves the connection switched off when its box is unticked. Before, it was switched on all the same.
- The Discord bot logs in with its saved token, not its secure-storage reference.
- Retired channels (Signal, iMessage, Zalo Personal) show as retired everywhere, and deliveries to them fail with the retired reason.
- A key pasted on a channel's page in Chat › Messaging (Telegram, Discord, Slack, WhatsApp) is stored in the computer's secure storage. Before, GoatCitadel never handed channel setup its key store, so every pasted key was refused with "Secure channel credential storage is unavailable." Without secure storage (no OS keychain), a pasted key is still refused with that sentence, and WhatsApp's page says to use WhatsApp's guide in Settings with environment variables. Only channel keys get the key store this way; nothing else changes how it stores keys.
- A model's answer is no longer cut off 30 seconds after its provider opened the reply, or after five minutes without a word from it. The call's own time limits count.

### Security

- When Chat reads the rest of a long mail, Drive file or note in a later message, that text still counts as coming from elsewhere, with the same limits on changes, commands and sends as in the message that first read it. Before, the later message had no such limits.
- Tools, web pages in the browser and redirects can no longer call GoatCitadel's own address on this computer, whatever the network allowlist says. Other local services stay reachable. Before, with sign-in turned off, a web request in Chat could use GoatCitadel's own API without an approval.
- A page read through Firecrawl opens with its scripts and network off. Before, reading part of such a page could let the page call programs on this computer, GoatCitadel included, and return their answers.
- Opening a Vault secret is now an explicit request (POST) that is recorded in the audit log, so a page load, a read-only tool or a repeated read can never open one. Each saved value is also tied to its Citadel and its name.
- Only a Citadel rule can ask for an approval that a rule needs. A made-up one sent to the approvals API is refused.
- Channel sends (and SMTP) read a variable only when its name matches the channel's rule, and a refused name fails the send.
- A saved key is only read for the connection or draft that owns it. Any other secure-storage reference gives no key and is never sent.
- The example tool policies (`config/tool-policy.example.json` and `config/goatcitadel.example.json`) now also deny `fs.patch` and `shell.exec_background`. Deny patterns match tool names exactly, so denying `fs.write` and `shell.exec` never covered these sibling tools. Operators who copied an earlier example should add both entries to `tools.deny` in their own config if they want the same posture.
- On a page that was scrolled, the check before a browser errand's click could look at a different element than the one it was about to click, and so miss that the step should ask first. It now looks at the element under the click.
- A message sent with **Web access limited** (in Classic's message box, or `fullWebAccess: false` in the API) now only searches and opens sites on your network allowlist, and can't start a browser errand. The choice also holds when you approve a step later, when the message is retried or edited, and for the helpers, research and follow-ups that come from it. Before, the choice was lost on the way to the check, and the message had full web access.
- `shell.exec_background` now raises the same approval request as `shell.exec` when a command matches `sandbox.riskyShellPatterns`. Before, the risk check ran only at execution time and failed without creating an approval.
- Chat guidance for a tool blocked by `tools.deny`, the allow list or permission profile, a Citadel Ward, or the write roots now names the operator setting to change (for example `tools.deny` or `sandbox.operatorWriteRoots`). It no longer suggests retrying with narrower input or writing to a fallback path.
- Secret redaction no longer stalls the Gateway on short crafted text. An unclosed call followed by a run of empty quotes (`x=f(""""…`) took exponential time, about 15 seconds at 52 characters, and a long run of spaces and tabs took quadratic time. Redaction runs on chat text, tool results and channel messages before they are shortened. A credential assigned from a call whose quotes do not pair up (`password=f("""",  ("…")`) is still redacted through the call's closing parenthesis.
- On Windows, an `npm` or `pnpm` argument that contains a double quote is refused. `npm.cmd` and `pnpm.cmd` pass their arguments through `cmd.exe` again, and pnpm can relaunch itself through `cmd.exe` when a project pins another pnpm version. There, a quote inside an argument could end the quoted text and let `&` or `|` start another command. A Chat workbench run with such an argument fails and shows the reason. An approved `shell.exec`, `shell.exec_background`, `tests.run`, `lint.run` or `build.run` that is refused before its process starts, this way or any other, is now recorded as never started; before, its approval recorded a local change.
- Reading an HTML email (`gmail.get_message`) takes time in proportion to its size. Before, the time grew with the cube of the length: a crafted 8 KB message held the Gateway for 6 seconds.
- Outbound channel messages, Basic credential checks and capability-profile URL checks no longer slow down quadratically on long runs of spaces, `=` or `:`.
- When GoatCitadel reads a project or makes a worktree of it, it no longer runs programs from the project's folder or commands named in the Git settings of the project or its submodules. On Windows, a command now needs `.\` in front of a program in its working folder; uncommitted edits inside a submodule no longer show as changes of the project; and files that a partial clone hasn't fetched yet have to be fetched with Git first.

## [0.1.0-rc.1] - 2026-07-04

### Added

- Release proof bundle tooling for tagged releases:
  - signed installer checksums and cosign certificate sidecars
  - CycloneDX SBOM generation in CI
  - assembled release ZIP with artifacts, docs, and provenance metadata
  - commit-bound `release-certificate.json` covering required lane status, artifact digests, proof ZIP digest, Trivy status, and accepted failures
- Release-facing docs for reproducible builds, supported platforms, smoke tests, and dependency policy.
- `CODEOWNERS` coverage for release-bearing paths.
- Guided `llama.cpp` setup and integration flow:
  - Mission Control setup and diagnostics for local `llama.cpp` runtime validation
  - provider/config templates that treat `llama.cpp` as a first-class local runtime option
  - operator rollout notes in `docs/LLAMA_CPP_INTEGRATION_MEMO.md`

### Changed

- Project version is renumbered from `1.0.0` to `0.1.0-rc.1`: the published line is now the 0.1.0 release candidate, and installer/DMG/tarball artifact names and embedded release manifests carry the RC version.
- `SECURITY.md` now reflects the shipped `1.x` support posture instead of the pre-1.0 beta line.
- Release workflow is expanded from raw installer publishing to a signed Windows proof-package handoff with commit-bound release certification, plus a manual unsigned packaging-smoke path used for the published convenience installers.
- Packaging docs now explicitly label macOS/Linux release artifacts as development-only until those workflow matrices produce signed proof.
- Approval control routes are now explicitly operator-fenced, while remote approval token resolution remains on its separate capability-token path.
- Mission Control Channel Setup now shows only shipped guided channels instead of mixing visible built-ins with manual/later-state copy.
- Remote approval delivery now keeps connector delivery auth boundaries explicit instead of implying that approval-control fencing covers the delivery path.
- Windows x64 and arm64 installer proof was refreshed after the `1.0.0` cut; unsigned artifacts are attached to the published `0.1.0-rc.1` prerelease as clearly labeled convenience installers until public Authenticode signing is configured.
- README and Mission Control screenshot gallery were refreshed to match the current main-branch UI and docs posture.

### Fixed

- Postgres upgrade safety for chat sessions: the operator-control prefs repair now appends as a protected migration instead of mutating historical migration numbering, and migration immutability checks lock applied migration names and SQL hashes.
- Chat session creation is now transaction-wrapped so prefs, metadata, bindings, and workspace checks cannot leave half-created sessions when a later write fails.
- Gateway health now surfaces Postgres migration-name drift and required chat prefs columns instead of reporting a clean max migration version for a broken schema.
- Durable chat cancellation now records a `run_cancelled` checkpoint and trace metadata instead of mixing cancelled runs with failed-run trace truth.
- Mission Control Next runtime status now carries per-source backend errors so daemon, backup, and metric panels can render unavailable state instead of false stopped/zero facts.
- Memory admin defaults to the shipped operator lifecycle path, and Discord interaction/autocomplete response failures now emit diagnostics instead of being silently swallowed.
- Release verification now builds `@goatcitadel/extensions-sdk` before fast test/smoke steps so clean generated-output lanes do not depend on prior local build artifacts.
- MCP 1.0 authoring now keeps the visible runtime-invokable surface to local `stdio` plus the internal Approval Inbox template, with generic remote transports gated behind an explicit experimental flag.
- Mission Control shared now pins `shell-quote` to `1.8.4` so the lockfile cannot resolve the vulnerable `<=1.8.3` range affected by CVE-2026-9277, where `quote()` failed to escape newlines in object `.op` values. The current command explainer imports only `parse()`, so the bump is precautionary for this package while preserving the fixed `quote()` behavior if the dependency surface expands later.

### Verification

- Approval auth-boundary proof now covers approval list, replay, resolve, bulk-resolve, and remote-token control routes.
- Channel Setup proof now asserts a guided-only visible surface with no manual/later/parity-deficit copy.

## [1.0.0] - 2026-04-11

### Added

- First-party container deployment support:
  - multi-stage Linux `Dockerfile` for a non-root GoatCitadel runtime
  - Postgres-first `docker-compose.yaml` example with healthchecks, named volumes, and safer shared-host defaults
  - Docker install and hardening guidance in the README and install docs
- Native capability system foundations:
  - shared capability contracts for tools, skills, candidate bundles, proposals, catalog snapshots, and Code Mode runs
  - SQLite-backed persistence for capability snapshots, skill lifecycle metadata, candidate versions, proposal records/events, and Code Mode run records
  - gateway capability catalog APIs for inspectable vs callable views, immutable snapshot lookup, proposal listing/creation, and Code Mode run inspection/creation
- Governed Code Mode v1:
  - feature-flagged trusted-code execution path with explicit operator approval before every run
  - child-process execution harness with bounded IPC JSON-RPC, isolated single-file TypeScript transpilation, bounded stdout/stderr capture, and persisted code/wrapper/policy artifacts
  - curated read-only deterministic wrapper allowlist for Code Mode instead of projecting the full tool surface
- Capability lifecycle and generated-skill groundwork:
  - idempotent backfill of existing skills into lifecycle/trust/category metadata
  - runtime-managed candidate skill bundles under `data/capability-candidates/`
  - structured candidate proof artifacts including originating run, wrapper manifest version, sample input/output, and smoke-case evidence
- Mission Control capability UX:
  - Skills Hub review queue for active skills, candidates, and governed proposals
  - composer-adjacent approval footer with queue semantics, richer Code Mode approval payloads, and server-truth refresh handling

### Changed

- Fresh config defaults now prefer Postgres while keeping SQLite available as an explicit fallback.
- Continued public repo cleanup, documentation tightening, and release prep.
- Chat approvals no longer rely on the old status-lane flow or “send again to continue” behavior; blocking approvals now resume through the runtime-backed footer queue.
- Capability planning/runtime plumbing now enforces a hard split between inspectable metadata and callable capabilities so unactivated proposals and candidates stay visible without becoming executable.
- README now documents the capability system, governed Code Mode v1, the sharper Skills Hub / inline approval behavior, and the new Docker deployment path.

### Fixed

- Code Mode child harness now exits cleanly after each approved run and keeps guest code from seeing ambient Node globals such as `process` and `require`.
- Code Mode wrapper manifests now derive from the frozen callable snapshot for the run instead of the live registry, keeping auditability and execution surfaces aligned.
- Candidate-skill staging failures no longer incorrectly downgrade an otherwise completed Code Mode run.

### Verification

- `pnpm --filter @goatcitadel/contracts typecheck`
- `pnpm --filter @goatcitadel/storage typecheck`
- `pnpm --filter @goatcitadel/policy-engine typecheck`
- `pnpm --filter @goatcitadel/gateway typecheck`
- `pnpm --filter @goatcitadel/mission-control typecheck`
- `pnpm --filter @goatcitadel/gateway exec vitest run src/services/code-mode-child-source.test.ts src/routes/capabilities.test.ts src/services/gateway/auth-credential-planner.test.ts src/config.test.ts`
- `pnpm --filter @goatcitadel/mission-control exec vitest run src/pages/chat/useChatOutboundExecution.test.tsx src/pages/SkillsPage.refresh.test.tsx`

## [0.9.0-beta.1] - 2026-04-09

### Changed

- Reframed the public repository around the current product instead of internal operating material.
- Rewrote the top-level README, install guidance, and contribution guidance for external users and contributors.
- Tightened governance checks so public-required docs match the slimmer repository posture.
- Advanced the workspace release line from `0.6.0-beta.2` to `0.9.0-beta.1`.

### Removed

- Tracked local runtime state, generated artifacts, prompt-pack working files, and workspace-local notes that did not belong in a public repository.
- Internal research, audit, parity, and checklist documents that were useful for private operating workflows but noisy in the public repo.
- Tracked TypeScript build-info files and other generated leftovers that should stay uncommitted.

### Fixed

- Repo ignore rules now keep generated artifacts, runtime JSON state, and build metadata from being reintroduced accidentally.
- Public package/version references now consistently point at `0.9.0-beta.1`, including the extensions SDK release guidance.

## [0.6.0-beta.2] - 2026-03-29

### Added

- Mission Control command-center shell with `Operate`, `Observe`, and `Configure` spaces.
- Stronger runtime flows for approvals, memory maintenance, integrations, and follow-on parity reporting.
- Extension SDK publication workflow and reference authoring scaffolds.
- Signed inbound channel groundwork for WhatsApp and LINE.

### Changed

- Mission Control transport and page orchestration were decomposed into narrower, more testable units.
- Gateway ingress and runtime services were split into clearer contracts and better-covered seams.
- Documentation and screenshots were refreshed to match the newer Mission Control shell.

### Fixed

- Several gateway and Mission Control route, contract, and validation edge cases in the post-refactor stabilization pass.

## [0.1.0-beta.1] - 2026-02-28

Initial public beta baseline.

### Added

- Monorepo foundation with `apps/gateway`, `apps/mission-control`, and shared `packages/*`.
- Local-first gateway runtime with policy enforcement, approvals, skills, memory, and integrations.
- Mission Control UI, installation scripts, onboarding flows, and baseline documentation.
