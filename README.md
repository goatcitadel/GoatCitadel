<p align="center">
  <img src="./docs/brand/goatcitadel-lockup-readme.png" alt="GoatCitadel" width="420" />
</p>

<p align="center">
  <a href="https://github.com/goatcitadel/GoatCitadel/releases"><img alt="Unsigned Windows preview" src="https://img.shields.io/badge/Windows-unsigned%20preview-006f85?style=for-the-badge"></a>
  <a href="https://goatcitadel.app"><img alt="GoatCitadel website" src="https://img.shields.io/badge/website-goatcitadel.app-123c52?style=for-the-badge"></a>
  <a href="./LICENSE"><img alt="Apache 2.0 license" src="https://img.shields.io/badge/license-Apache%202.0-142536?style=for-the-badge"></a>
</p>

# GoatCitadel

**GoatCitadel is a local-first AI assistant for work you want to supervise.** Use one Chat thread to research a question, plan a project, delegate steps, or review code. When a step needs your approval, you can inspect the proposed action in the conversation or return to it later in Inbox.

Mission Control and the Gateway run on your machine or a host you manage. You choose where inference happens. A local model can keep your prompts on your host. Cloud models, web searches, and connected services can send data to their providers.

[Install on Windows](#windows-preview) · [Run from source](#run-from-source) · [Use Docker](#docker-compose) · [Get your first answer](#first-run) · [Explore the Cockpit](#tour-the-cockpit) · [Contribute](#contributing)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/mission-control-next/chat-light.png" />
    <img src="./docs/screenshots/mission-control-next/chat.png" alt="Mission Control Chat with a conversation list, a launch plan, and the message composer" />
  </picture>
</p>

*Chat in the October 2026 demo. The examples use fictional data.*

## Quickstart

### Windows preview

GoatCitadel remains in beta until [1.0 acceptance](./docs/1_0_RELEASE_EVIDENCE.md) is recorded. The planned unsigned Windows 1.0 Stable release uses [manual updates](./docs/windows-unsigned.md). Windows cannot verify its publisher. In-app Stable downloads require a signed release.

1. Open [GitHub Releases](https://github.com/goatcitadel/GoatCitadel/releases) and select the newest **unsigned Windows preview**. Read its notes before upgrading.
2. Download the installer for your PC and its matching checksum from the **same release**.

   | Windows PC | Installer | Checksum |
   | --- | --- | --- |
   | Intel or AMD, 64-bit | `GoatCitadel-Setup-windows-x64.exe` | `GoatCitadel-Setup-windows-x64.exe.sha256` |
   | Windows on ARM | `GoatCitadel-Setup-windows-arm64.exe` | `GoatCitadel-Setup-windows-arm64.exe.sha256` |

3. Open PowerShell in the download folder. For ARM64, replace `x64` with `arm64` in the first line.

   ```powershell
   $installer = 'GoatCitadel-Setup-windows-x64.exe'
   $expected = Get-Content -LiteralPath "$installer.sha256" -Raw -ErrorAction Stop
   $actual = Get-FileHash -LiteralPath $installer -Algorithm SHA256 -ErrorAction Stop
   if ($actual.Hash -eq ($expected.Trim() -split '\s+')[0]) {
     'Checksum matches.'
   } else {
     throw 'Checksum mismatch. Do not run this installer.'
   }
   ```

4. If the hashes match and you trust the release source, run the installer and open **GoatCitadel** from Start. The desktop app starts the Gateway and Mission Control for you. Continue to [first run](#first-run).

A matching checksum confirms the download matches the published file. It does not authenticate the publisher. See [upgrades and recovery](#backups-and-recovery) before replacing an existing installation.

### Run from source

Use Git, the latest patch of Node.js 22, and **pnpm 10.31.0** (pinned in [package.json](./package.json)). If you have Node.js and npm but need pnpm, run `npm install --global pnpm@10.31.0`. Then run these commands in PowerShell or a POSIX shell.

```sh
git clone https://github.com/goatcitadel/GoatCitadel.git
cd GoatCitadel
pnpm install --frozen-lockfile
```

**To explore without a provider key**, run `pnpm testbench` now. Open the **Test bench** URL it prints. It uses a temporary profile, completes setup automatically, and answers with a deterministic model stub. Stop it with Ctrl+C when you're done.

**To use your own models and keep your work**, make sure PostgreSQL server tools (`initdb` and `pg_ctl`) are installed or Docker is running. The default configuration looks for native PostgreSQL first and can use Docker for a new cluster. See [database setup](./docs/INSTALL_SETUP_TESTING.md#bundled-postgres-backends-docker-is-not-required) for existing clusters and [SQLite](./docs/INSTALL_SETUP_TESTING.md#sqlite-fallback) for the alternative.

```sh
pnpm config:sync
pnpm dev
```

`config:sync` creates local configuration from the [example files](./config). `dev` starts both services. Open [Mission Control](http://localhost:5173) and check [Gateway health](http://127.0.0.1:8787/health) if the UI can't connect. Use the addresses printed by the dev servers if they differ.

For browser automation from a source clone, [install Playwright Chromium](./docs/INSTALL_SETUP_TESTING.md#browser-automation-prerequisite). See [platform support](./docs/supported-platforms.md) for Windows requirements and the experimental macOS and Linux packaging paths.

### Docker Compose

Start in a fresh clone with Node.js and Docker Compose available. The [Compose stack](./docker-compose.yaml) runs GoatCitadel and PostgreSQL. Generate credentials **once** using the command for your shell. If you already have a `.env`, keep it and check that it defines both `GOATCITADEL_AUTH_TOKEN` and `GOATCITADEL_POSTGRES_PASSWORD`.

**PowerShell**

```powershell
node scripts/generate-docker-secrets.mjs --docker-env | Out-File -FilePath .env -Encoding ascii -NoClobber
```

**Bash or Zsh**

```sh
(umask 077 && set -C && node scripts/generate-docker-secrets.mjs --docker-env > .env)
```

Keep `.env` private. Once the credentials are in place, start the stack from the repository root.

```sh
docker compose up --build
```

Open [Mission Control on port 4173](http://localhost:4173) and use `GOATCITADEL_AUTH_TOKEN` when prompted. The [Gateway health endpoint](http://127.0.0.1:8787/health) uses port 8787, so a source Gateway on the same port will conflict. Both ports bind to loopback by default.

Use `docker compose down` to stop the stack and keep the named volumes. **Adding `-v` deletes the volumes**, including stored data and configuration. Read the [shared-host guidance](./docs/INSTALL_SETUP_TESTING.md#recommended-remote--shared-host-posture) before changing the bind address or allowed origins.

## First run

The **Get started** guide walks you through five decisions and checks.

1. **Choose a model.** Try the demo, connect a cloud provider, or point GoatCitadel at a local model. You can change providers later in **Settings › Models**.
2. **Set up web search.** Choose search engines and check Firecrawl if you use it, or skip search for now. You can also opt into a short tutorial with practice data.
3. **Choose your safety settings.** Review when tools must ask for approval. Guided setup requires a rule that keeps approval prompts enabled.
4. **Choose what's on.** Review voice, media generation, memory search, learned skills, automation, and computer control. Some features need an additional provider or host.
5. **Send a test message.** Finish setup and ask a short question in Chat. A completed reply verifies the selected model. A demo reply only exercises the demo.

Try a task with a clear stopping point.

> I have two weeks to launch a newsletter. Draft a checklist, identify the three decisions I need to make, and wait for my answers before scheduling anything.

Open the reply's details to see the provider, model, tool activity, sources, and any reported or estimated cost. For longer tasks, follow the run in **Work**. If it pauses for a decision, review the exact request in **Chat** or **Inbox**.

## Tour the Cockpit

The Cockpit is the default layout of Mission Control. Use **Ctrl+K** or **Cmd+K** to search or jump between areas. In the Chat composer, type `/` for commands, `@` for context, or `$` for skills. On a phone, open **More** for destinations outside the bottom bar.

| Area | What you can do |
| --- | --- |
| **Chat** | Group conversations into projects, attach files, plan work, delegate steps, review code, and connect messaging channels. |
| **Inbox** | Approve or deny a request, answer a question, inspect a proposed change, or return to the conversation that started it. |
| **Work** | Follow tasks on the board, inspect a run's timeline and outputs, retry failed work, and manage schedules. |
| **Capabilities** | Connect services and MCP servers, control groups of tools, discover skills, and inspect plugins before installation. |
| **Library** | Find files, documents, slide decks, notes, and knowledge sources. Review, edit, or forget saved memories. |
| **Scripts** | Find scripts recorded in the active workspace, preview their contents, check retention labels, and open the source record. |
| **System** | Check service health, inspect activity and spend, review repairs, and create backups. |
| **Settings** | Choose models, adjust approval rules and budgets, manage workspaces, and configure access to the Gateway. |

<details>
<summary>See the Inbox, Work board, schedules, and System health</summary>

These screenshots use the same October 2026 demo as the Chat example. Some labels and controls have changed since capture.

![Inbox with two decisions waiting for review](./docs/screenshots/mission-control-next/inbox.png)

![Work board with tasks grouped by state](./docs/screenshots/mission-control-next/work-board.png)

![Work schedules with recurring jobs](./docs/screenshots/mission-control-next/work-schedules.png)

![System health checks for the Gateway, database, backups, and channels](./docs/screenshots/mission-control-next/system-health.png)

</details>

### Models and media

- **Local models** include [llama.cpp](./docs/LLAMA_CPP_INTEGRATION_MEMO.md), Ollama, LM Studio, and LocalAI. Start your runtime and load a model before testing the connection.
- **Cloud options** include OpenAI, Anthropic, Google, Amazon Bedrock, and OpenRouter. You can also use ChatGPT sign-in for OpenAI Codex or a local Claude Code CLI login. See the [provider templates](./packages/contracts/src/provider-templates.ts) for connection types.
- **Provider fallback** lets you choose up to three backup models in order. Chat can try them if the initial response fails before a tool runs. Check where each backup sends your data.
- **Voice, images, and video** depend on the configured runtime or provider. Chat can also display reports and interactive widgets. See [local voice setup](./docs/INSTALL_SETUP_TESTING.md#managed-local-voice-runtime).

### Research and automation

**Browser errands** use a separate Chrome window that can retain sign-ins. Enable browser errands and turn on Web access in Chat. Ask for a read-only comparison of two products, for example, and follow progress in the thread. Handle sign-ins yourself and review requests before actions such as sending a message or making a purchase.

**Desktop errands** are off by default and require the local Windows host. Choose the monitor and app on the PC for each errand. Risky steps still require approval.

**Work › Schedules** manages recurring jobs. **Work › Automation designer** lets you review jobs triggered by signed webhooks or selected Gmail labels. Use **Chat › Messaging** to connect channels such as Telegram, Slack, Discord, and WhatsApp. Check the [channel guide](./docs/COMMUNICATION_CHANNEL_SETUP_GUIDE.md) for inbound support, sender restrictions, and delivery requirements.

### Tools, skills, and plugins

- **Connectors** link services to the Gateway. Open **Capabilities › Connectors › Advanced setup** for web search, integrations, and Model Context Protocol (MCP) servers. Local `stdio` and supported remote connections go through the Gateway's policy and approval checks. Remote calls also require an allowed destination and supported authentication.
- **Tools** are actions the model can request. Switching a group off applies across the installation. Turning it back on leaves other restrictions in place.
- **Skills** are instructions stored in `SKILL.md` files. Review installed skills or browse **Discover**. Eligible skills learned from private chats can switch on automatically after safety checks. Chat offers **Undo**, and you can disable automatic activation. Later chats that use a learned skill can improve it; **Undo** brings the version before back.
- **Plugins** bundle skills, connectors, tool restrictions, observe-only hooks, and prompt packs. Plugins run no code themselves. Review the proposed changes and the **Built in** or **Unverified** label before installing. Experimental Claude Code import accepts only skills and remote connectors that match shipped templates. See the [plugin and SDK contract](./docs/PLUGIN_SDK_CONTRACT.md).

## What is a Citadel?

A **Citadel** groups work that shares rules and a memory boundary. For example, a small business could have a **Studio** Citadel, a **Marketing** workspace, and a **Newsletter launch** project. Switching the sidebar selection changes what you see. The Gateway checks what each request can access.

In **Settings › Citadel**, define a charter, choose agents for the Council, and set rules called Wards. A Blueprint lets you move the configuration without carrying over secrets or live grants. The experimental Vault seals secrets with a key in your computer's own key store. Keep a backup of that key store, because GoatCitadel's backups don't include the key. See the [Citadel operating model](./docs/CITADELS_OPERATING_MODEL.md).

### Access and approvals

- **Gateway auth is deployment-level.** Multi-user RBAC is not shipped. Keep the Gateway on a trusted host and treat access to it as access to that deployment.
- **Denials take precedence.** An approval or tool grant cannot override a denied action. Filesystem tools can write only inside approved roots. Additional roots require a separate opt-in for deletion. See [filesystem write controls](./docs/FILESYSTEM_WRITE_AUTHORITY.md).
- **Provider credentials** use the OS secure store by default. Saving them to plaintext configuration requires an explicit opt-in. Keep local configuration, credentials, and backups out of Git.
- **Code Mode** runs trusted code with explicit approval and checks the recorded artifact hash before execution. Do not use it to run hostile code. The optional [OpenCode integration](./docs/OPENCODE_INTEGRATION.md) starts a separately configured CLI that controls its own internal actions.

## Backups and recovery

Use **System › Health › Back up now** for a host-wide backup. Verification checks archive integrity and reports whether the required contents are present in `contractVerified`. Check both results before relying on a backup.

Windows setup creates and verifies a backup before replacing an existing installation. If verification fails, resolve the backup error and retry. Keep the backup and installer together.

| Profile | Recovery path |
| --- | --- |
| SQLite | Integrated Windows rollback requires a retained installer and a verified backup for that build. File-based restore is offline-only. The live Gateway returns `offline_restore_required`. |
| PostgreSQL | Use the offline PostgreSQL recovery procedure with `pg_restore`. Integrated Windows rollback does not support PostgreSQL profiles. |

Stop every instance using the data folder before restoring. Read [upgrade backups and restore](./docs/INSTALL_SETUP_TESTING.md#upgrade-backups-and-restore-on-a-packaged-install) and [Windows rollback](./docs/INSTALL_SETUP_TESTING.md#windows-rollback) first.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| Mission Control opens but cannot connect | Check the Gateway address, port, and credentials. On a packaged install, run `goatcitadel status --json` to find the managed endpoints. |
| Source startup stops at PostgreSQL | Check for server binaries or a running Docker daemon. An existing cluster needs its original compatible backend. [Database startup help](./docs/INSTALL_SETUP_TESTING.md#dev-startup-stops-after-inspecting-bundled-postgres) |
| Setup finished but Chat has no answer | Test the selected provider and model in **Settings › Models**. Check **System › Health** for unavailable services. |
| A run appears stuck | Look in **Inbox** for a pending decision, then open the run in **Work**. Check its latest tool result before retrying an action that could have taken effect. |

For source diagnostics, run `pnpm doctor:deep` with the services running. For packaged launcher commands, run `goatcitadel help`. The [installation guide](./docs/INSTALL_SETUP_TESTING.md) covers updates, uninstalling, and additional troubleshooting.

## Architecture

[Mission Control](./apps/mission-control-next) is a React and Vite client. The [Windows host](./apps/mission-control-windows) embeds it in WebView2. Both the desktop app and browser use the same [Fastify Gateway](./apps/gateway) for model routing, tools, approvals, memory, and storage.

The Gateway records resumable work as runs. When a run pauses for approval, the decision returns to the saved run so execution can continue from the recorded step. Realtime events refresh the UI. The saved records and logs hold the history.

| Source | Responsibility |
| --- | --- |
| [Contracts](./packages/contracts) and [shared UI](./packages/mission-control-shared) | API types, schemas, clients, and reusable UI |
| [Orchestration](./packages/orchestration) and [Gateway core](./packages/gateway-core) | Agent coordination and runtime services |
| [Policy engine](./packages/policy-engine), [skills](./packages/skills), and [extensions SDK](./packages/extensions-sdk) | Tool checks, skill loading, and plugin manifest validation |
| [Memory core](./packages/memory-core) and [storage](./packages/storage) | Context composition and persistence in PostgreSQL or SQLite |

See the [runtime state model](./docs/CANONICAL_RUNTIME_STATE_MODEL.md) for how sessions, turns, runs, and approvals fit together. The [capability system](./docs/CAPABILITY_SYSTEM_V1.md) explains why a tool you can inspect may be unavailable to the model.

## Release status

[GitHub Releases](https://github.com/goatcitadel/GoatCitadel/releases) lists the published installers, checksums, and build-specific notes. The root package version identifies the source workspace. The [1.0 contract](./docs/1_0_CONTRACT.md) defines the requirements for a future release. Use the [evidence map](./docs/1_0_RELEASE_EVIDENCE.md) to find the checks for a particular claim.

<details>
<summary>Compatibility and experimental features</summary>

- The Classic layout is available with `?shell=classic`. Use `?shell=cockpit` to switch back. Classic has 50 visible routes (44 `ship`, 0 `needs_release_polish`, and 6 `experimental`). The [release surface inventory](./docs/1_0_RELEASE_SURFACE_SCOPE.md) lists Cockpit and Classic separately.
- Visible `beta` integrations in Mission Control now expose real operator actions backed by runtime handlers. Check each connector's setup and permissions before using it.
- The NPU sidecar is retired from the shipped 1.0 source and installer. Test local inference with your chosen model and hardware.
- [Mesh readiness](./packages/mesh-core) is evidence-gated by `pnpm verify:mesh:readiness`. Remote worker deployment still needs separate testing on two machines.

</details>

## Verification

Run checks from the repository root. Choose the smallest set that exercises the change.

| Command | What it checks |
| --- | --- |
| `pnpm docs:check` | Documentation consistency and repository rules |
| `pnpm verify:install` | Startup of an isolated Gateway and UI on available ports |
| `pnpm typecheck` · `pnpm verify:fast` | Workspace types and the standard development checks |
| `pnpm verify:runtime:truth` · `pnpm verify:durable:recovery` | Live runtime behavior and recovery of resumable work |
| `pnpm verify:surface:regression` · `pnpm verify:visual:regression` | Mission Control interactions and visual changes |
| `pnpm verify:desktop` | Desktop host checks. Windows host development requires the .NET 10 SDK. |

<details>
<summary>What the specialized checks cover</summary>

- **Visual regression.** `pnpm verify:visual:regression` compares checked-in shell and route baselines against a fresh render. The demo images above are separate.
- **Recovery.** `pnpm verify:backup:roundtrip` restores and verifies the full minimum operator backup set in a SQLite fixture, including transcripts, audit logs, and configuration. PostgreSQL recovery requires a separate check.
- **Agentic work.** `pnpm verify:agentic:proof` checks recorded delegation, orchestration, and policy behavior. It does not run a live end-to-end test.
- **Catalog sample.** `pnpm verify:catalog:parity` runs the actions named in its scenario against the runtime. Coverage is limited to that sample.
- **API compatibility.** `pnpm verify:api:compat` snapshots REST route/status compatibility and realtime event envelopes. Response schemas need separate tests.
- **Architecture debt guard.** `pnpm verify:architecture:metrics` checks coupling against the accepted baseline and reports large services.

To review a completed `pnpm verify:all` run, take its ID from `artifacts/verification/latest-run.json` and pass it explicitly with `pnpm verify:review -- --run-id=<runId>`. See [package.json](./package.json) for the full command list.

</details>

## Contributing

Start with the [contribution guide](./CONTRIBUTING.md), [engineering handbook](./docs/ENGINEERING_HANDBOOK.md), and [code of conduct](./CODE_OF_CONDUCT.md). Coding agents should also read [AGENTS.md](./AGENTS.md). Include the checks you ran and any gaps in your pull request.

- [Documentation site and local preview](./docs/site/README.md)
- [Changelog](./CHANGELOG.md)
- [Private vulnerability reporting](./SECURITY.md) and [security findings triage](./docs/security/findings-triage.md)

## License

GoatCitadel source is licensed under the [Apache License 2.0](./LICENSE). For bundled fonts, artwork, and other third-party material, see [asset licenses](./ASSET_LICENSES.md) and [credits](./CREDITS.md).
